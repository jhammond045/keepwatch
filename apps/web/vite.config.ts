import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';
import { buildShell, OFFLINE_PAGE, PUBLIC_SHELL } from './src/pwa/routes';

/**
 * The offline page, built into the worker. Its mark is inlined, since the page shows at whatever URL failed to load,
 * where a relative image path would not resolve.
 */
function offlinePage() {
  const html = readFileSync(new URL(`./public/${OFFLINE_PAGE}`, import.meta.url), 'utf8');
  const mark = readFileSync(new URL('./public/mark.svg', import.meta.url)).toString('base64');
  return html.replaceAll('src="mark.svg"', `src="data:image/svg+xml;base64,${mark}"`);
}

/** Builds the service worker to `sw.js` with this build's app shell (hashed assets and public shell files). */
function pwa(): Plugin {
  const placeholder = /(["'])__KW_SHELL__\1/;
  return {
    name: 'keepwatch-pwa',
    apply: 'build',
    buildStart() {
      this.emitFile({
        type: 'chunk',
        id: fileURLToPath(new URL('./src/pwa/sw.ts', import.meta.url)),
        fileName: 'sw.js',
      });
    },
    generateBundle(_options, bundle) {
      const worker = bundle['sw.js'];
      if (worker?.type !== 'chunk' || !placeholder.test(worker.code)) return this.error('sw.js was not built');
      // A classic worker script can't import, so the worker must stand alone.
      if (worker.imports.length || worker.dynamicImports.length) return this.error('sw.js must not import chunks');
      const files = Object.keys(bundle).filter((file) => file !== 'sw.js');
      // The fleet map's layout engine is over a megabyte and only the Wiring view loads it: cache it on first use.
      const lazy = files.filter((file) => {
        const chunk = bundle[file];
        return chunk?.type === 'chunk' && Object.keys(chunk.modules).some((id) => id.includes('/node_modules/elkjs/'));
      });
      // Hashed names cover the build; public shell files are hashed by content.
      const offline = offlinePage();
      const hash = createHash('sha256').update(files.sort().join('\n')).update(offline);
      for (const file of PUBLIC_SHELL) hash.update(readFileSync(new URL(`./public/${file}`, import.meta.url)));
      const version = hash.digest('hex').slice(0, 12);
      const shell = JSON.stringify(buildShell(files, version, offline, lazy));
      worker.code = worker.code.replace(placeholder, () => JSON.stringify(shell));
    },
  };
}

export default defineConfig({
  // The static demo on GitHub Pages lives under /keepwatch/; everything else serves from the root.
  base: process.env.VITE_BASE ?? '/',
  plugins: [
    react(),
    tailwindcss(),
    pwa(),
    process.env.VITE_DEMO === '1' && {
      name: 'keepwatch-demo-preview',
      apply: 'build',
      buildStart() {
        this.emitFile({
          type: 'asset',
          fileName: 'social-preview.png',
          source: readFileSync(new URL('../../brand/social-preview.png', import.meta.url)),
        });
      },
      transformIndexHtml(html) {
        const title = 'Keepwatch demo · Home lab monitoring and security';
        const description =
          'Explore a sample home lab. Follow a daily security scan from a vulnerable package to its fix, check backups and simulate an outage.';
        return html.replace(
          /<title>.*?<\/title>\s*<meta name="description"[^>]*>/,
          `<title>${title}</title>
    <meta name="description" content="${description}" />
    <meta property="og:title" content="${title}" />
    <meta property="og:description" content="${description}" />
    <meta property="og:type" content="website" />
    <meta property="og:image" content="https://declan-watts.github.io/keepwatch/social-preview.png" />
    <meta property="og:image:alt" content="Keepwatch. Home lab monitoring with daily security scans. Hoot wears a shield over the green hills." />
    <meta name="twitter:card" content="summary_large_image" />`,
        );
      },
    },
  ],
  build: {
    rollupOptions: {
      output: {
        manualChunks: { react: ['react', 'react-dom/client', 'react-router-dom'] },
      },
    },
  },
  server: {
    host: '0.0.0.0',
    port: 8763,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:8762',
        changeOrigin: true,
      },
      '/mcp': {
        target: 'http://127.0.0.1:8762',
        changeOrigin: true,
      },
    },
  },
});
