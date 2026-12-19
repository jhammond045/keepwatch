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
