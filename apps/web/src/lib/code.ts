/** Helpers for code locations and app links (host Code tab, app detail). */

/** The `roots` line an owner pastes into the agent config: the current roots plus the suggested ones. */
export const rootsLine = (roots: string[], extra: string[]) =>
  `inventory: { locations: { roots: [${[...new Set([...roots, ...extra])].join(', ')}] } }`;
