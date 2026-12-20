/**
 * Notifications (wave 4): tell the owner when something needs them. Owner: Builder W.
 *
 * The store calls `onSnapshot` after every publish. A finding at or above `min_severity` is sent once per id (again
 * if severity rises or its revision changes), a waiting approval once per id, and a finding gone for 15 minutes counts as resolved.
 * Quiet hours hold everything but crit and send one digest afterwards. At most 10 messages go out per 10 minutes;
 * the overflow becomes one summary.
 *
 * Outbox: every message not sent yet is a row in `notify.db`, written in the same transaction that records the
 * change, so a change is either recorded and queued or neither. One drain at a time sends them: after each snapshot,
 * at `start()`, and on a timer when the rate window frees or quiet hours begin or end. Quiet hours are checked when a
 * message is queued and again before anything goes. A rate slot is taken (and kept in `notify.db`) when a message is
 * tried, and its rows leave the outbox only after the attempt. Each message is tried once: a failed channel is
 * logged, not retried. A restart in the middle of a send sends that message again.
 *
 * Mutes: a muted finding still counts as present, so muting never resolves it and unmuting never makes it new. A
 * finding first seen, or risen, while muted is recorded only once unmuted, so it alerts then. Whether a message is
 * muted is only ever decided by `suppress`, from what the message itself recorded (its finding and host), right
 * before it goes and when a finding clears: a finding that clears while muted is forgotten without a resolved
 * message, and so is one recorded before v3 that clears before it is seen again (its host is unknown). So is one
 * that was muted when it first went missing, even if the mute ends before it counts as resolved. Findings that span
 * hosts (`HOSTLESS_FINDINGS`) never have a host, whatever an older release recorded for them.
 */
import { Database } from 'bun:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Approval, Finding, NotifyResult, NotifyView, Severity } from '@keepwatch/shared';
import { type ChannelResult, channelHost, type Fetch, type Message, type MessageType, send } from './channels';
import type { NotifyConfig } from './config';

/**
 * Findings that span hosts and so carry none. Releases before mutes gave them the host of one forward; that host is
 * ignored by id, so a host mute never hides the part another host caused, in rows of any age.
 */
export const HOSTLESS_FINDINGS: ReadonlySet<string> = new Set(['network:nologin', 'network:upnp']);

export type { NotifyResult, NotifyView } from '@keepwatch/shared';
export { type NotifyConfig, notifySchema } from './config';

/** What a waiting message is about. */
export interface Subject {
  type: MessageType;
  /** The finding a finding or resolved message is about. Unset for approvals and for messages held before v3. */
  findingId?: string;
  /** The finding's host, if it has one. */
  hostId?: string;
  /**
   * False when Keepwatch cannot tell the host: a message held before v3, or a resolution for a finding recorded
   * before v3 and not seen since. `hostId` is then unset without meaning "no host".
   */
  hostKnown: boolean;
}

export interface NotifierDeps {
  dataDir: string;
  memory?: boolean;
  /** Lab timezone, for quiet hours. */
  timezone: string;
  /** `server.public_url`: links point here. No link when unset. */
  publicUrl?: string;
  /** Demo mode: deliveries are simulated and nothing is contacted. */
  demo?: boolean;
  fetch?: Fetch;
  now?: () => Date;
  /** Receives one short line per failed send (kind, host, error code). Never a secret. */
  log?: (line: string) => void;
  /** Runs `wake` after `ms`; returns a cancel. Tests pass a fake clock. */
  timer?: (wake: () => void, ms: number) => () => void;
  /**
   * Checked right before each waiting message goes: true drops it for good, without using a rate slot. A digest or
   * summary is built from what is left.
   */
  suppress?: (subject: Subject) => boolean;
}

export interface Notifier {
  /** Sends what an earlier run left waiting. Only the process that notifies calls it, once its state is ready. */
  start(): void;
  /** `muted`: findings a mute hides. They stay known (never resolved, never new again); none is recorded as new. */
  onSnapshot(findings: readonly Finding[], approvals: readonly Approval[], muted?: readonly Finding[]): Promise<void>;
  /** Owner's "Send test": every channel, now, ignoring quiet hours and the rate limit. */
  test(): Promise<NotifyResult>;
  view(): NotifyView;
  close(): void;
}

