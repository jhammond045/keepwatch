import type { Target } from './Inspector';

export type Wire = { from: string; to: string; label: string; target: Target; planned?: boolean };

// Only bundle terminal uplinks. Every cross-link and transit device keeps its own path.
export function branches(wires: Wire[]) {
  const degree = new Map<string, number>();
  for (const w of wires) for (const id of [w.from, w.to]) degree.set(id, (degree.get(id) ?? 0) + 1);
  const candidates = new Map<string, Wire[]>();
  for (const w of wires) {
    if (w.target.type !== 'device' || degree.get(w.to) !== 1) continue;
    const key = JSON.stringify([w.from, w.label, !!w.planned]);
    const members = candidates.get(key) ?? [];
    members.push(w);
    candidates.set(key, members);
  }
  const groups = new Map<string, Wire[]>();
  const grouped = new Set<Wire>();
  for (const [key, members] of candidates) {
    if (members.length < (members[0]?.label === 'Wi-Fi' ? 3 : 6)) continue;
    const id = `bundle:${key}`;
    groups.set(id, members);
    for (const m of members) grouped.add(m);
  }
  const routes = wires.filter((w) => !grouped.has(w));
  for (const [id, members] of groups) {
    const first = members[0];
    if (first) routes.push({ ...first, to: id });
  }
  return { groups, routes };
}
