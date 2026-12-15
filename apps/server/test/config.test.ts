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