export const RATE_LIMIT = 10;
export const RATE_WINDOW_MS = 10 * 60_000;
export const RESOLVE_AFTER_MS = 15 * 60_000;
const KEEP_APPROVALS_MS = 30 * 86_400_000;
const RANK: Record<Severity, number> = { info: 0, warn: 1, crit: 2 };

const MIGRATIONS = [
  `CREATE TABLE findings (id TEXT PRIMARY KEY, severity TEXT NOT NULL, title TEXT NOT NULL, seen INTEGER NOT NULL);
   CREATE TABLE approvals (id TEXT PRIMARY KEY, at INTEGER NOT NULL);
   CREATE TABLE held (id INTEGER PRIMARY KEY AUTOINCREMENT, message TEXT NOT NULL);`,
  `ALTER TABLE findings ADD COLUMN revision TEXT;`,
  // One outbox for every message not sent yet, with what it is about; recent send times for the rate limit. Rows
  // from before keep host_known = 0: their host was never recorded. `held` stays, empty, for older releases.
  `ALTER TABLE findings ADD COLUMN host_id TEXT;
   ALTER TABLE findings ADD COLUMN host_known INTEGER NOT NULL DEFAULT 0;
   CREATE TABLE outbox (
     id INTEGER PRIMARY KEY AUTOINCREMENT, message TEXT NOT NULL, finding_id TEXT, host_id TEXT,
     host_known INTEGER NOT NULL, held INTEGER NOT NULL
   );
   CREATE INDEX outbox_held ON outbox (held, id);
   CREATE TABLE sent (at INTEGER NOT NULL);`,
  // Findings that span hosts lose the host an older release gave them (also ignored by id, for rows written later
  // by an older release). `gone_muted`: NULL while a finding is seen; once it goes missing, whether it was muted then.
  `UPDATE findings SET host_id = NULL, host_known = 1 WHERE id IN ('network:nologin', 'network:upnp');
   UPDATE outbox SET host_id = NULL, host_known = 1 WHERE finding_id IN ('network:nologin', 'network:upnp');
   ALTER TABLE findings ADD COLUMN gone_muted INTEGER;`,
];

/**
 * Messages in `held` move to the outbox, held, with their host unknown: the ones v2 held at the upgrade, and any an
 * older release held after a downgrade.
 */
const ADOPT_HELD = `CREATE TABLE IF NOT EXISTS held (id INTEGER PRIMARY KEY AUTOINCREMENT, message TEXT NOT NULL);
  INSERT INTO outbox (message, host_known, held)
    SELECT message, json_extract(message, '$.type') = 'approval', 1 FROM held ORDER BY id;
  DELETE FROM held;`;

type FindingRow = { id: string; host_id: string | null; host_known: number; gone_muted: number | null };

type OutboxRow = {
  id: number;
  message: string;
  type: MessageType;
  finding_id: string | null;
  host_id: string | null;
  host_known: number;
  held: number;
};

const words = (text: string, max = 8) => text.split(/\s+/).filter(Boolean).slice(0, max).join(' ');
const worst = (messages: Message[]) =>
  messages.reduce<Severity>((top, { severity }) => (RANK[severity] > RANK[top] ? severity : top), 'info');

function minuteOfDay(date: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const get = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find((part) => part.type === type)?.value);
  return get('hour') * 60 + get('minute');
}

/** `HH:MM-HH:MM` as minutes of the day. */
function quietRange(range: string) {
  const [from = 0, to = 0] = range.split('-').map((part) => {
    const [hour, minute] = part.split(':').map(Number);
    return (hour ?? 0) * 60 + (minute ?? 0);
  });
  return { from, to };
}

/** True inside `HH:MM-HH:MM` (lab time). The range may wrap midnight. */
export function inQuietHours(range: string | undefined, date: Date, timeZone: string) {
  if (!range) return false;
  const { from, to } = quietRange(range);
  const now = minuteOfDay(date, timeZone);
  return from < to ? now >= from && now < to : now >= from || now < to;
}

/** When quiet hours next begin or end after `date`. Recomputed on every wake, so a DST change only delays it. */
function nextQuietEdge(range: string, date: Date, timeZone: string) {
  const { from, to } = quietRange(range);
  const target = inQuietHours(range, date, timeZone) ? to : from;
  const minutes = (target - minuteOfDay(date, timeZone) + 1440) % 1440 || 1440;
  const t = date.getTime();
  return t - (t % 60_000) + minutes * 60_000;
}

