import { expect, test } from 'bun:test';
import {
  addPeers,
  dockerArgv,
  dockerPorts,
  journalArgv,
  parseDocker,
  parseIptables,
  parseJournal,
  parseListening,
  parseNft,
  parseSmart,
  parseSmartScan,
  scrub,
} from '../src/sources';
import {
  dockerOut,
  establishedOut,
  iptablesOut,
  journalOut,
  listeningOut,
  nftOut,
  smartNvmeOut,
  smartScanOut,
  smartSdaOut,
} from './fakes';

test('docker: names, images, states and published ports; never asks for command, full labels or env', () => {
  const template = dockerArgv.at(-1) ?? '';
  for (const field of ['.Command', '.Labels', '.Mounts', '.Env']) expect(template).not.toContain(field);
  const containers = parseDocker(dockerOut);
  expect(containers.map((c) => [c.id, c.name, c.state])).toEqual([
    ['0123456789ab', 'tasks-web', 'running'],
    ['fedcba987654', 'tasks-db', 'running'],
    ['aaaabbbbcccc', 'metrics', 'exited'],
    ['1111222233334444aaaa'.slice(0, 12), 'relay', 'restarting'],
  ]);
  expect(containers[0]?.ports).toEqual([
    { port: 8080, protocol: 'tcp', ip: '0.0.0.0' },
    { port: 8080, protocol: 'tcp', ip: '::' },
  ]);
  expect(containers[1]?.ports).toEqual([]);
  expect(containers[2]?.ports).toEqual([{ port: 9100, protocol: 'tcp', ip: '127.0.0.1' }]);
  expect(containers[3]?.ports.map((p) => p.port)).toEqual([6000, 6001, 6002]);
  expect(dockerPorts('0.0.0.0:1-65535->1-65535/tcp')).toHaveLength(100);
});

test('ss: one entry per port and process, loopback-only flagged, peers from established connections', () => {
  const listening = addPeers(parseListening(listeningOut), establishedOut);
  expect(listening).toEqual([
    { protocol: 'tcp', port: 22, process: 'sshd', loopback: false, peers: ['192.0.2.10'] },
    { protocol: 'udp', port: 53, process: 'resolved', loopback: true },
    { protocol: 'udp', port: 5353, process: undefined, loopback: false },
    { protocol: 'tcp', port: 6379, process: 'cachesvc', loopback: true },
    { protocol: 'tcp', port: 8080, process: 'docker-proxy', loopback: false },
    { protocol: 'tcp', port: 9443, process: 'panel', loopback: false, peers: ['192.0.2.11'] },
  ]);
});

test('nft: base-chain rules summarised, sets and prefixes kept, drop policy last, jump targets not followed', () => {
  const fw = parseNft(nftOut);
  expect(fw?.backend).toBe('nft');
  expect(fw?.rules).toEqual([
    {
      chain: 'filter/input',
      direction: 'in',
      action: 'allow',
      from: 'any',
      to: 'any',
      port: 'any',
      note: 'ct established,related',
    },
    {
      chain: 'filter/input',
      direction: 'in',
      action: 'allow',
      from: '192.0.2.0/24',
      to: 'any',
      port: '22/tcp',
      note: undefined,
    },
    {
      chain: 'filter/input',
      direction: 'in',
      action: 'allow',
      from: 'any',
      to: 'any',
      port: '80,443,6000-6002/tcp',
      note: undefined,
    },
    {
      chain: 'filter/input',
      direction: 'in',
      action: 'deny',
      from: 'any',
      to: 'any',
      port: 'any',
      note: 'default policy',
    },
  ]);
  expect(parseNft('not json')).toBeUndefined();
  expect(parseNft('{"nftables":[]}')?.rules).toEqual([]);
});

test('iptables-save: built-in chains only, negation, port ranges and policies', () => {
  const fw = parseIptables(iptablesOut);
  expect(fw?.rules).toEqual([
    { chain: 'INPUT', direction: 'in', action: 'allow', from: 'any', to: 'any', port: 'any', note: 'in lo' },
    { chain: 'INPUT', direction: 'in', action: 'allow', from: '192.0.2.0/24', to: 'any', port: '22/tcp' },
    { chain: 'INPUT', direction: 'in', action: 'deny', from: '!198.51.100.0/24', to: 'any', port: '6000-6002/udp' },
    {
      chain: 'INPUT',
      direction: 'in',
      action: 'allow',
      from: 'any',
      to: 'any',
      port: 'any',
      note: 'ct related,established',
    },
    { chain: 'INPUT', direction: 'in', action: 'deny', from: 'any', to: 'any', port: 'any', note: 'default policy' },
  ]);
  expect(parseIptables('no tables here')).toBeUndefined();
});

