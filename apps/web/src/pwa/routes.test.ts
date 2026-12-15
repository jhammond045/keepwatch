import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { buildShell, cacheNames, PUBLIC_SHELL, route, shellUrls } from './routes';

const scope = 'https://lab.example.test/';
const shell = buildShell(
  [
    'index.html',
    'sw.js',
    'assets/index-AbC123.js',
    'assets/index-XyZ789.css',
    'assets/font-1a2b.woff2',
    'assets/x.map',
  ],
  'v1',
  '<p>offline</p>',
);
const known = new Set(shellUrls(shell, scope));
const get = (path: string, mode = 'cors', method = 'GET') =>
  route({ method, mode, url: `${scope}${path}` }, scope, known);

describe('service worker routes', () => {
  test('the shell is the hashed JS, CSS and fonts plus public shell files, never index.html or the worker', () => {
    expect(shell.files).toEqual([
      ...PUBLIC_SHELL,
      'assets/font-1a2b.woff2',
      'assets/index-AbC123.js',
      'assets/index-XyZ789.css',
    ]);
    expect(shell.files).not.toContain('offline.html');
    for (const file of PUBLIC_SHELL) expect(existsSync(new URL(`../../public/${file}`, import.meta.url))).toBe(true);
  });

  test("shell files and any build's hashed assets come from the cache; other static files are not touched", () => {
    expect(get('assets/index-AbC123.js')).toBe('shell');
    expect(get('manifest.webmanifest')).toBe('shell');
    // An older build's lazy page, which a tab that has not reloaded yet may still ask for.
    expect(get('assets/hosts-Old456.js')).toBe('shell');
    expect(get('assets/index-AbC123.js?v=2')).toBe('pass');
    expect(get('assets/x.map')).toBe('pass');
    expect(get('assets/sub/x.js')).toBe('pass');
    expect(get('offline.html')).toBe('pass');
    expect(get('social-preview.png')).toBe('pass');
    expect(get('sw.js')).toBe('pass');
  });

  test("cache names are per scope, and one scope's names never start with another's", () => {
    const lab = cacheNames('https://example.test/lab/');
    const nested = cacheNames('https://example.test/lab/other/');
    expect(lab.shellPrefix).toBe('keepwatch-shell:/lab/:');
    expect(`${nested.shellPrefix}v1`.startsWith(lab.shellPrefix)).toBe(false);
    expect(lab.state).not.toBe(nested.state);
  });

  test('never handles the API or MCP, whatever the method or mode', () => {
    for (const path of ['api/hosts', 'api/auth/login', 'api/events', 'api', 'mcp', 'mcp/session']) {
      for (const mode of ['cors', 'navigate', 'same-origin']) {
        for (const method of ['GET', 'POST']) expect(get(path, mode, method)).toBe('pass');
      }
    }
  });

  test('pages go to the network; writes and other origins pass through', () => {
    expect(get('', 'navigate')).toBe('page');
    expect(get('hosts/node', 'navigate')).toBe('page');
    expect(get('apis', 'navigate')).toBe('page');
    expect(get('assets/index-AbC123.js', 'cors', 'POST')).toBe('pass');
    expect(
      route({ method: 'GET', mode: 'cors', url: 'https://cdn.example.test/assets/index-AbC123.js' }, scope, known),
    ).toBe('pass');
  });

  test('respects a base path (the Pages demo lives under /keepwatch/)', () => {
    const base = 'https://example.test/keepwatch/';
    const urls = new Set(shellUrls(shell, base));
    expect(urls.has('https://example.test/keepwatch/assets/index-AbC123.js')).toBe(true);
    expect(route({ method: 'GET', mode: 'navigate', url: `${base}api/hosts` }, base, urls)).toBe('pass');
    expect(route({ method: 'GET', mode: 'navigate', url: 'https://example.test/other' }, base, urls)).toBe('pass');
  });

  test('the manifest makes the app installable', () => {
    const manifest = JSON.parse(readFileSync(new URL('../../public/manifest.webmanifest', import.meta.url), 'utf8'));
    expect(manifest).toMatchObject({
      name: 'Keepwatch',
      short_name: 'Keepwatch',
      display: 'standalone',
      start_url: './',
    });
    const icons = manifest.icons as { src: string; sizes: string; purpose: string }[];
    expect(icons.map(({ sizes, purpose }) => `${sizes} ${purpose}`)).toEqual([
      '192x192 any',
      '512x512 any',
      '512x512 maskable',
    ]);
    for (const { src } of icons) expect(existsSync(new URL(`../../public/${src}`, import.meta.url))).toBe(true);
  });
});
