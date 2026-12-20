/** Ways to open a folder from a link or a terminal, for the web app and MCP alike. */

/** Single-quotes a word for a POSIX shell. */
export const shellQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

/**
 * An SSH destination Keepwatch will put in a command: a host, alias or `user@host` (IPv6 in brackets, an optional
 * `:port` for URL forms), up to 255 characters. Never starting with `-`, so ssh can't read it as an option, and no
 * spaces, quotes or control characters.
 */
export function sshDestination(value: string | undefined): string | null {
  if (!value || value.length > 255 || value.startsWith('-')) return null;
  return /^[A-Za-z0-9._~%@:[\]-]+$/.test(value) ? value : null;
}

/**
 * `ssh -t -- 'host' 'cd '\''path'\'' && exec "$SHELL" -l'`: opens a login shell in `path` on `host`, safe to paste
 * for any path. `--` ends ssh's options, and the destination is checked as well. Null for a destination that isn't
 * safe or a path that isn't absolute.
 */
export function sshCommand(host: string | undefined, path: string): string | null {
  const dest = sshDestination(host);
  if (!dest || !path.startsWith('/') || /[\0\n\r]/.test(path)) return null;
  return `ssh -t -- ${shellQuote(dest)} ${shellQuote(`cd ${shellQuote(path)} && exec "$SHELL" -l`)}`;
}

/** Schemes an editor template may never use: they run script, inline content, or open local files from a link. */
const refusedSchemes = /^(javascript|data|vbscript|blob|file|about|filesystem):/i;

/**
 * Fills `{host}` and `{path}`, each URL-encoded except the path's slashes. The template is trusted configuration
 * (`fleet.editor_url`, or this browser's own setting), so any editor scheme works (`vscode:`, `cursor:`, `zed:`,
 * `jetbrains:`, `https:` …) except those in `refusedSchemes`. The placeholders may only sit in the URL's path, query
 * or fragment, never in its scheme or authority, so a host or path can't change where the link goes. Null for a
 * template that isn't safe.
 */
export function editorLink(template: string, host: string, path: string): string | null {
  const scheme = /^[a-z][a-z0-9+.-]*:/i.exec(template)?.[0];
  if (!scheme || refusedSchemes.test(template) || !template.includes('{path}')) return null;
  const rest = template.slice(scheme.length);
  const authority = rest.startsWith('//') ? (/^\/\/[^/?#]*/.exec(rest)?.[0] ?? '') : '';
  if (authority.includes('{')) return null;
  // Browsers repair missing or extra slashes in special URLs, potentially promoting the path to a host.
  if (/^(https?|wss?|ftp):$/i.test(scheme) && !/^[/][/][^/\\?#\s]/.test(rest)) return null;
  const encPath = path.split('/').map(encodeURIComponent).join('/');
  const tail = rest
    .slice(authority.length)
    .replaceAll('{host}', encodeURIComponent(host))
    .replaceAll('{path}', encPath);
  return scheme + authority + tail;
}
