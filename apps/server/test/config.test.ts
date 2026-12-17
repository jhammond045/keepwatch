import { expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, parseConfig, readSecret } from '../src/config';

test('missing config enables an offline demo with defaults', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'keepwatch-test-'));
  try {
    const config = await loadConfig(join(dir, 'missing.yaml'));
    expect(config.mode).toBe('demo');
    expect(config.server).toEqual({
      host: '127.0.0.1',
      port: 8762,
      data_dir: './data',
      trusted_proxies: [],
      allowed_hosts: [],
    });
    expect(config.collectors.proxmox.enabled).toBe(false);
    expect(config.mcp.http_path).toBe('/mcp');
    expect(config.rules.disk).toEqual({ warn_free_pct: 10, crit_free_pct: 5 });
    expect(config.rules.checks).toEqual({ down_after: 1 });
  } finally {
    await rm(dir, { recursive: true });
  }
});

test('loads the example and converts durations, paths, and timezone', async () => {
  const config = parseConfig(await Bun.file(new URL('../../../keepwatch.example.yaml', import.meta.url)).text());
  expect(config.collectors.proxmox.interval).toBe(30);
  expect(config.collectors.nginx.interval).toBe(600);
  expect(config.lab.timezone).toBe('Pacific/Auckland');
  expect(parseConfig('server: {data_dir: ~/observatory}').server.data_dir).toBe(join(homedir(), 'observatory'));
  expect(() => parseConfig('collectors: {checks: {interval: 0s}}')).toThrow('collectors.checks.interval');
  expect(() => parseConfig('collectors: {proxmox: {enabled: true}}')).toThrow('collectors.proxmox');
  expect(parseConfig('rules: {disk: {warn_free_gb: 20, crit_free_gb: 5}}').rules.disk).toEqual({
    warn_free_pct: 10,
    crit_free_pct: 5,
    warn_free_gb: 20,
    crit_free_gb: 5,
  });
  expect(() => parseConfig('rules: {disk: {warn_free_pct: 5, crit_free_pct: 10}}')).toThrow('rules.disk.crit_free_pct');
  expect(() => parseConfig('rules: {disk: {warn_free_gb: 5, crit_free_gb: 20}}')).toThrow('rules.disk.crit_free_gb');
});

test('check failure threshold: a whole number of probes, overridable per extra check', () => {
  expect(parseConfig('rules: {checks: {down_after: 3}}').rules.checks.down_after).toBe(3);
  const [extra] = parseConfig(
    'collectors: {checks: {extra: [{name: VPN, kind: http, target: https://vpn.example.test, down_after: 5}]}}',
  ).collectors.checks.extra;
  expect(extra?.down_after).toBe(5);
  expect(() => parseConfig('rules: {checks: {down_after: 0}}')).toThrow('rules.checks.down_after');
  expect(() => parseConfig('rules: {checks: {down_after: 1.5}}')).toThrow('rules.checks.down_after');
});

test('resolves file and env references on every use', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'keepwatch-secret-test-'));
  const file = join(dir, 'placeholder.txt');
  const variable = 'KEEPWATCH_CONFIG_TEST_PLACEHOLDER';
  try {
    await writeFile(file, 'first-placeholder\n');
    expect(await readSecret(file)).toBe('first-placeholder');
    await writeFile(file, 'next-placeholder');
    expect(await readSecret(file)).toBe('next-placeholder');
    process.env[variable] = 'environment-placeholder';
    expect(await readSecret(`env:${variable}`)).toBe('environment-placeholder');
    delete process.env[variable];
    await expect(readSecret(`env:${variable}`)).rejects.toThrow('secret is empty or missing');
  } finally {
    delete process.env[variable];
    await rm(dir, { recursive: true });
  }
});

test('history retention defaults to the 0.1 windows and checks its bounds and order', () => {
  expect(parseConfig('').history).toEqual({
    raw: 48 * 3600,
    hourly: 90 * 86400,
    daily: 730 * 86400,
    checks: 90 * 86400,
    runs: 90 * 86400,
    logs: 14 * 86400,
    log_lines: 50_000,
  });
  const custom = parseConfig('history: {raw: 7d, hourly: 1y, daily: 5y, logs: 30d, log_lines: 200000}').history;
  expect(custom).toMatchObject({ raw: 7 * 86400, hourly: 365 * 86400, daily: 5 * 365 * 86400, logs: 30 * 86400 });
  expect(() => parseConfig('history: {raw: 1h}')).toThrow('history.raw');
  expect(() => parseConfig('history: {daily: 11y}')).toThrow('history.daily');
  expect(() => parseConfig('history: {hourly: 90}')).toThrow('history.hourly');
  expect(() => parseConfig('history: {raw: 30d, hourly: 7d}')).toThrow('history');
});
