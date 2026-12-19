/**
 * Fleet map inventory, kept in its own `inventory.db` in the data dir (mode 0600): numbered revisions of the
 * editable document, the last 100 kept. Separate from `keepwatch.db` so it can be backed up, reset or dropped
 * without touching history, and so a save never waits on collector writes.
 */
import { Database } from 'bun:sqlite';
import { closeSync, fchmodSync, mkdirSync, openSync } from 'node:fs';
import { join } from 'node:path';
import type { FleetInventory, InventoryState } from '@keepwatch/shared';
import { readSeed, validateInventory } from '../fleet';

/** A save that started from an older revision than the latest. */
export class InventoryConflict extends Error {}

export const maxInventoryBytes = 224 * 1024;
const keepRevisions = 100;

export interface InventoryOptions {
  /** YAML or JSON file read until the first save. */
  seed?: string;
  /** In demo mode: the fixture document, used the same way. */
  demo?: FleetInventory;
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
      );`);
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
    return { ...document, revision: current?.revision ?? 0, history, warnings, editable };
  }
}
