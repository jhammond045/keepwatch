import { expect, test } from 'bun:test';
import { parseConfig } from '../src/config';
import { Keepwatch } from '../src/store/snapshot';
import { MINUTE } from '../src/time';
import recorded from './fixtures/proxmox.json';

test('reconciles Beszel metrics and containers with Proxmox guests after either collector publishes', async () => {
  const fixtures: Record<string, unknown> = recorded;
  const { promise: allowProxmox, resolve: startProxmox } = Promise.withResolvers<void>();
  const systems = [
    { id: 'ip', name: 'meteor-test', host: '10.240.71.15', status: 'up' },
    { id: 'name', name: 'METEOR-TEST', host: '192.0.2.72', status: 'up' },
    { id: 'unmatched', name: 'Synthetic host', host: '192.0.2.73', status: 'up' },
  ];
  const api = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname.startsWith('/api2/json')) {
        await allowProxmox;
        expect(request.method).toBe('GET');
        const path = url.pathname.slice('/api2/json'.length) + url.search;
        return Response.json({ data: fixtures[path] });
      }
      const collection = url.pathname.split('/')[3];
      switch (collection) {
        case 'users':
          return Response.json({ token: crypto.randomUUID() });
        case 'systems':
          return Response.json({ totalPages: 1, items: systems });
        case 'containers':
          return Response.json({ totalPages: 1, items: [{ system: 'ip', name: 'synthetic-web', status: 'running' }] });
        case 'system_stats':
          return Response.json({ totalPages: 1, items: [{ stats: { cpu: 23, d: 100, du: 35 } }] });
        default:
          return new Response(null, { status: 503 });
      }
    },
  });
  process.env.KEEPWATCH_MERGE_PVE = `demo@pve!read=${crypto.randomUUID()}`;
  process.env.KEEPWATCH_MERGE_BESZEL = JSON.stringify({
    email: 'observer@example.test',
    password: crypto.randomUUID(),
  });
  const origin = api.url.origin;
  const config = parseConfig(`
    mode: live
    collectors:
      proxmox: { enabled: true, interval: 5s, url: ${origin}, token_file: 'env:KEEPWATCH_MERGE_PVE', logs: false, firewall: false }
      beszel: { enabled: true, interval: 5s, url: ${origin}, credentials_file: 'env:KEEPWATCH_MERGE_BESZEL' }
      checks: { interval: 5s }
    apps:
      - name: Game panel
        hostId: beszel:ip
        urls: [{ kind: lan, url: ${origin}/panel }]
  `);
  const watch = new Keepwatch(config, { memory: true });
  const { promise: collected, resolve } = Promise.withResolvers<void>();
  let beszelBeforeProxmox = false;
  const unsubscribe = watch.subscribe((event) => {
    if (event.type !== 'collector') return;
    if (event.status.id === 'beszel' && event.status.status === 'ok') {
      beszelBeforeProxmox = watch.read().hosts.some(({ id }) => id === 'beszel:ip');
      startProxmox();
    }
    if (watch.read().collectors.every(({ lastRunAt, status }) => status === 'disabled' || lastRunAt)) resolve();
  });
  try {
    watch.start();
    const timeout = AbortSignal.timeout(2500);
    await Promise.race([
      collected,
      new Promise<never>((_, reject) =>
        timeout.addEventListener('abort', () => reject(timeout.reason), { once: true }),
      ),
    ]);
    expect(beszelBeforeProxmox).toBe(true);
    expect(watch.read().collectors.every(({ status }) => status === 'ok' || status === 'disabled')).toBe(true);
    expect(watch.read().hosts.map(({ id }) => id)).toEqual([
      'pve:node:orbit-test',
      'pve:qemu:701',
      'pve:lxc:702',
      'beszel:unmatched',
    ]);
    expect(watch.host('pve:qemu:701')).toMatchObject({
      name: 'comet-test',
      vmid: 701,
      parentId: 'pve:node:orbit-test',
      status: 'ok',
      ip: '10.240.71.15',
      cpuPct: 23,
      disk: { used: 35 * 1024 ** 3, total: 100 * 1024 ** 3 },
      services: [{ hostId: 'pve:qemu:701', name: 'synthetic-web' }],
    });
    expect(watch.host('pve:lxc:702')).toMatchObject({ status: 'down', cpuPct: 23 });
    expect(watch.metrics('pve:qemu:701', 'cpu', MINUTE, 2).values).toContain(23);
    // Only fresh minutes exist, so a week is read from them in half-hour points rather than from empty hours.
    const week = watch.metricsRange('pve:qemu:701', 'cpu', '7d');
    expect(week).toMatchObject({ range: '7d', stepSeconds: 1800 });
    expect(week.values).toHaveLength(336);
    expect(week.max).toContain(23);
    expect(watch.read().services[0]?.hostId).toBe('pve:qemu:701');
    expect(watch.read().monitors.monitors[0]).toMatchObject({ name: 'Game panel', hostId: 'pve:qemu:701' });
    expect(watch.read().findings).toContainEqual(
      expect.objectContaining({ title: 'Game panel down', hostId: 'pve:qemu:701' }),
    );
  } finally {
    unsubscribe();
    startProxmox();
    await watch.close();
    await api.stop(true);
    delete process.env.KEEPWATCH_MERGE_PVE;
    delete process.env.KEEPWATCH_MERGE_BESZEL;
  }
});
