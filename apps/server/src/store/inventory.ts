/**
 * Fleet map inventory, kept in its own `inventory.db` in the data dir (mode 0600): numbered revisions of the
 * editable document, the last 100 kept, and what discovery observed in the last 90 days. Separate from `keepwatch.db` so it can be backed up, reset or dropped
 * without touching history, and so a save never waits on collector writes.
 */
import { Database } from 'bun:sqlite';
import { closeSync, fchmodSync, mkdirSync, openSync } from 'node:fs';
import { join } from 'node:path';
import type { FleetInventory, FleetObservation, InventoryState } from '@keepwatch/shared';
import { maxInventoryBytes, readSeed, validateInventory } from '../fleet';
import { type DiscoveryFeed, readDiscovery } from './discovery';

/** A save that started from an older revision than the latest. */
export class InventoryConflict extends Error {}

export { maxInventoryBytes };

const keepRevisions = 100;
const keepObservationsMs = 90 * 24 * 3600 * 1000;
const maxObservations = 5000;

export interface InventoryOptions {
  /** YAML or JSON file imported as revision 1 the first time the map is read. */
  seed?: string;
  /** JSON discovery feed, read on each request (`fleet.discovery`). */
  discovery?: string;
  /** In demo mode: the fixture document, imported the same way. */
  demo?: FleetInventory;
  /** In demo mode: a fixture discovery feed, in place of the file. */
  demoDiscovery?: DiscoveryFeed;
}

export class InventoryStore {
  private db: Database;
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
      CREATE TABLE IF NOT EXISTS observations(id TEXT PRIMARY KEY, seen INTEGER NOT NULL, body TEXT NOT NULL);`);
    if (options.demoDiscovery) this.observe(options.demoDiscovery.observations);
  }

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
    return this.latest()?.revision ?? 0;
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
    if (this.latest() || (!this.options.demo && !this.options.seed)) return [];
    const seed = this.options.demo ? { inventory: this.options.demo, warnings: [] } : await readSeed(this.options.seed);
    if (!seed.inventory) return seed.warnings;
    const body = JSON.stringify(validateInventory(seed.inventory));
    if (Buffer.byteLength(body) > maxInventoryBytes) return ['Inventory file unavailable or invalid.'];
    this.db
      .transaction(() => {
        if (this.latest()) return;
        const message = this.options.demo ? 'Demo inventory' : 'Imported inventory file';
        this.db.run('INSERT INTO versions VALUES (?,?,?,?,?)', [1, Date.now(), 'seed', message, body]);
      })
      .immediate();
    return seed.warnings;
  }

  /** Records observations; an older sighting never replaces a newer one. Drops any not seen for 90 days. */
  observe(items: FleetObservation[], now = Date.now()) {
    const write = this.db.prepare(
      'INSERT INTO observations VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET seen=excluded.seen,body=excluded.body WHERE excluded.seen>observations.seen',
    );
    this.db.transaction(() => {
      for (const item of items) write.run(item.id, item.seen, JSON.stringify(item));
      this.db.run('DELETE FROM observations WHERE seen<?', [now - keepObservationsMs]);
    })();
  }

  observations(): FleetObservation[] {
    return this.db
      .query<{ body: string }, [number]>('SELECT body FROM observations ORDER BY seen DESC, id LIMIT ?')
      .all(maxObservations)
      .map((r) => JSON.parse(r.body));
  }

  /** The feed's services and apps, after recording its observations. Undefined, with a warning, when unusable. */
  private async discovered(warnings: string[]): Promise<DiscoveryFeed | undefined> {
    if (this.options.demoDiscovery) return this.options.demoDiscovery;
    if (!this.options.discovery) return;
    try {
      const feed = await readDiscovery(this.options.discovery);
      this.observe(feed.observations);
      return feed;
    } catch {
      warnings.push('Discovery feed missing, invalid or over ten minutes old.');
    }
  }

  async state(editable: boolean): Promise<InventoryState> {
    const warnings = await this.seed();
    const current = this.latest();
    const document: FleetInventory = current ? JSON.parse(current.body) : { devices: [], applications: [] };
    const history = this.db
      .query<{ revision: number; at: number; author: string; message: string }, []>(
        'SELECT revision,at,author,message FROM versions ORDER BY revision DESC',
      )
      .all()
      .map((row) => ({ ...row, at: new Date(row.at).toISOString() }));
    const feed = await this.discovered(warnings);
    return {
      ...document,
      revision: current?.revision ?? 0,
      history,
      warnings,
      editable,
      observations: this.observations(),
      discoveredServices: feed?.services,
      discoveredApps: feed?.apps,
    };
  }
}
