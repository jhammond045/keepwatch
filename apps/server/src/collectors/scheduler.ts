import type { CollectorStatus } from '@keepwatch/shared';
import { type Collection, type Collector, type CollectorContext, CollectorError } from './types';

export class Scheduler {
  private readonly controller = new AbortController();
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private readonly running = new Map<string, Promise<void>>();
  private started = false;

  constructor(
    private readonly collectors: Collector[],
    private readonly readers: Pick<CollectorContext, 'hosts' | 'apps' | 'network' | 'disk'>,
    private readonly onRun: (status: CollectorStatus, result?: Collection) => void,
  ) {}

  start() {
    if (this.started || this.controller.signal.aborted) return;
    this.started = true;
    for (const collector of this.collectors) {
      const jitter = Math.floor(Math.random() * Math.min(5000, collector.intervalSeconds * 100));
      this.schedule(collector, Math.max(jitter, (collector.nextRunAt?.() ?? 0) - Date.now()));
    }
  }

  async stop() {
    this.controller.abort();
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    await Promise.allSettled(this.running.values());
  }

  /** Run a collector now (e.g. "Run probe"). Returns false when it isn't registered or the scheduler is stopped. */
  runNow(id: string) {
    const collector = this.collectors.find((c) => c.id === id);
    if (!collector || !this.started || this.controller.signal.aborted) return false;
    if (this.running.has(id)) return true;
    const run = this.run(collector);
    this.running.set(id, run);
    void run.finally(() => this.running.delete(id));
    return true;
  }

  isRunning(id: string) {
    return this.running.has(id);
  }

  private schedule(collector: Collector, delay: number) {
    if (this.controller.signal.aborted) return;
    const timer = setTimeout(async () => {
      this.timers.delete(timer);
      // A manual scan may have moved the next due time since this timer was created.
      const remaining = (collector.nextRunAt?.() ?? 0) - Date.now();
      if (remaining > 0 || this.running.has(collector.id)) {
        this.schedule(
          collector,
          remaining > 0 ? remaining : collector.nextRunAt ? 60_000 : collector.intervalSeconds * 1000,
        );
        return;
      }
      const run = this.run(collector);
      this.running.set(collector.id, run);
      try {
        await run;
      } finally {
        this.running.delete(collector.id);
        const next = collector.nextRunAt?.();
        this.schedule(
          collector,
          next === undefined ? collector.intervalSeconds * 1000 : Math.max(60_000, next - Date.now()),
        );
      }
    }, delay);
    this.timers.add(timer);
  }

  private async run(collector: Collector) {
    const started = performance.now();
    const now = new Date();
    const status: CollectorStatus = {
      id: collector.id,
      name: collector.name,
      kind: collector.kind,
      intervalSeconds: collector.intervalSeconds,
      lastRunAt: now.toISOString(),
      status: 'ok',
    };
    let result: Collection | undefined;
    try {
      result = await collector.run({ ...this.readers, now, signal: this.controller.signal });
      status.items = result.items;
      if (result.warning) {
        status.status = 'warn';
        status.error = result.warning;
      }
    } catch (error) {
      status.status = 'error';
      status.error = error instanceof CollectorError ? error.message : 'Collection failed';
    }
    if (this.controller.signal.aborted) return;
    status.lastDurationMs = Math.round(performance.now() - started);
    try {
      this.onRun(status, result);
    } catch {
      // A failed SQLite operation must not stop future collection.
      if (!result) return;
      try {
        this.onRun({ ...status, status: 'error', error: 'Could not save collection' });
      } catch {
        console.error('Keepwatch could not save collector status');
      }
    }
  }
}