function findingPath(link: Finding['link']) {
  if (!link) return '/';
  if (link.page === 'security') return link.id ? `/security?host=${encodeURIComponent(link.id)}` : '/security';
  if (link.page === 'application') return link.id ? `/applications/${encodeURIComponent(link.id)}` : '/applications';
  if (link.page === 'unversioned') return '/applications?show=unversioned';
  if (link.page === 'host') return link.id ? `/hosts/${encodeURIComponent(link.id)}` : '/hosts';
  return link.page === 'app' ? '/apps' : `/${link.page}`;
}

/**
 * Many messages as one. Approvals are listed first so a long night of findings never hides one behind "+N more";
 * otherwise oldest first.
 */
function bundle(type: Extract<MessageType, 'digest' | 'summary'>, parts: Message[], at: string, link?: string) {
  const total = parts.length;
  const count = total === 1 ? '1 alert' : `${total} alerts`;
  const ordered = [...parts.filter((m) => m.type === 'approval'), ...parts.filter((m) => m.type !== 'approval')];
  const shown = ordered.map((m) => m.title).slice(0, total > 3 ? 2 : 3);
  return {
    type,
    severity: worst(parts),
    title: type === 'digest' ? `${count} during quiet hours` : `${total} more alerts`,
    basedOn: total > shown.length ? [...shown, `+${total - shown.length} more`] : shown,
    link,
    at,
  } satisfies Message;
}

