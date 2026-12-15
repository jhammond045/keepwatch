import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { CollectorStatus, Finding, HostSummary, SecurityScan, SecurityView } from '@keepwatch/shared';
import type { Collector, CollectorContext } from '../collectors/types';
import { DAY } from '../time';
import type { ScanHost } from './config';
import { incomplete, markChanges, scanFindings } from './findings';
import { runner } from './runner';
import { scanHost } from './scan';

const dayMs = DAY * 1000;
const key = (host: ScanHost) => createHash('sha256').update(JSON.stringify(host)).digest('hex');
type Saved = { scan: SecurityScan; revision: string; findings: Finding[] };

/** Separate from metrics so normal snapshots and agent heartbeats never serialize the package lists. */
export class SecurityChecks implements Collector {
  readonly id = 'security';
  readonly kind = 'security';
  readonly name = 'Daily security scan';
  readonly intervalSeconds = DAY;
  private readonly db: Database;
  private readonly saved = new Map<string, Saved>();

  constructor(
    private readonly hosts: ScanHost[],
    dataDir: string,
    memory: boolean,
    private readonly runFor = runner,
  ) {
    this.db = new Database(memory ? ':memory:' : join(dataDir, 'security.db'), { strict: true });
    this.db.exec(`PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS latest (host TEXT PRIMARY KEY, config TEXT, revision TEXT, report TEXT)`);
    for (const host of hosts) {
      const row = this.db
        .query<{ revision: string; report: string }, [string, string]>(
          'SELECT revision, report FROM latest WHERE host=? AND config=?',
        )
        .get(host.host_id, key(host));
      if (!row) continue;
      const scan = JSON.parse(row.report) as SecurityScan;
      this.saved.set(host.host_id, { scan, revision: row.revision, findings: scanFindings(scan, row.revision) });
    }
  }

  close() {
    this.db.close();
  }

  nextRunAt() {
    if (this.saved.size !== this.hosts.length) return 0;
    return Math.min(...[...this.saved.values()].map(({ scan }) => Date.parse(scan.attemptedAt))) + dayMs;
  }

  view(running: boolean): SecurityView {
    const next = this.nextRunAt();
    return {
      running,
      enabled: true,
      intervalSeconds: DAY,
      nextRunAt: next ? new Date(next).toISOString() : undefined,
      hosts: this.hosts.map(({ host_id }) => ({ hostId: host_id, scan: this.saved.get(host_id)?.scan })),
    };
  }

  /** The latest scan for one host, if it has one. */
  scan(hostId: string): SecurityScan | undefined {
    return this.saved.get(hostId)?.scan;
  }

  findings(hosts: HostSummary[], now: Date): Finding[] {
    return [...this.saved.values()].flatMap(({ scan, findings }) => {
      const { hostId } = scan;
      const name = hosts.find((h) => h.id === hostId)?.name ?? hostId;
      const rows = findings.map((f) => ({ ...f, title: `${name} · ${f.title}` }));
      if (now.getTime() - Date.parse(scan.attemptedAt) > dayMs + 3600_000)
        rows.push({
          id: `security:${encodeURIComponent(hostId)}:overdue`,
          title: `${name} · Security scan overdue`,
          severity: 'warn',
          source: 'rule',
          hostId,
          link: { page: 'security', id: hostId },
          basedOn: [`Last attempt ${scan.attemptedAt}`],
        });
      return rows;
    });
  }

  private summary() {
    const scans = [...this.saved.values()].map((item) => item.scan);
    const gaps = scans.filter(incomplete).length;
    return {
      items: `${scans.length} of ${this.hosts.length} hosts checked`,
      warning: gaps ? `Incomplete checks on ${gaps} of ${this.hosts.length} hosts. See Security.` : undefined,
    };
  }

  status(): CollectorStatus {
    const { items, warning } = this.summary();
    const due = this.nextRunAt();
    return {
      id: this.id,
      name: this.name,
      kind: this.kind,
      intervalSeconds: DAY,
      items,
      error: warning,
      lastRunAt: due ? new Date(due - dayMs).toISOString() : undefined,
      status: !due || warning ? 'warn' : 'ok',
    };
  }

  async run({ signal, now }: CollectorContext) {
    const started = Date.now();
    for (const [index, host] of this.hosts.entries()) {
      signal.throwIfAborted();
      const previous = this.saved.get(host.host_id);
      const budget = Math.min(2 * 3600_000, Math.floor((20 * 3600_000) / this.hosts.length));
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(budget)]);
      const scan = await scanHost(
        host,
        this.runFor(host, deadline),
        index === 0 ? now : new Date(now.getTime() + (Date.now() - started)),
        previous?.scan,
      );
      signal.throwIfAborted();
      const revision = !previous || markChanges(scan, previous.scan) ? scan.attemptedAt : previous.revision;
      this.db
        .query('INSERT OR REPLACE INTO latest VALUES (?, ?, ?, ?)')
        .run(host.host_id, key(host), revision, JSON.stringify(scan));
      this.saved.set(host.host_id, { scan, revision, findings: scanFindings(scan, revision) });
    }
    return this.summary();
  }
}
