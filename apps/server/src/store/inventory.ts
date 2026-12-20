/**
 * Fleet map inventory, kept in its own `inventory.db` in the data dir (mode 0600): numbered revisions of the
 * editable document, the last 100 kept, and what discovery observed in the last 90 days. Beside them, what was
 * observed for apps: each host's agent inventory, each T3 Code server's last read, where each code link was last
 * found, and move events. Separate from `keepwatch.db` so it can be backed up, reset or dropped without touching
 * history, and so a save never waits on collector writes. Every table is created on open, so no migration is needed.
 */
import { Database } from 'bun:sqlite';
import { closeSync, fchmodSync, mkdirSync, openSync } from 'node:fs';
import { join } from 'node:path';
import type {
  AppEvent,
  FleetInventory,
  FleetObservation,
  FleetWorkload,
  HostInventory,
  InventoryState,
} from '@keepwatch/shared';
import type { LinkState } from '../app-model';
import type { AgentInventory } from '../collectors/agent';
import type { T3Read } from '../collectors/t3code';
import { type FileFingerprint, readBoundedFile } from '../files';
import {
  developmentNow,
  developmentUnavailable,
  maxDevelopmentBytes,
  maxInventoryBytes,
  parseDevelopment,
  readSeed,
  validateInventory,
} from '../fleet';
import { type DiscoveryFeed, feedMaxAgeMs, fresh, maxFeedBytes, parseFeed } from './discovery';
import { parseWyze, withWyze } from './wyze';

const maxWyzeBytes = 4 * 1024 * 1024;

/** A save that started from an older revision than the latest. */
export class InventoryConflict extends Error {}

export { maxInventoryBytes };

const keepRevisions = 100;
const keepObservationsMs = 90 * 24 * 3600 * 1000;
const maxObservations = 5000;
/** A sighting further ahead of this server's clock than this is refused. */
const maxSkewMs = feedMaxAgeMs;
const pruneEveryMs = 3600 * 1000;
/** A host's agent inventory is dropped after a month without a report. */
const keepHostInventoryMs = 30 * 24 * 3600 * 1000;

export interface InventoryOptions {
  /** YAML or JSON file imported as revision 1 the first time the map is read. */
  seed?: string;
  /** JSON discovery feed (`fleet.discovery`), parsed again only when the file changed. */
  discovery?: string;
  /** Wyze inventory file (`fleet.wyze`), joined to observations by MAC, parsed again only when it changed. */
  wyze?: string;
  /** JSON development feed (`fleet.development`), parsed again only when the file changed. */
  development?: string;
  /** In demo mode: the fixture document, imported the same way. */
  demo?: FleetInventory;
  /** In demo mode: a fixture discovery feed, in place of the file. */
  demoDiscovery?: DiscoveryFeed;
  /** In demo mode: makes a fresh fixture Wyze file, in place of the real one. */
  demoWyze?: () => unknown;
  /** In demo mode: fixture workloads, in place of the development feed. */
  demoWorkloads?: FleetWorkload[];
  /** In demo mode: fixture agent inventories. */
  demoHosts?: HostInventory[];
}

