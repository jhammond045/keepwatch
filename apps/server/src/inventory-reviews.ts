/**
 * Inventory proposals from MCP: the owner's review routes, and the read-only views MCP serves. An assistant can only
 * queue a whole document; nothing reaches the inventory until the owner approves it here.
 */
import type { ApiRoutes, FleetInventory } from '@keepwatch/shared';
import { Hono } from 'hono';
import { InventoryConflict } from './store/inventory';
import type { Keepwatch } from './store/snapshot';

/** Mounted behind the owner session and request origin checks, never on MCP. `editable` as for inventory saves. */
export function inventoryReviews(
  watch: Pick<Keepwatch, 'assistantStore' | 'inventory'> & { inventoryChanged?: () => void },
  editable: boolean,
) {
  const api = new Hono();
  const assistant = watch.assistantStore;
  api.use('*', async (c, next) => {
    if (!editable) return c.json({ error: 'Set an owner password to review proposals' }, 403);
    await next();
  });
  api.get('/', (c) =>
    c.json({ proposals: assistant.inventoryProposals() } satisfies ApiRoutes['GET /api/inventory/proposals']),
  );
  api.post('/:id/dismiss', (c) => {
    if (!assistant.dismissInventory(c.req.param('id'))) return c.json({ error: 'Proposal not found' }, 404);
    return c.json({ ok: true });
  });
  api.post('/:id/approve', async (c) => {
    const proposal = assistant.inventoryProposals().find((p) => p.id === c.req.param('id'));
    if (!proposal) return c.json({ error: 'Proposal not found' }, 404);
    try {
      // A seed nobody has read yet becomes revision 1 first, so a revision-0 proposal can't replace it unseen.
      await watch.inventory.seed();
      watch.inventory.save(proposal.revision, proposal.inventory, proposal.message, `Approved · ${proposal.client}`);
    } catch (e) {
      if (e instanceof InventoryConflict) return c.json({ error: 'Inventory changed. Request a new proposal.' }, 409);
      return c.json({ error: 'Could not apply proposal' }, 400);
    }
    assistant.dismissInventory(proposal.id);
    watch.inventoryChanged?.();
    return c.json({ ok: true });
  });
  return api;
}

/** Only the document fields of an inventory state. */
export function inventoryDocument({
  devices,
  applications,
  links,
  locations,
  ignored,
  serviceNames,
  unversionedIgnore,
}: FleetInventory): FleetInventory {
  return { devices, applications, links, locations, ignored, serviceNames, unversionedIgnore };
}

/** Each planned device, application and link, before and after. */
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
