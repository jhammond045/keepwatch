/**
 * Fleet map inventory, kept in its own `inventory.db` in the data dir (mode 0600): numbered revisions of the
 * editable document, the last 100 kept, and what discovery observed in the last 90 days. Separate from `keepwatch.db` so it can be backed up, reset or dropped
 * without touching history, and so a save never waits on collector writes.
 */
import { Database } from 'bun:sqlite';
import { closeSync, fchmodSync, mkdirSync, openSync } from 'node:fs';
import { join } from 'node:path';
import type { FleetInventory, FleetObservation, FleetWorkload, InventoryState } from '@keepwatch/shared';
import { readDevelopment, readSeed, validateInventory } from '../fleet';
import { type DiscoveryFeed, readDiscovery, readSmallFile } from './discovery';
import { withWyze } from './wyze';

/** A save that started from an older revision than the latest. */
export class InventoryConflict extends Error {}

export const maxInventoryBytes = 224 * 1024;
const keepRevisions = 100;
const keepObservationsMs = 90 * 24 * 3600 * 1000;
const maxObservations = 5000;

export interface InventoryOptions {
  /** YAML or JSON file read until the first save. */
  seed?: string;
  /** JSON discovery feed, read on each request (`fleet.discovery`). */
  discovery?: string;
  /** Wyze inventory file, joined to observations on each request (`fleet.wyze`). */
  wyze?: string;
  /** JSON development feed, read on each request (`fleet.development`). */
  development?: string;
  /** In demo mode: the fixture document, used the same way. */
  demo?: FleetInventory;
  /** In demo mode: a fixture discovery feed, in place of the file. */
  demoDiscovery?: DiscoveryFeed;
  /** In demo mode: makes a fresh fixture Wyze file, in place of the real one. */
  demoWyze?: () => unknown;
  /** In demo mode: fixture workloads, in place of the development feed. */
  demoWorkloads?: FleetWorkload[];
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

  /**
   * Newest first. A Deco client's access point is dropped once it expires or a later Deco poll no longer reported the
   * client, so a roamed or departed client never keeps an old association.
   */
  observations(now = Date.now()): FleetObservation[] {
    const list: FleetObservation[] = this.db
      .query<{ body: string }, [number]>('SELECT body FROM observations ORDER BY seen DESC, id LIMIT ?')
      .all(maxObservations)
      .map((r) => JSON.parse(r.body));
    const lastPoll = list.reduce((time, o) => (o.source === 'Deco' ? Math.max(time, o.seen) : time), 0);
    for (const o of list) if (o.expires && (o.expires < now || o.seen < lastPoll)) delete o.via;
    return list;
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

  private async readWyze(warnings: string[]): Promise<unknown> {
    if (!this.options.wyze) return;
    try {
      return JSON.parse(await readSmallFile(this.options.wyze, 4 * 1024 * 1024));
    } catch {
      warnings.push('Wyze inventory missing, invalid or over 20 minutes old.');
    }
  }

  async state(editable: boolean): Promise<InventoryState> {
    const current = this.latest();
    const empty: FleetInventory = { devices: [], applications: [] };
    let document = current ? (JSON.parse(current.body) as FleetInventory) : (this.options.demo ?? empty);
    const warnings: string[] = [];
    if (!current && !this.options.demo && this.options.seed) {
      const seed = await readSeed(this.options.seed);
      document = seed.inventory ?? empty;
      warnings.push(...seed.warnings);
    }
    const history = this.db
      .query<{ revision: number; at: number; author: string; message: string }, []>(
        'SELECT revision,at,author,message FROM versions ORDER BY revision DESC',
      )
      .all()
      .map((row) => ({ ...row, at: new Date(row.at).toISOString() }));
    const feed = await this.discovered(warnings);
    let workloads = this.options.demoWorkloads ?? [];
    if (this.options.development) {
      const development = await readDevelopment(this.options.development);
      workloads = development.workloads;
      if (development.warning) warnings.push(development.warning);
    }
    let observations = this.observations();
    const wyze = this.options.demoWyze?.() ?? (await this.readWyze(warnings));
    if (wyze) {
      try {
        observations = withWyze(observations, wyze);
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