test('journal: warnings and errors since a time, only safe fields, secrets masked, stable ids', () => {
  const argv = journalArgv(new Date('2026-10-15T10:00:00Z'));
  expect(argv).toContain('--since=@1792058400');
  expect(argv).toContain('--output-fields=MESSAGE,PRIORITY,_SYSTEMD_UNIT,SYSLOG_IDENTIFIER');
  const lines = parseJournal(journalOut);
  expect(lines.map((l) => [l.time, l.priority, l.unit, l.message])).toEqual([
    ['2026-10-15T10:58:00.000Z', 4, 'tasks.service', 'disk usage above 80%'],
    ['2026-10-15T10:59:00.000Z', 3, 'panel.service', 'login failed: password=••• for user demo'],
    ['2026-10-15T10:59:30.000Z', 2, 'kernel', 'ext4 err'],
  ]);
  expect(lines[0]?.id).toMatch(/^[a-f0-9]{32}$/);
  expect(parseJournal(journalOut)[0]?.id).toBe(lines[0]?.id);
  expect(
    parseJournal(
      JSON.stringify({ __CURSOR: 'c', __REALTIME_TIMESTAMP: '1', PRIORITY: '3', MESSAGE: 'x'.repeat(900) }),
    )[0]?.message,
  ).toHaveLength(500);
});

test('smart: scan drops unsafe device names; ATA sectors and NVMe media errors; serials never kept', () => {
  expect(parseSmartScan(smartScanOut)).toEqual([
    { name: '/dev/sda', type: 'sat' },
    { name: '/dev/nvme0', type: 'nvme' },
  ]);
  const sda = parseSmart('/dev/sda', smartSdaOut);
  expect(sda).toEqual({
    device: '/dev/sda',
    model: 'Example HDD 8TB',
    sizeBytes: 8_001_563_222_016,
    passed: true,
    reallocated: 8,
    pending: 2,
    mediaErrors: undefined,
    tempC: 38,
    powerOnHours: 21_000,
  });
  expect(JSON.stringify(sda)).not.toContain('SERIAL');
  expect(parseSmart('/dev/nvme0', smartNvmeOut)).toMatchObject({ mediaErrors: 0, tempC: 44, passed: true });
  expect(parseSmart('/dev/sdc', '{"smartctl":{"exit_status":2}}')).toBeUndefined();
});

test('no secrets in free text: Authorization values in full, URL credentials, server rules; no firewall comments', () => {
  expect(scrub('upstream sent Authorization: Basic dXNlcjpzZWNyZXQ=\nnext line ok')).toBe(
    'upstream sent Authorization: ••• next line ok',
  );
  expect(scrub('{"authorization": "Digest username=demo, response=abc123", "status": 401}')).not.toContain('abc123');
  expect(scrub('pull from https://demo:s3cret@registry.example.test/v2 failed')).toBe(
    'pull from https://•••@registry.example.test/v2 failed',
  );
  expect(scrub('api_key: q1w2e3 then Bearer abc.def and {"token": "t0k"}')).toBe(
    'api_key: ••• then Bearer ••• and {"token": •••}',
  );
  const nft = JSON.stringify({
    nftables: [
      { chain: { family: 'inet', table: 'filter', name: 'input', hook: 'input', policy: 'accept' } },
      {
        rule: {
          family: 'inet',
          table: 'filter',
          chain: 'input',
          comment: 'vpn key hunter2',
          expr: [{ accept: null }],
        },
      },
    ],
  });
  expect(JSON.stringify(parseNft(nft))).not.toContain('hunter2');
  const ipt = '*filter\n-A INPUT -m comment --comment "vpn key hunter2" -j ACCEPT\nCOMMIT\n';
  expect(JSON.stringify(parseIptables(ipt))).not.toContain('hunter2');
  const docker = parseDocker(
    JSON.stringify({
      id: 'a'.repeat(64),
      name: 'web',
      image: 'nginx',
      state: 'running',
      ports: '',
      Labels: 'secret=hunter2',
      Command: 'run --password hunter2',
      Env: ['PASSWORD=hunter2'],
    }),
  );
  expect(docker).toEqual([{ id: 'aaaaaaaaaaaa', name: 'web', image: 'nginx', state: 'running', ports: [] }]);
});

test('docker accepts only the two Compose identity labels and drops malformed names', () => {
  const template = dockerArgv.at(-1) ?? '';
  expect([...template.matchAll(/\.Label "([^"]+)"/g)].map((m) => m[1])).toEqual([
    'com.docker.compose.project',
    'com.docker.compose.service',
  ]);
  const row = { id: 'abc', name: 'sample-web-1', composeProject: 'sample', composeService: 'web' };
  expect(parseDocker(JSON.stringify(row))[0]).toMatchObject(row);
  expect(parseDocker(JSON.stringify({ ...row, composeProject: '', composeService: 'bad value' }))[0]).toMatchObject({
    composeProject: undefined,
    composeService: undefined,
  });
});
