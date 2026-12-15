/** Installed app (Add to Home Screen) support. The worker only runs in production builds of the self-hosted app. */

const THEME = { light: '#f3f5ef', dark: '#101e1b' };

export function registerServiceWorker() {
  if (!import.meta.env.PROD || import.meta.env.VITE_DEMO === '1' || !('serviceWorker' in navigator)) return;
  const base = import.meta.env.BASE_URL;
  window.addEventListener('load', () => {
    navigator.serviceWorker.register(`${base}sw.js`, { scope: base }).catch(() => {
      /* Without a worker the app still works; it just starts from the network. */
    });
  });
}

/** In the installed app, the system bar takes the page colour so light and dark both look native. */
export function syncThemeColor(dark: boolean) {
  if (!window.matchMedia?.('(display-mode: standalone)').matches) return;
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', dark ? THEME.dark : THEME.light);
}