export class InventoryStore {
  private db: Database;
  /** The last discovery feed read, and the file it came from. */
  private feed?: { fingerprint: FileFingerprint; feed?: DiscoveryFeed & { updated: number } };
  private prunedAt = 0;
  /** The last Wyze file read, and the file it came from. */
  private wyze?: { fingerprint: FileFingerprint; data?: unknown };
  /** The last development feed read, and the file it came from. */
  private development?: {
    fingerprint: FileFingerprint;
    feed?: { updated: number; workloads: FleetWorkload[] };
  };
  constructor(
    dir: string,
    memory = false,
    private options: InventoryOptions = {},
  ) {
    const path = memory ? ':memory:' : join(dir, 'inventory.db');
    if (!memory) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const fd = openSync(path, 'a', 0o600);
      try {
        fchmodSync(fd, 0o600);
      } finally {
        closeSync(fd);
      }
    }
    this.db = new Database(path, { strict: true });
    this.db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS versions(
        revision INTEGER PRIMARY KEY, at INTEGER NOT NULL, author TEXT NOT NULL, message TEXT NOT NULL,
        body TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS observations(id TEXT PRIMARY KEY, seen INTEGER NOT NULL, body TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS observations_seen ON observations(seen);
      CREATE TABLE IF NOT EXISTS polls(source TEXT PRIMARY KEY, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS code_links(app TEXT NOT NULL, link TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(app, link));
      CREATE TABLE IF NOT EXISTS app_events(id INTEGER PRIMARY KEY, app TEXT NOT NULL, at INTEGER NOT NULL, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS t3_reads(server TEXT PRIMARY KEY, at INTEGER NOT NULL, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS host_inventory(
        host TEXT PRIMARY KEY, received INTEGER NOT NULL, seen INTEGER NOT NULL, hash TEXT NOT NULL, body TEXT NOT NULL
      );`);
    if (options.demoDiscovery) this.observe(options.demoDiscovery.observations);
    for (const host of options.demoHosts ?? []) {
      const { hostId, receivedAt: _r, seen: _s, ...inventory } = host;
      this.recordHostInventory(hostId, inventory, Date.now());
    }
  }

  /**
   * Keeps a host's latest agent inventory. A hash-only one (nothing changed on the agent) only marks the stored one
   * as still current, or answers `unknown` when its hash isn't the stored one.
   */
  recordHostInventory(host: string, inventory: AgentInventory, now = Date.now()): 'stored' | 'unchanged' | 'unknown' {
    const whole = inventory.units !== undefined || inventory.locations !== undefined || inventory.roots !== undefined;
    return this.db
      .transaction(() => {
        const expired = this.db
          .query<{ host: string }, [number]>('DELETE FROM host_inventory WHERE seen<? RETURNING host')
          .all(now - keepHostInventoryMs);
        for (const row of expired) this.parsed.delete(row.host);
        const row = this.db.query<{ hash: string }, [string]>('SELECT hash FROM host_inventory WHERE host=?').get(host);
        if (!whole) {
          if (row?.hash !== inventory.hash) return 'unknown';
          this.db.run('UPDATE host_inventory SET seen=? WHERE host=?', [now, host]);
          return 'unchanged';
        }
        this.parsed.delete(host);
        this.db.run(
          'INSERT INTO host_inventory VALUES(?,?,?,?,?) ON CONFLICT(host) DO UPDATE SET received=excluded.received,seen=excluded.seen,hash=excluded.hash,body=excluded.body',
          [host, now, now, inventory.hash, JSON.stringify(inventory)],
        );
        return 'stored';
      })
      .immediate();
  }

  /** Where each app code link was last found and how to recognise it (see app-model.ts). */
  linkState(app: string, link: string): LinkState | undefined {
    const row = this.db
      .query<{ body: string }, [string, string]>('SELECT body FROM code_links WHERE app=? AND link=?')
      .get(app, link);
    return row ? (JSON.parse(row.body) as LinkState) : undefined;
  }

  setLinkState(app: string, link: string, state: LinkState) {
    this.db.run('INSERT INTO code_links VALUES(?,?,?) ON CONFLICT(app,link) DO UPDATE SET body=excluded.body', [
      app,
      link,
      JSON.stringify(state),
    ]);
  }

  /** Drops link state for apps and links the inventory no longer has, so a renamed link starts fresh. */
  pruneLinks(keep: { app: string; link: string }[]) {
    const wanted = new Set(keep.map((k) => `${k.app}\n${k.link}`));
    const rows = this.db.query<{ app: string; link: string }, []>('SELECT app, link FROM code_links').all();
    for (const row of rows)
      if (!wanted.has(`${row.app}\n${row.link}`))
        this.db.run('DELETE FROM code_links WHERE app=? AND link=?', [row.app, row.link]);
  }

  /** The app's last 20 events, newest first. Events older than 90 days are dropped. */
  events(app: string): AppEvent[] {
    return this.db
      .query<{ body: string }, [string]>('SELECT body FROM app_events WHERE app=? ORDER BY id DESC LIMIT 20')
      .all(app)
      .map((row) => JSON.parse(row.body) as AppEvent);
  }

  addEvent(event: AppEvent) {
    const at = Date.parse(event.at);
    this.db.run('INSERT INTO app_events(app,at,body) VALUES(?,?,?)', [event.appId, at, JSON.stringify(event)]);
    this.db.run('DELETE FROM app_events WHERE at<?', [at - keepObservationsMs]);
  }

  /**
   * The current document: the latest revision, else the demo document, else empty. Never reads the seed file here
   * (that is `seed()`, bounded and async, run at startup and before every save), so a snapshot can't block on it.
   */
  document(): FleetInventory {
    const current = this.latest();
    if (current) return JSON.parse(current.body) as FleetInventory;
    return this.options.demo ?? { devices: [], applications: [] };
  }

  /** The last good read of each T3 Code server (see collectors/t3code.ts). Never thread content. */
  t3Reads(): T3Read[] {
    return this.db
      .query<{ body: string }, []>('SELECT body FROM t3_reads ORDER BY server')
      .all()
      .map((row) => JSON.parse(row.body) as T3Read);
  }

  saveT3Read(read: T3Read, now = Date.now()) {
    this.db.run(
      'INSERT INTO t3_reads VALUES(?,?,?) ON CONFLICT(server) DO UPDATE SET at=excluded.at,body=excluded.body',
      [read.server.id, now, JSON.stringify(read)],
    );
  }

  /** Every host's latest agent inventory, or one host's. Parsed bodies are cached until a new one arrives. */
  hostInventories(host?: string): HostInventory[] {
    const rows = this.db
      .query<{ host: string; received: number; seen: number }, [string | null]>(
        'SELECT host,received,seen FROM host_inventory WHERE ?1 IS NULL OR host=?1 ORDER BY host',
      )
      .all(host ?? null);
    return rows.map((row) => {
      let cached = this.parsed.get(row.host);
      if (cached?.received !== row.received) {
        const body = this.db
          .query<{ body: string }, [string]>('SELECT body FROM host_inventory WHERE host=?')
          .get(row.host)?.body;
        cached = { received: row.received, inventory: JSON.parse(body ?? '{}') as AgentInventory };
        this.parsed.set(row.host, cached);
      }
      return {
        ...cached.inventory,
        hostId: row.host,
        receivedAt: new Date(row.received).toISOString(),
        seen: new Date(row.seen).toISOString(),
      };
    });
  }
  private readonly parsed = new Map<string, { received: number; inventory: AgentInventory }>();

  close() {
    this.db.close();
  }

  private latest() {
    return this.db
      .query<{ revision: number; body: string }, []>(
        'SELECT revision,body FROM versions ORDER BY revision DESC LIMIT 1',
      )
      .get();
  }

  revision(): number {
    return (
      this.db.query<{ revision: number }, []>('SELECT revision FROM versions ORDER BY revision DESC LIMIT 1').get()
        ?.revision ?? 0
    );
  }

  version(revision: number): FleetInventory | undefined {
    const row = this.db.query<{ body: string }, [number]>('SELECT body FROM versions WHERE revision=?').get(revision);
    return row ? JSON.parse(row.body) : undefined;
  }

  /**
   * Saves a whole document as the next revision. Throws `InventoryConflict` when `base` isn't the latest revision,
   * and a validation error for anything `validateInventory` refuses. An unchanged document keeps its revision.
   */
  save(base: number, value: unknown, message: string, author: string): number {
    const body = JSON.stringify(validateInventory(value));
    if (Buffer.byteLength(body) > maxInventoryBytes) throw Error('Inventory too large');
    return this.db
      .transaction(() => {
        const previous = this.latest();
        if ((previous?.revision ?? 0) !== base) throw new InventoryConflict('Inventory changed. Reload before saving.');
        if (previous?.body === body) return base;
        const revision = base + 1;
        this.db.run('INSERT INTO versions VALUES (?,?,?,?,?)', [revision, Date.now(), author, message, body]);
        this.db.run('DELETE FROM versions WHERE revision<=?', [revision - keepRevisions]);
        return revision;
      })
      .immediate();
  }

  /**
   * The first read of an empty store imports the seed (or the demo document) as revision 1, so every editor and
   * proposal starts from a stored revision and a seed file that changes later can't slip under a revision-0 save.
   * A seed that can't be read is not imported; the map stays empty with a warning until it can.
   */
  async seed(): Promise<string[]> {
    if (this.revision() || (!this.options.demo && !this.options.seed)) return [];
    const seed = this.options.demo ? { inventory: this.options.demo, warnings: [] } : await readSeed(this.options.seed);
    if (!seed.inventory) return seed.warnings;
    const body = JSON.stringify(validateInventory(seed.inventory));
    if (Buffer.byteLength(body) > maxInventoryBytes) return ['Inventory file unavailable or invalid.'];
    this.db
      .transaction(() => {
        if (this.revision()) return;
        const message = this.options.demo ? 'Demo inventory' : 'Imported inventory file';
        this.db.run('INSERT INTO versions VALUES (?,?,?,?,?)', [1, Date.now(), 'seed', message, body]);
      })
      .immediate();
    return seed.warnings;
  }

  /**
   * Records observations; an older sighting never replaces a newer one, and one dated more than ten minutes ahead is
   * refused. Keeps the newest 5000 and drops any not seen for 90 days.
   */
  observe(items: FleetObservation[], now = Date.now(), poll?: { source: string; at: number }) {
    const write = this.db.prepare(
      'INSERT INTO observations VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET seen=excluded.seen,body=excluded.body WHERE excluded.seen>observations.seen',
    );
    this.db.transaction(() => {
      for (const item of items) if (item.seen <= now + maxSkewMs) write.run(item.id, item.seen, JSON.stringify(item));
      // Recorded even when the poll found nothing, so an empty poll clears the associations before it.
      if (poll)
        this.db.run('INSERT INTO polls VALUES(?,?) ON CONFLICT(source) DO UPDATE SET at=MAX(at,excluded.at)', [
          poll.source,
          poll.at,
        ]);
      this.prune(now);
    })();
  }

  private prune(now: number) {
    this.prunedAt = now;
    this.db.run('DELETE FROM observations WHERE seen<?', [now - keepObservationsMs]);
    this.db.run(
      'DELETE FROM observations WHERE id IN (SELECT id FROM observations ORDER BY seen DESC, id LIMIT -1 OFFSET ?)',
      [maxObservations],
    );
  }

  /**
   * Newest first, seen in the last 90 days. A Deco client's access point (and a mesh link) is dropped once it expires
   * or a later Deco poll, even an empty one, no longer reported it, so a roamed or departed client never keeps an old
   * association.
   */
  observations(now = Date.now()): FleetObservation[] {
    const list: FleetObservation[] = this.db
      .query<{ body: string }, [number, number]>(
        'SELECT body FROM observations WHERE seen>=? ORDER BY seen DESC, id LIMIT ?',
      )
      .all(now - keepObservationsMs, maxObservations)
      .map((r) => JSON.parse(r.body));
    const polls = new Map(
      this.db
        .query<{ source: string; at: number }, []>('SELECT source,at FROM polls')
        .all()
        .map((p) => [p.source, p.at]),
    );
    for (const o of list) if (o.expires && (o.expires < now || o.seen < (polls.get(o.source) ?? 0))) delete o.via;
    return list;
  }

  /**
   * The feed's services and apps. Its observations are recorded only when the file changed since the last read, so a
   * page load costs a stat. Undefined, with a warning, when unusable.
   */
  private async discovered(warnings: string[], now: number): Promise<DiscoveryFeed | undefined> {
    if (this.options.demoDiscovery) return this.options.demoDiscovery;
    if (!this.options.discovery) return;
    try {
      const read = await readBoundedFile(this.options.discovery, maxFeedBytes, { unchanged: this.feed?.fingerprint });
      if (read.text !== undefined) {
        this.feed = { fingerprint: read.fingerprint };
        const feed = parseFeed(JSON.parse(read.text));
        this.feed.feed = feed;
        if (fresh(feed.updated, now)) this.observe(feed.observations, now);
      }
      const feed = this.feed?.feed;
      if (!feed || !fresh(feed.updated, now)) throw Error('Stale feed');
      return { observations: feed.observations, services: feed.services, apps: feed.apps };
    } catch {
      warnings.push('Discovery feed missing, invalid or over ten minutes old.');
    }
  }

  /** Demo workloads, or the development feed's, parsed again only when the file changed. */
  private async workloads(now: number): Promise<{ workloads: FleetWorkload[]; warning?: string }> {
    if (this.options.demoWorkloads) return { workloads: this.options.demoWorkloads };
    if (!this.options.development) return { workloads: [] };
    try {
      const read = await readBoundedFile(this.options.development, maxDevelopmentBytes, {
        unchanged: this.development?.fingerprint,
      });
      if (read.text !== undefined) {
        this.development = { fingerprint: read.fingerprint };
        this.development.feed = parseDevelopment(read.text);
      }
      if (!this.development?.feed) throw Error('Invalid feed');
      return developmentNow(this.development.feed, now);
    } catch {
      return { workloads: [], warning: developmentUnavailable };
    }
  }

  /** The Wyze file, parsed again only when it changed. */
  private async readWyze(warnings: string[]): Promise<unknown> {
    if (!this.options.wyze) return;
    try {
      const read = await readBoundedFile(this.options.wyze, maxWyzeBytes, { unchanged: this.wyze?.fingerprint });
      if (read.text !== undefined) {
        this.wyze = { fingerprint: read.fingerprint };
        this.wyze.data = parseWyze(JSON.parse(read.text));
      }
      if (!this.wyze?.data) throw Error('Invalid Wyze file');
      return this.wyze.data;
    } catch {
      warnings.push('Wyze inventory missing, invalid or over 20 minutes old.');
    }
  }

  /** The stored document and its revision, importing the seed first. Reads no feed. */
  async current(): Promise<{ revision: number; inventory: FleetInventory; warnings: string[] }> {
    const warnings = await this.seed();
    const latest = this.latest();
    return {
      revision: latest?.revision ?? 0,
      inventory: latest ? JSON.parse(latest.body) : { devices: [], applications: [] },
      warnings,
    };
  }

  async state(editable: boolean, now = Date.now()): Promise<InventoryState> {
    const warnings = await this.seed();
    if (now - this.prunedAt > pruneEveryMs) this.prune(now);
    const current = this.latest();
    const document: FleetInventory = current ? JSON.parse(current.body) : { devices: [], applications: [] };
    const history = this.db
      .query<{ revision: number; at: number; author: string; message: string }, []>(
        'SELECT revision,at,author,message FROM versions ORDER BY revision DESC',
      )
      .all()
      .map((row) => ({ ...row, at: new Date(row.at).toISOString() }));
    const feed = await this.discovered(warnings, now);
    const development = await this.workloads(now);
    if (development.warning) warnings.push(development.warning);
    const workloads = development.workloads;
    let observations = this.observations(now);
    const wyze = this.options.demoWyze?.() ?? (await this.readWyze(warnings));
    if (wyze) {
      try {
        observations = withWyze(observations, wyze, now);
      } catch {
        warnings.push('Wyze inventory missing, invalid or over 20 minutes old.');
      }
    }
    return {
      ...document,
      revision: current?.revision ?? 0,
      history,
      warnings,
      editable,
      observations,
      workloads,
      discoveredServices: feed?.services,
      discoveredApps: feed?.apps,
    };
  }
}
