import type { FleetInventory } from '@keepwatch/shared';
import { Hono } from 'hono';
import { InventoryConflict } from './store/inventory';
import type { Keepwatch } from './store/snapshot';

export type InventoryProposal = {
  id: string;
  client: string;
  at: number;
  message: string;
  revision: number;
  inventory: FleetInventory;
};

/** Mounted behind the owner session and request origin checks, never on MCP. */
export function inventoryReviews(watch: Pick<Keepwatch, 'assistantStore' | 'inventory'>, configured: boolean) {
  const api = new Hono();
  const assistant = watch.assistantStore;
  api.use('*', async (c, next) => {
    if (!configured) return c.json({ error: 'Owner login required' }, 403);
    await next();
  });
  api.get('/', (c) => c.json({ proposals: assistant.inventoryProposals() }));
  api.post('/:id/dismiss', (c) => {
    if (!assistant.dismissInventory(c.req.param('id'))) return c.json({ error: 'Proposal not found' }, 404);
    return c.json({ ok: true });
  });
  api.post('/:id/approve', (c) => {
    const proposal = assistant.inventoryProposals().find((p) => p.id === c.req.param('id'));
    if (!proposal) return c.json({ error: 'Proposal not found' }, 404);
    try {
      watch.inventory.save(proposal.revision, proposal.inventory, proposal.message, `Approved · ${proposal.client}`);
    } catch (e) {
      if (e instanceof InventoryConflict) return c.json({ error: 'Inventory changed. Request a new proposal.' }, 409);
      return c.json({ error: 'Could not apply proposal' }, 400);
    }
    assistant.dismissInventory(proposal.id);
    return c.json({ ok: true });
  });
  return api;
}

export function inventoryDocument({
  devices,
  applications,
  links,
  locations,
  ignored,
  serviceNames,
}: FleetInventory): FleetInventory {
  return { devices, applications, links, locations, ignored, serviceNames };
}

export function planDiff({ devices, applications, links }: FleetInventory) {
  return {
    devices: devices
      .filter((d) => d.planned || d.plan)
      .map(({ planned, plan, ...base }) => ({
        id: base.id,
        before: planned ? null : base,
        after: { ...base, ...plan },
      })),
    applications: applications
      .filter((a) => a.planned || a.moveTo)
      .map(({ planned, moveTo, ...base }) => ({
        id: base.id,
        before: planned ? null : base,
        after: { ...base, host: moveTo ?? base.host },
      })),
    links: links?.filter((l) => l.planned) ?? [],
  };
}
