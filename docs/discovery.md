# Discovery feed

The [Fleet map](fleet-map.md) can read one more source: a JSON file that a local program of yours keeps up to date.
It adds what Keepwatch's collectors don't see, such as network interfaces, tailnet nodes, mDNS adverts, systemd units
or reverse proxy host names. Keepwatch only reads the file. [`contrib/discovery`](../contrib/discovery/) is a
ready producer for Linux hosts (interfaces, Tailscale, running systemd services, Caddy host names and mDNS adverts),
or write one for your own lab with the tools you already have.

```yaml
fleet:
  discovery: ~/.local/state/keepwatch/discovery.json
```

Restart Keepwatch after adding the path. When the map loads, Keepwatch checks the file and parses it again only if it
changed (by size, modification time and inode), so loading the map stays cheap. If it is missing, invalid, not a
regular file, a symlink, larger than 4 MB or its `updated` time is more than ten minutes away from now, the map says
so and keeps what it already had.
Keep the file and its directory private and outside source control: it holds local names, addresses and MAC
addresses. For Docker, mount the enclosing directory read-only so atomic replacements stay visible.

## Format

```json
{
  "updated": "2026-01-01T12:00:00Z",
  "observations": [
    { "id": "mdns:office-printer", "source": "mdns", "name": "Office Laser", "kind": "device",
      "ip": "192.0.2.40", "model": "LaserJet", "medium": "LAN", "seen": 1767268800000 }
  ],
  "services": [
    { "id": "systemd:studio:user:syncthing", "name": "user/syncthing.service", "hostId": "studio",
      "state": "running", "ports": [], "source": "config" }
  ],
  "apps": [
    { "id": "caddy:studio:wiki", "name": "wiki.example.test", "group": "Caddy", "hostId": "studio",
      "urls": [{ "kind": "lan", "url": "https://wiki.example.test" }], "source": "config" }
  ]
}
```

- **Observations** are things seen on the network. `id` must be stable and scoped to its source (`mdns:…`,
  `interface:…`) and at most 180 characters, like the inventory IDs that claim it; never use an address alone,
  because addresses change. `seen` is epoch milliseconds; a sighting more than ten minutes in the future is dropped. `name`, `ip`,
  `mac`, `medium`, `model`, `via` (the device it connects through) and `kind` (`host`, `switch`, `router`,
  `storage`, `cloud` or `device`) are optional. Keepwatch keeps each observation for 90 days after it was last seen,
and at most the 5000 most recent.
- **Services** appear on their host like collector services. `state` is `running`, `exited`, `restarting`,
  `paused` or `unknown`.
- **Apps** appear on the map's application groups unless a collector already reports the same URL. URLs must be
  `http` or `https` without credentials.

Write the file atomically: write a temporary file in the same directory, then rename it over the old one. Refresh it
every two to five minutes. Write an empty list rather than leaving out a source that found nothing. Never put secrets,
command lines or environment variables in it.

## The inbox

Observations that no device claims wait in **Fleet map → Inbox**. For each one, **Associate** adds its ID to an
existing device's `sources`, **Create** adds a new device that claims it, and **Ignore** hides it (Restore ignored
brings them back). A name match is only a suggestion. Leave uncertain identities apart: a device can claim several
observations, but each observation belongs to one device. **Merge devices** folds one device into another, moving its
sources, links, uplinks and applications. A claimed observation fills in the device's name, connection and model when
the inventory leaves them blank, and its details show in the inspector.

## Wyze inventory

`fleet.wyze` points at a JSON export of Wyze account devices, written by a program of your own such as
[`contrib/wyze`](../contrib/wyze/). Keepwatch doesn't talk to Wyze. It joins each device to every observation with the same MAC, whatever its ID (`lan:…` from the Deco collector,
`interface:…` or anything else from the discovery feed), when the map loads, so the inbox and inspector show the Wyze name, model, firmware, status and groups next to what the
LAN saw. A device with no LAN address (a hub accessory) needs a stable `sourceId` instead and shows as a Wyze-only
observation.

```yaml
fleet:
  wyze: ~/.local/state/keepwatch/wyze/inventory.json
```

```json
{
  "updated": 1767268800000,
  "devices": [
    { "mac": "02:00:5E:10:00:61", "name": "Garage camera", "model": "WYZE_CAKP2JFUS", "product": "Cam v3",
      "firmware": "4.36.11", "groups": ["Garage"], "status": "online" },
    { "sourceId": "wyze:<64 hex characters>", "name": "Side door lock", "product": "Lock", "status": "offline" }
  ]
}
```

Each device has exactly one of `mac` (upper case, colon separated) or `sourceId` (`wyze:` and a SHA-256 hex digest),
and no identity may appear twice. `updated` is epoch milliseconds; after 20 minutes without a fresh export the map
hides the Wyze details and shows a warning. Only the fields above are read. Like the feed, the file must be a regular file (not a symlink), under 4 MB, and is
parsed again only when it changed. MCP's `inventory.list` includes observations, and so Wyze details, only with
`observations: true`. Keep account tokens away from this file
and from anything the Keepwatch server can read.