export function createNotifier(config: NotifyConfig, deps: NotifierDeps): Notifier {
  const fetcher: Fetch = deps.fetch ?? ((url, init) => fetch(url, init));
  const now = deps.now ?? (() => new Date());
  const base = deps.publicUrl?.replace(/\/+$/, '');
  const link = (path: string) => (base ? `${base}${path}` : undefined);
  const quietAt = (at: Date) => inQuietHours(config.quiet_hours, at, deps.timezone);

  if (!deps.memory) mkdirSync(deps.dataDir, { recursive: true });
  const db = new Database(deps.memory ? ':memory:' : join(deps.dataDir, 'notify.db'), { strict: true });
  db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;');
  db.transaction(() => {
    const version = db.query<{ user_version: number }, []>('PRAGMA user_version').get()?.user_version ?? 0;
    for (const [index, sql] of MIGRATIONS.entries()) {
      if (index < version) continue;
      db.exec(sql);
      db.exec(`PRAGMA user_version = ${index + 1}`);
    }
    db.exec(ADOPT_HELD);
  })();
  // Collectors start empty: count downtime as "still seen" so a restart doesn't resolve and resend everything.
  db.query('UPDATE findings SET seen = max(seen, ?)').run(now().getTime());

  let last: NotifyResult | undefined;
  let closed = false;

  /** What a recorded finding is about. A finding that spans hosts has none, whatever was recorded. */
  const about = (findingId: string | null, hostId: string | null, hostKnown: number): Omit<Subject, 'type'> => {
    if (findingId !== null && HOSTLESS_FINDINGS.has(findingId)) return { findingId, hostKnown: true };
    return { findingId: findingId ?? undefined, hostId: hostId ?? undefined, hostKnown: hostKnown === 1 };
  };

  const subject = (row: OutboxRow): Subject => ({
    type: row.type,
    ...about(row.finding_id, row.host_id, row.host_known),
  });

  const enqueue = (message: Message, held: boolean, about?: Omit<Subject, 'type'>) =>
    db
      .query('INSERT INTO outbox (message, finding_id, host_id, host_known, held) VALUES (?, ?, ?, ?, ?)')
      .run(
        JSON.stringify(message),
        about?.findingId ?? null,
        about?.hostId ?? null,
        about?.hostKnown === false ? 0 : 1,
        held ? 1 : 0,
      );

  /** Changes since the last snapshot, recorded and queued in one transaction so each one is sent once. */
  const record = db.transaction((findings: readonly Finding[], approvals: readonly Approval[], at: Date) => {
    const t = at.getTime();
    const iso = at.toISOString();
    const quiet = quietAt(at);
    const add = (message: Message, about?: Omit<Subject, 'type'>) =>
      enqueue(message, quiet && message.severity !== 'crit', about);
    for (const finding of findings) {
      if (RANK[finding.severity] < RANK[config.min_severity]) continue;
      const row = db
        .query<{ severity: Severity; revision: string | null }, [string]>(
          'SELECT severity, revision FROM findings WHERE id = ?',
        )
        .get(finding.id);
      const revision = finding.notificationRevision ?? null;
      const rises = !row || RANK[finding.severity] > RANK[row.severity] || revision !== row.revision;
      if (rises) {
        add(
          {
            type: 'finding',
            severity: finding.severity,
            title: words(finding.title),
            basedOn: finding.basedOn.slice(0, 3),
            link: link(findingPath(finding.link)),
            at: iso,
          },
          about(finding.id, finding.hostId ?? null, 1),
        );
      }
      db.query(
        'INSERT INTO findings (id, severity, title, seen, revision, host_id, host_known) VALUES (?, ?, ?, ?, ?, ?, 1) ON CONFLICT (id) DO UPDATE SET severity = excluded.severity, title = excluded.title, seen = excluded.seen, revision = excluded.revision, host_id = excluded.host_id, host_known = 1',
      ).run(
        finding.id,
        rises ? finding.severity : (row?.severity ?? finding.severity),
        finding.title,
        t,
        revision,
        HOSTLESS_FINDINGS.has(finding.id) ? null : (finding.hostId ?? null),
      );
    }
    const gone = db
      .query<FindingRow & { title: string }, [number]>(
        'SELECT id, title, host_id, host_known, gone_muted FROM findings WHERE seen < ?',
      )
      .all(t - RESOLVE_AFTER_MS);
    for (const row of gone) {
      db.query('DELETE FROM findings WHERE id = ?').run(row.id);
      const what = about(row.id, row.host_id, row.host_known);
      // Muted when it went missing or now, or from before v3 with no host to check: forgotten, never "resolved".
      if (!config.resolved || row.gone_muted === 1 || !what.hostKnown || deps.suppress?.({ type: 'resolved', ...what }))
        continue;
      add({ type: 'resolved', severity: 'info', title: words(`Resolved: ${row.title}`), basedOn: [], at: iso }, what);
    }
    if (config.approvals) {
      for (const approval of approvals) {
        if (approval.status !== 'pending') continue;
        if (db.query('SELECT 1 FROM approvals WHERE id = ?').get(approval.id)) continue;
        db.query('INSERT INTO approvals (id, at) VALUES (?, ?)').run(approval.id, t);
        const { by, client } = approval.requestedBy;
        const what = approval.plan
          ? `${approval.plan.runbookId} on ${approval.plan.hostId}`
          : (approval.tool ?? approval.kind);
        add({
          type: 'approval',
          severity: 'warn',
          title: 'Approval waiting',
          basedOn: [what, `Asked by ${client ? `${by} (${client})` : by}`],
          link: link('/assistant'),
          at: iso,
        });
      }
    }
    db.query('DELETE FROM approvals WHERE at < ?').run(t - KEEP_APPROVALS_MS);
  });

  /**
   * Notes, the first time a recorded finding is missing, whether it was muted then; a finding seen again is cleared.
   * One muted when it went missing is forgotten without "resolved", even if the mute ends before it resolves.
   */
  const markGone = (present: ReadonlySet<string>) => {
    const rows = db.query<FindingRow, []>('SELECT id, host_id, host_known, gone_muted FROM findings').all();
    for (const row of rows) {
      if (present.has(row.id)) {
        if (row.gone_muted !== null) db.query('UPDATE findings SET gone_muted = NULL WHERE id = ?').run(row.id);
      } else if (row.gone_muted === null) {
        // A host-unknown finding is forgotten when it resolves anyway: no need to ask.
        const what = about(row.id, row.host_id, row.host_known);
        const muted = what.hostKnown && (deps.suppress?.({ type: 'resolved', ...what }) ?? false);
        db.query('UPDATE findings SET gone_muted = ? WHERE id = ?').run(muted ? 1 : 0, row.id);
      }
    }
  };

  /**
   * A muted finding is still there: kept fresh so it doesn't resolve. Severity and revision stay as last sent. Only
   * its own id counts: a finding seen under another id of its host is another finding here, so it can never inherit
   * (and silence) the record of a different machine that once had that id.
   */
  const recordAll = db.transaction(
    (findings: readonly Finding[], muted: readonly Finding[], approvals: readonly Approval[], at: Date) => {
      const present = new Set(
        [...findings.filter((f) => RANK[f.severity] >= RANK[config.min_severity]), ...muted].map(({ id }) => id),
      );
      markGone(present);
      for (const finding of muted) {
        db.query('UPDATE findings SET seen = ?, host_id = ?, host_known = 1 WHERE id = ?').run(
          at.getTime(),
          HOSTLESS_FINDINGS.has(finding.id) ? null : (finding.hostId ?? null),
          finding.id,
        );
      }
      record(findings, approvals, at);
    },
  );

  const deliver = async (message: Message, test: boolean) => {
    const channels = await Promise.all(
      config.channels.map(
        (channel): Promise<ChannelResult> =>
          deps.demo
            ? Promise.resolve({ kind: channel.kind, host: channelHost(channel), ok: true })
            : send(channel, message, fetcher),
      ),
    );
    for (const { kind, host, ok, error } of channels) {
      if (!ok) deps.log?.(`notify: ${kind}${host ? ` ${host}` : ''} failed (${error})`);
    }
    last = { at: message.at, test, ok: channels.length > 0 && channels.every(({ ok }) => ok), channels };
    return last;
  };

  /** Free slots in the rate window. Send times are kept in `notify.db`, so a restart doesn't reset the window. */
  const room = (t: number) => {
    db.query('DELETE FROM sent WHERE at <= ?').run(t - RATE_WINDOW_MS);
    return RATE_LIMIT - (db.query<{ n: number }, []>('SELECT count(*) AS n FROM sent').get()?.n ?? 0);
  };

  /** In quiet hours, a non-crit message still waiting (for room) is held for the digest. */
  const holdIfQuiet = (at: Date) => {
    if (quietAt(at))
      db.query("UPDATE outbox SET held = 1 WHERE held = 0 AND json_extract(message, '$.severity') != 'crit'").run();
  };

  /**
   * The next message to send, built now from what is waiting: each message on its own, oldest first, then the held
   * ones as one digest (outside quiet hours), or, in the last free slot, one summary of everything. A suppressed
   * message is dropped here.
   */
  const next = (at: Date, free: number) => {
    const rows = db
      .query<OutboxRow, [number]>(
        "SELECT *, json_extract(message, '$.type') AS type FROM outbox WHERE held = 0 OR ? = 0 ORDER BY held, id",
      )
      .all(quietAt(at) ? 1 : 0);
    const dropped = deps.suppress ? rows.filter((row) => deps.suppress?.(subject(row))) : [];
    if (dropped.length)
      db.transaction(() => {
        for (const { id } of dropped) db.query('DELETE FROM outbox WHERE id = ?').run(id);
      })();
    const gone = new Set(dropped);
    const waiting = gone.size ? rows.filter((row) => !gone.has(row)) : rows;
    const held = waiting.filter((row) => row.held);
    const [first] = waiting;
    if (!first) return undefined;
    const units = waiting.length - held.length + (held.length ? 1 : 0);
    const iso = at.toISOString();
    const parts = (list: OutboxRow[]) => list.map((row) => JSON.parse(row.message) as Message);
    if (units > free && free === 1)
      return { message: bundle('summary', parts(waiting), iso, link('/')), rows: waiting };
    if (!first.held) return { message: JSON.parse(first.message) as Message, rows: [first] };
    return { message: bundle('digest', parts(held), iso, link('/')), rows: held };
  };

  /** Sends while there is room and something waits. Rows leave the outbox once their send was tried. */
  const sendWaiting = async () => {
    while (!closed) {
      const at = now();
      const t = at.getTime();
      holdIfQuiet(at);
      const free = room(t);
      if (free <= 0) return;
      const out = next(at, free);
      if (!out) return;
      db.query('INSERT INTO sent (at) VALUES (?)').run(t);
      await deliver(out.message, false);
      if (closed) return;
      db.transaction(() => {
        for (const { id } of out.rows) db.query('DELETE FROM outbox WHERE id = ?').run(id);
      })();
    }
  };

  /**
   * When a drain could next send something that waits: the rate window frees, quiet hours end with a digest held, or
   * quiet hours begin while a message waits for room (so it joins the digest). Undefined when nothing waits. `at`
   * itself when there is work already: a message ready with room, or one to hold now that quiet hours have begun.
   * Everything here is read at one `at`, so no boundary can fall between two reads.
   */
  const wakeAt = (at: Date) => {
    const t = at.getTime();
    const counts = db
      .query<{ total: number; held: number; loose: number }, []>(
        "SELECT count(*) AS total, coalesce(sum(held), 0) AS held, coalesce(sum(held = 0 AND json_extract(message, '$.severity') != 'crit'), 0) AS loose FROM outbox",
      )
      .get();
    if (!counts?.total) return undefined;
    const quiet = quietAt(at);
    // In quiet hours only a crit not held yet can use a free slot.
    const ready = quiet ? counts.total - counts.held - counts.loose : counts.total;
    if ((ready && room(t) > 0) || (quiet && counts.loose)) return t;
    const times: number[] = [];
    if (ready) {
      const oldest = db.query<{ at: number | null }, []>('SELECT min(at) AS at FROM sent').get()?.at;
      if (oldest != null) times.push(oldest + RATE_WINDOW_MS);
    }
    if (config.quiet_hours && ((quiet && counts.held) || (!quiet && counts.loose)))
      times.push(nextQuietEdge(config.quiet_hours, at, deps.timezone));
    return times.length ? Math.min(...times) : undefined;
  };

  const timer =
    deps.timer ??
    ((wake: () => void, ms: number) => {
      const handle = setTimeout(wake, ms);
      handle.unref?.();
      return () => clearTimeout(handle);
    });
  let cancelWake: (() => void) | undefined;
  /** Work that is due already: a boundary passed after the drain's last look. Sent with no timer. */
  const due = () => {
    const at = now();
    const wake = wakeAt(at);
    return wake !== undefined && wake <= at.getTime();
  };
  /** A wake at least a second away, so a due wake that finds nothing to do can never spin. */
  const planWake = () => {
    cancelWake?.();
    cancelWake = undefined;
    const at = now();
    const wake = closed ? undefined : wakeAt(at);
    if (wake === undefined) return;
    cancelWake = timer(
      () => {
        cancelWake = undefined;
        kick();
      },
      Math.max(wake - at.getTime(), 1000),
    );
  };

  /** A drain nobody awaits: a failure is logged by name only. */
  const kick = () => {
    void drain().catch((error: unknown) =>
      deps.log?.(`notify: drain failed (${error instanceof Error ? error.name : 'error'})`),
    );
  };

  /** One drain at a time; a snapshot during a send just asks for another pass. */
  let draining: Promise<void> | undefined;
  let dirty = false;
  const drain = (): Promise<void> => {
    dirty = true;
    if (draining) return draining;
    const run = async () => {
      try {
        await Promise.resolve();
        // A few extra passes while work is due (a boundary passed mid-drain); past that, the timer takes over.
        let extra = 3;
        while (dirty && !closed) {
          dirty = false;
          await sendWaiting();
          if (!dirty && !closed && extra-- > 0 && due()) dirty = true;
        }
      } finally {
        draining = undefined;
        if (!closed) planWake();
      }
    };
    draining = run();
    return draining;
  };

  const active = () => !closed && config.enabled && config.channels.length > 0;

  return {
    start() {
      if (active()) kick();
    },
    async onSnapshot(findings, approvals, muted = []) {
      if (!active()) return;
      recordAll(findings, muted, approvals, now());
      await drain();
    },
    async test() {
      const at = now().toISOString();
      if (!config.channels.length) return { at, test: true, ok: false, channels: [] };
      return deliver(
        {
          type: 'test',
          severity: 'info',
          title: 'Keepwatch test message',
          basedOn: ['Notifications reach this channel'],
          link: link('/settings'),
          at,
        },
        true,
      );
    },
    view: () => ({
      enabled: config.enabled,
      minSeverity: config.min_severity,
      approvals: config.approvals,
      resolved: config.resolved,
      ...(config.quiet_hours ? { quietHours: config.quiet_hours } : {}),
      channels: config.channels.map((channel) => ({ kind: channel.kind, host: channelHost(channel) })),
      ...(last ? { last } : {}),
    }),
    close() {
      if (closed) return;
      closed = true;
      cancelWake?.();
      db.close();
    },
  };
}
