/**
 * The demo lab's fleet map inventory: places, wiring, application groups and a small plan. Invented data only; the
 * device IDs are the demo lab's host IDs, plus equipment no collector sees.
 */
import type { FleetInventory } from '@keepwatch/shared';

const office = ['Home', 'Office'];
const rack = ['Home', 'Garage', 'Rack'];

export const fleet: FleetInventory = {
  locations: [['Home', 'Living room']],
  devices: [
    { id: 'modem', kind: 'device', location: rack, note: 'Cable modem from the provider' },
    { id: 'router', kind: 'router', location: rack, via: 'modem', medium: 'Ethernet' },
    {
      id: 'rack-switch',
      name: 'Rack switch',
      kind: 'switch',
      location: rack,
      via: 'router',
      medium: 'Ethernet',
      note: 'Eight unmanaged ports',
    },
    { id: 'pve', kind: 'host', location: rack, via: 'rack-switch', medium: 'Ethernet' },
    { id: 'nas', kind: 'storage', location: rack, via: 'rack-switch', medium: 'Ethernet' },
    // Guests on pve that run the demo applications.
    { id: 'media', kind: 'host', location: rack },
    { id: 'home', kind: 'host', location: rack },
    { id: 'devbox', kind: 'host', location: rack },
    {
      id: 'cams',
      kind: 'device',
      location: ['Home', 'Garage'],
      via: 'router',
      medium: 'Wi-Fi',
      plan: { via: 'rack-switch', medium: 'Ethernet', note: 'Run a cable to the garage' },
    },
    {
      id: 'office-switch',
      name: 'Office switch',
      kind: 'switch',
      location: office,
      via: 'router',
      medium: 'Ethernet',
    },
    {
      id: 'printer',
      name: 'Laser printer',
      kind: 'device',
      location: office,
      via: 'office-switch',
      medium: 'Ethernet',
    },
    {
      id: 'mini',
      name: 'Mini PC',
      kind: 'host',
      location: office,
      via: 'office-switch',
      medium: 'Ethernet',
      planned: true,
      note: 'Quiet box for the media apps',
    },
    { id: 'offsite', name: 'Cloud storage', kind: 'cloud', location: ['Cloud'] },
  ],
  links: [{ id: 'backup-link', from: 'nas', to: 'offsite', label: 'Nightly backup' }],
  applications: [
    {
      id: 'media-library',
      name: 'Media library',
      host: 'media',
      project: 'media',
      services: [],
      dependsOn: ['downloads'],
      moveTo: 'mini',
      note: 'Moves once the mini PC is in',
    },
    {
      id: 'downloads',
      name: 'Downloads',
      host: 'media',
      services: ['sabnzbd', 'prowlarr'],
      dependsOn: [],
    },
    {
      id: 'home-automation',
      name: 'Home automation',
      host: 'home',
      project: 'home',
      services: [],
      dependsOn: [],
      url: 'https://home.example.test',
    },
    { id: 'dev-stack', name: 'Dev stack', host: 'devbox', project: 'devstack', services: [], dependsOn: [] },
  ],
  serviceNames: { 'media-plex': 'Plex' },
};

/** A waiting assistant proposal for the demo: move the printer to the living room. */
export const fleetProposal = {
  client: 'Claude Desktop',
  message: 'Move the printer to the living room',
  // The demo inventory is stored as revision 1.
  revision: 1,
  inventory: {
    ...fleet,
    devices: fleet.devices.map((d) => (d.id === 'printer' ? { ...d, location: ['Home', 'Living room'] } : d)),
  },
} satisfies { client: string; message: string; revision: number; inventory: FleetInventory };
