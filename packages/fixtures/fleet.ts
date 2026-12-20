/**
 * The demo lab's fleet map inventory: places, wiring, application groups and a small plan. Invented data only; the
 * device IDs are the demo lab's host IDs, plus equipment no collector sees.
 */
import type {
  App,
  FleetInventory,
  FleetObservation,
  FleetWorkload,
  HostInventory,
  ServiceSummary,
} from '@keepwatch/shared';

const office = ['Home', 'Office'];
const rack = ['Home', 'Garage', 'Rack'];

export const fleet: FleetInventory = {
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
    { id: 'edge', kind: 'host', location: rack },
    {
      id: 'cams',
      kind: 'device',
      sources: ['lan:02:00:5e:10:00:61'],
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
      sources: ['mdns:office-printer'],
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
    {
      id: 'tv',
      name: 'Living room TV',
      kind: 'device',
      location: ['Home', 'Living room'],
      sources: ['lan:02:00:5e:10:00:52', 'mdns:living-room-tv'],
    },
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
    {
      id: 'dev-stack',
      name: 'Dev stack',
      host: 'devbox',
      project: 'devstack',
      services: [],
      dependsOn: [],
      development: true,
    },
    {
      id: 'site-builder',
      name: 'Site builder',
      aliases: ['sites', 'builder'],
      description: 'Builds and serves the small business sites.',
      host: 'edge',
      appId: 'builder',
      services: [],
      dependsOn: [],
      deployments: [
        {
          name: 'prod',
          components: [
            { kind: 'unit', host: 'edge', name: 'site-builder.service' },
            { kind: 'deploy', host: 'edge', path: '/srv/site-builder' },
            { kind: 'data', host: 'nas', path: '/volume1/sites' },
          ],
          endpoints: [
            { url: 'https://www.example.net', network: 'public', monitor: 'site-own', proxy: 'www.example.net' },
            { host: 'edge', port: 8080, network: 'lan' },
          ],
        },
        {
          name: 'dev',
          components: [{ kind: 'unit', host: 'devbox', name: 'site-builder-dev.service' }],
          endpoints: [{ url: 'http://devbox.tail-example.ts.net:3105', network: 'tailnet', monitor: 'builder' }],
        },
      ],
      code: [
        { role: 'source', kind: 't3-project', key: 'git.example.test/lab/site-builder' },
        { role: 'deploy', kind: 'directory', host: 'edge', path: '/srv/site-builder', marker: 'site-builder' },
      ],
    },
    {
      id: 'field-notes',
      name: 'Field notes',
      host: 'devbox',
      services: [],
      dependsOn: [],
      code: [
        {
          role: 'source',
          kind: 'directory',
          host: 'devbox',
          path: '/home/dev/notes',
          rootCommit: '0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c',
        },
      ],
    },
    {
      id: 'status-feed',
      name: 'Status feed',
      host: 'edge',
      appId: 'feed',
      services: [],
      dependsOn: [],
      deployments: [
        {
          name: 'prod',
          components: [
            { kind: 'unit', host: 'edge', name: 'status-feed.service' },
            // A user unit of the lingering `deploy` user, read by the root agent's `inventory.user_units`.
            { kind: 'unit', host: 'edge', name: 'status-feed-digest.timer', user: 'deploy' },
          ],
          endpoints: [],
        },
      ],
    },
  ],
  serviceNames: { 'media-plex': 'Plex' },
  unversionedIgnore: [
    { host: 'edge', path: '/opt/edge-config', note: 'Generated on the box; the nightly backup keeps it' },
  ],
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

const minute = 60_000;
const day = 24 * 60 * minute;

/** Wi-Fi clients as the Deco collector reports them, each with the mesh unit it is associated with. */
const wifi = (now: number): FleetObservation[] =>
  [
    { mac: '02:00:5E:10:00:52', name: 'LivingRoomTV' },
    { mac: '02:00:5E:10:00:70', name: 'Phone' },
    { mac: '02:00:5E:10:00:71', name: 'Tablet' },
    { mac: '02:00:5E:10:00:72', name: 'Laptop' },
    { mac: '02:00:5E:10:00:61', name: 'WYZEC3' },
  ].map(({ mac, name }) => ({
    id: `lan:${mac.toLowerCase()}`,
    source: 'Deco',
    name,
    mac,
    medium: 'Wi-Fi',
    via: 'router',
    seen: now - minute,
    // The demo never polls, so its associations last.
    expires: now + 365 * day,
  }));

/** The demo discovery feed: interfaces, tailnet nodes and mDNS adverts, a systemd unit and a proxy hostname. */
export function discovery(now = Date.now()): {
  observations: FleetObservation[];
  services: ServiceSummary[];
  apps: App[];
} {
  return {
    observations: [
      ...wifi(now),
      {
        id: 'mdns:office-printer',
        source: 'mdns',
        name: 'Office Laser',
        kind: 'device',
        ip: '192.168.20.40',
        model: 'LaserJet',
        medium: 'LAN',
        seen: now - 2 * minute,
      },
      {
        id: 'mdns:living-room-tv',
        source: 'mdns',
        name: 'Living Room TV',
        kind: 'device',
        ip: '192.168.20.52',
        model: 'AirPlay',
        medium: 'LAN',
        seen: now - 3 * minute,
      },
      {
        id: 'tailscale:laptop',
        source: 'tailscale',
        name: 'laptop',
        kind: 'host',
        ip: '100.64.0.12',
        medium: 'Tailscale',
        seen: now - minute,
      },
      {
        id: 'interface:nas-eth1',
        source: 'interface',
        name: 'nas · eth1',
        kind: 'host',
        ip: '192.168.20.96',
        mac: '02:00:5E:10:00:96',
        medium: 'Ethernet',
        seen: now - minute,
      },
    ],
    services: [
      {
        id: 'systemd:devbox:user:syncthing',
        name: 'user/syncthing.service',
        hostId: 'devbox',
        state: 'running',
        ports: [],
        source: 'config',
      },
    ],
    apps: [
      {
        id: 'caddy:edge:wiki',
        name: 'wiki.example.test',
        group: 'Caddy',
        hostId: 'edge',
        urls: [{ kind: 'lan', url: 'https://wiki.example.test' }],
        status: 'unknown',
        auth: 'unknown',
        source: 'config',
        pinned: false,
      },
    ],
  };
}

/** Development workloads, as a local producer would report them. */
export const workloads: FleetWorkload[] = [
  { id: 'preview-a', host: 'devbox', name: 'Preview · riverside-cafe', state: 'running' },
  { id: 'preview-b', host: 'devbox', name: 'Preview · harbour-physio', state: 'running' },
  { id: 'e2e', host: 'devbox', name: 'Browser tests', state: 'queued' },
];

/** A Wyze inventory export: the garage camera (joined to its Deco client by MAC) and a lock accessory with no LAN address. */
export function wyze(now = Date.now()) {
  return {
    updated: now,
    devices: [
      {
        mac: '02:00:5E:10:00:61',
        name: 'Garage camera',
        model: 'WYZE_CAKP2JFUS',
        product: 'Cam v3',
        firmware: '4.36.11',
        groups: ['Garage'],
        status: 'online',
      },
      {
        sourceId: `wyze:${'5e'.repeat(32)}`,
        name: 'Side door lock',
        model: 'Lock',
        product: 'Lock',
        status: 'offline',
      },
    ],
  };
}

/**
 * Agent inventories for two demo hosts: the site builder's source on the dev box (and a copy of an old checkout),
 * its deploy folder and units on the edge box. Invented paths and an invented forge.
 */
const siteRoot = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const notesRoot = '0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c';
export function hostInventories(now = Date.now()): HostInventory[] {
  const ago = (minutes: number) => new Date(now - minutes * minute).toISOString();
  return [
    {
      hostId: 'devbox',
      at: ago(4),
      receivedAt: ago(4),
      seen: ago(4),
      hash: '5eed0000000000000000000000000001',
      roots: ['/home/dev/src', '/home/dev/code'],
      unitUsers: ['dev'],
      units: [
        {
          name: 'site-builder-dev.service',
          scope: 'user',
          user: 'dev',
          state: 'active',
          sub: 'running',
          enabled: 'enabled',
          workingDirectory: '/home/dev/src/site-builder',
          exec: '/usr/bin/node',
        },
        {
          name: 'docker.service',
          scope: 'system',
          state: 'active',
          sub: 'running',
          enabled: 'enabled',
          exec: '/usr/bin/dockerd',
        },
      ],
      locations: [
        {
          path: '/home/dev/src/site-builder',
          root: '/home/dev/src',
          git: true,
          rootCommit: siteRoot,
          remote: 'git.example.test/lab/site-builder',
          branch: 'main',
          lastCommit: ago(150),
          dirty: true,
        },
        {
          path: '/home/dev/src/devstack',
          root: '/home/dev/src',
          git: true,
          rootCommit: '1122334455667788990011223344556677889900',
          remote: 'git.example.test/lab/devstack',
          branch: 'main',
          lastCommit: ago(5 * 1440),
          dirty: false,
        },
        {
          path: '/home/dev/code/field-notes',
          root: '/home/dev/code',
          git: true,
          rootCommit: notesRoot,
          branch: 'draft',
          lastCommit: ago(2 * 1440),
          dirty: false,
        },
      ],
    },
    {
      hostId: 'edge',
      at: ago(4),
      receivedAt: ago(4),
      seen: ago(4),
      hash: '5eed0000000000000000000000000002',
      roots: ['/srv', '/opt'],
      unitUsers: ['deploy'],
      units: [
        {
          name: 'site-builder.service',
          scope: 'system',
          state: 'active',
          sub: 'running',
          enabled: 'enabled',
          workingDirectory: '/srv/site-builder/current',
          exec: '/srv/site-builder/current/bin/server',
        },
        {
          name: 'site-builder-backup.timer',
          scope: 'system',
          state: 'active',
          sub: 'waiting',
          enabled: 'enabled',
          triggers: 'site-builder-backup.service',
        },
        {
          name: 'site-builder-backup.service',
          scope: 'system',
          state: 'inactive',
          sub: 'dead',
          enabled: 'static',
          workingDirectory: '/srv/site-builder',
          exec: '/srv/site-builder/current/bin/backup',
        },
        {
          name: 'status-feed.service',
          scope: 'system',
          state: 'active',
          sub: 'running',
          enabled: 'enabled',
          workingDirectory: '/opt/status-feed',
          exec: '/opt/status-feed/status-feed',
        },
        {
          name: 'status-feed-digest.timer',
          scope: 'user',
          user: 'deploy',
          state: 'active',
          sub: 'waiting',
          enabled: 'enabled',
          triggers: 'status-feed-digest.service',
        },
        {
          name: 'status-feed-digest.service',
          scope: 'user',
          user: 'deploy',
          state: 'inactive',
          sub: 'dead',
          enabled: 'static',
          workingDirectory: '/home/deploy/digest',
          exec: '/usr/bin/python3',
        },
      ],
      locations: [
        { path: '/srv/site-builder', root: '/srv', git: false, marker: 'site-builder' },
        {
          path: '/opt/status-feed',
          root: '/opt',
          git: true,
          rootCommit: 'abcdefabcdefabcdefabcdefabcdefabcdefabcd',
          remote: 'git.example.test/lab/status-feed',
          branch: 'main',
          lastCommit: ago(60 * 1440),
          dirty: false,
        },
      ],
    },
  ];
}

/**
 * A demo T3 Code server with two environments: the dev box, and the edge box linked to it. Invented ids, paths and
 * forge. Shaped like the `t3code` connector's read (apps/server/src/collectors/t3code.ts).
 */
export function t3Read(now = Date.now()) {
  const origin = 'https://t3.example.test';
  const dev = 'env-devbox-0000-0000-000000000001';
  const edge = 'env-edge-0000-0000-000000000002';
  const link = (key: string, env: string, root: string) => ({
    key,
    link: `${origin}/projects/${encodeURIComponent(key)}`,
    checkoutLink: `${origin}/settings/projects?project=${encodeURIComponent(key)}&machine=${env}&checkout=${encodeURIComponent(`${env}:${root}`)}`,
  });
  const repo = (key: string, rootPath: string) => ({
    canonicalKey: key,
    displayName: key.split('/').slice(1).join('/'),
    rootPath,
  });
  return {
    server: { id: 't3', origin, readAt: new Date(now - 3 * 60_000).toISOString() },
    environments: [
      { server: 't3', environmentId: dev, label: 'devbox', os: 'linux', local: true, projects: 4 },
      { server: 't3', environmentId: edge, label: 'edge', os: 'linux', local: false, status: 'reachable', projects: 2 },
    ],
    projects: [
      {
        server: 't3',
        environmentId: dev,
        projectId: 'proj-site-builder',
        title: 'site-builder',
        workspaceRoot: '/home/dev/src/site-builder',
        repository: repo('git.example.test/lab/site-builder', '/home/dev/src/site-builder'),
        ...link('git.example.test/lab/site-builder', dev, '/home/dev/src/site-builder'),
      },
      {
        server: 't3',
        environmentId: dev,
        projectId: 'proj-devstack',
        title: 'devstack',
        workspaceRoot: '/home/dev/src/devstack',
        repository: repo('git.example.test/lab/devstack', '/home/dev/src/devstack'),
        ...link('git.example.test/lab/devstack', dev, '/home/dev/src/devstack'),
      },
      {
        server: 't3',
        environmentId: dev,
        projectId: 'proj-field-notes',
        title: 'field-notes',
        workspaceRoot: '/home/dev/.t3/projects/field-notes',
        ...link(`${dev}:/home/dev/.t3/projects/field-notes`, dev, '/home/dev/.t3/projects/field-notes'),
      },
      // Not a repo, in a folder the dev box's agent scans: listed as "Not in git".
      {
        server: 't3',
        environmentId: dev,
        projectId: 'proj-label-printer',
        title: 'label-printer',
        workspaceRoot: '/home/dev/src/label-printer',
        ...link(`${dev}:/home/dev/src/label-printer`, dev, '/home/dev/src/label-printer'),
      },
      // Not a repo either, but the Fleet map's unversionedIgnore keeps it off the list.
      {
        server: 't3',
        environmentId: edge,
        projectId: 'proj-edge-config',
        title: 'edge-config',
        workspaceRoot: '/opt/edge-config',
        ...link(`${edge}:/opt/edge-config`, edge, '/opt/edge-config'),
      },
      {
        server: 't3',
        environmentId: edge,
        projectId: 'proj-status-feed',
        title: 'status-feed',
        workspaceRoot: '/opt/status-feed',
        repository: repo('git.example.test/lab/status-feed', '/opt/status-feed'),
        ...link('git.example.test/lab/status-feed', edge, '/opt/status-feed'),
      },
    ],
  };
}
