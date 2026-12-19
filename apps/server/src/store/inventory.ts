import { Database } from 'bun:sqlite';
import { closeSync, fchmodSync, mkdirSync, openSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { FleetInventory, FleetObservation, InventoryState } from '@keepwatch/shared';
import type { Config } from '../config';
import { readFleet, validateInventory } from '../fleet';
import { discovery, withWyze } from './discovery';

export class InventoryConflict extends Error {}
export class InventoryStore {
  private db: Database;
  constructor(
    dir: string,
    memory = false,
    private config?: Config['fleet'],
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
 CREATE TABLE IF NOT EXISTS versions(revision INTEGER PRIMARY KEY, at INTEGER, author TEXT, message TEXT, body TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS observations(id TEXT PRIMARY KEY, seen INTEGER, body TEXT NOT NULL);`);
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
  version(revision: number): FleetInventory | undefined {
    const row = this.db.query<{ body: string }, [number]>('SELECT body FROM versions WHERE revision=?').get(revision);
    return row ? JSON.parse(row.body) : undefined;
  }
  save(base: number, value: unknown, message: string, author: string) {
    const body = JSON.stringify(validateInventory(value));
    if (Buffer.byteLength(body) > 224 * 1024) throw Error('Inventory too large');
    return this.db
      .transaction(() => {
        const previous = this.latest();
        if ((previous?.revision ?? 0) !== base) throw new InventoryConflict('Inventory changed. Reload before saving.');
        if (previous?.body === body) return base;
        const revision = base + 1;
        this.db.run('INSERT INTO versions VALUES (?,?,?,?,?)', [revision, Date.now(), author, message, body]);
        this.db.run('DELETE FROM versions WHERE revision<=?', [revision - 100]);
        return revision;
      })
      .immediate();
  }
  observe(items: FleetObservation[]) {
    const write = this.db.prepare(
      'INSERT INTO observations VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET seen=excluded.seen,body=excluded.body WHERE excluded.seen>observations.seen',
    );
    this.db.transaction(() => {
      for (const item of items) write.run(item.id, item.seen, JSON.stringify(item));
      this.db.run('DELETE FROM observations WHERE seen<?', [Date.now() - 90 * 86400000]);
    })();
  }
  async state(editable: boolean): Promise<InventoryState> {
    const fallback = await readFleet(this.latest() ? { development: this.config?.development } : this.config);
    let discoveredApps: InventoryState['discoveredApps'], discoveredServices: InventoryState['discoveredServices'];
    if (this.config?.discovery) {
      try {
        const data = await discovery(this.config.discovery);
        this.observe(data.observations);
        discoveredApps = data.apps;
        discoveredServices = data.services;
      } catch {
        fallback.warnings.push('Discovery feed invalid, missing or over ten minutes old.');
      }
    }
    const current = this.latest();
    const history = this.db
      .query<InventoryState['history'][number], []>(
        'SELECT revision,at,author,message FROM versions ORDER BY revision DESC',
      )
      .all();
    let observations: FleetObservation[] = this.db
      .query<{ body: string }, []>('SELECT body FROM observations ORDER BY id LIMIT 5000')
      .all()
      .map((r) => JSON.parse(r.body));
    const lastPoll = observations.reduce((time, o) => (o.source === 'Deco' ? Math.max(time, o.seen) : time), 0);
    for (const o of observations) if (o.expires && (o.expires < Date.now() || o.seen < lastPoll)) delete o.via;
    if (this.config?.wyze) {
      try {
        observations = withWyze(observations, JSON.parse(await readFile(this.config.wyze, 'utf8')));
      } catch {
        fallback.warnings.push('Wyze inventory missing, invalid or over 20 minutes old.');
      }
    }
    return {
      ...fallback,
      ...(current ? JSON.parse(current.body) : {}),
      revision: current?.revision ?? 0,
      history,
      observations,
      editable,
      discoveredApps,
      discoveredServices,
    };
  }
}
