# Fleet map

Open **Infrastructure → Fleet map** at `/fleet`. Hosts, services and apps that collectors report appear on their own.
The Network page still shows observed routes, traffic and exposure. The fleet map adds what no collector can see:
named locations, wiring, equipment without an agent, application groups and planned changes. It never changes the
lab.

## Views

- **Physical** shows devices by location. **Places** groups them into rooms. Drag a device into a room to move it,
  or use **Arrange** to pin its order. **Wiring** draws each device's uplink and any extra connections, and traces a
  device's path when you focus it. **List** shows the same devices as cards with their applications.
- **Applications** shows only devices that run something, with their application groups and other services.
- **Development** shows applications marked `development: true` and running workloads from the development feed
  (see below), by device.
- **Planned** shows the inventory as it will be: future devices, moved applications, new connections and changed
  uplinks or locations, in purple. **Changes only** hides everything else. **Compare & apply** lists the whole plan;
  select items, review them, and apply them as one saved revision. Applying never deploys, rewires or restarts
  anything.

Select a card to open the inspector. It shows the host's status, metrics and interfaces when a collector reports it,
and edits the device's name, kind, location, uplink, plan and notes. **Interfaces** come from keepwatch-agent.

## Discovery and the inbox

A [discovery feed](discovery.md) adds network observations, services and apps from a program of your own (or
[`contrib/discovery`](../contrib/discovery/)). Unclaimed
observations wait in **Inbox**, where you associate each with a device, add it as a new device or ignore it. A device
can own several observations through its `sources`. Prefer an agent host ID or a Compose project over copying
observed properties: addresses and reported names change.

## Development feed

A local program of yours can list running development workloads, such as preview builds or test runs, in a JSON file
that it replaces atomically. Point `fleet.development` at it and restart Keepwatch:

```yaml
fleet:
  development: ~/.local/state/keepwatch/development.json
```

```json
{"updated":"2026-01-01T12:00:00Z","workloads":[{"id":"run-42","host":"studio","name":"Docs preview","state":"running"}]}
```

Give each workload a unique `id`, its Keepwatch host ID, a display `name` and a short `state`. Use a UTC `updated`
time and refresh at least once a minute; workloads more than three minutes old are hidden with a warning. Write an
empty `workloads` list when nothing runs. Unknown fields make the file invalid, so environment variables, command lines
or logs can't slip in. The file must be a regular file under 1 MB, not a symlink. Keepwatch parses it again only when
it changed, and the open map keeps refreshing every 30 seconds, panels open or not. Demo mode never reads it (nor the
inventory or discovery files) and shows its own sample workloads.

## Wi-Fi associations

With the TP-Link Deco collector on, each LAN client the Deco reports becomes an observation (`lan:<mac>`) in the
Inbox, and each Wi-Fi client carries the Deco unit it is connected to. Claim a client for a device and **Wiring**
draws a dashed Wi-Fi link to that unit, unless the device has an uplink of its own; **Wi-Fi only** shows just those.
A client two units both report gets no link rather than a guess, and when any online unit's report fails, that poll
links no client at all. A link (and a link between Deco units) disappears when a later poll, even one that found
nothing, no longer reports it, or after two polling intervals. Placing a device in a room never decides its access point.

## Saving

Every save is a numbered revision in `inventory.db` in the data dir. **History** lists the last 100 revisions, and
restoring one saves it as a new revision. Undo and redo step through your own saves in this tab. If someone else saved
first, the save is refused and you reload instead of overwriting their change. **Export JSON** downloads the current
document. **Import YAML or JSON** previews the differences before replacing it. Exports can contain private names and
notes, so keep them out of public repositories.

An assistant can read the inventory and propose a new revision over [MCP](mcp.md); proposals wait under **History**
until you approve or dismiss them.

In live mode, editing needs an owner password; without one the map is read-only. In demo mode the map starts from the
demo lab's inventory (revision 1) and edits last until restart. Back up `inventory.db` with SQLite's online backup, or copy it
with Keepwatch stopped.

## Seed it from a file

Point `fleet.inventory` at a YAML or JSON file to fill the map. The first time the map is read, the file is imported
as revision 1 (author `seed`). After that the saved revisions win, and the file is no longer read. A file that is
missing, invalid, not a regular file, a symlink, or over 448 KB is not imported: the map shows a warning and tries
again on the next read. Restart Keepwatch after changing the path. Use a path the server can read, and
mount the file read-only in Docker.

```yaml
fleet:
  inventory: ~/.config/keepwatch/inventory.yaml
```

```yaml
devices:
  - id: gateway
    kind: router
    location: [Home, Downstairs]
  - id: studio-switch
    name: Studio switch
    kind: switch
    location: [Home, Upstairs, Studio]
    via: gateway
    medium: Ethernet
    note: Eight unmanaged ports
  - id: studio
    location: [Home, Upstairs, Studio]
    via: studio-switch
    medium: Ethernet
  - id: db
    location: [Workshop, Rack A]
  - id: mini
    location: [Workshop, Rack B]
    planned: true
applications:
  - id: archive
    name: Photo archive
    host: studio
    services: [photos-api, photos-worker]
    dependsOn: [database]
    moveTo: mini
  - id: database
    name: Database
    host: db
    services: [postgres]
```

## The document

- **Devices.** `id` matches the Keepwatch host ID for reported hosts. Give other equipment a stable new ID. `kind` is
  `host` (default), `router`, `switch`, `storage`, `cloud` or `device`. `location` goes from broad to specific, and
  every prefix is a filter; leave it empty when unknown. `via` names one primary upstream device and `medium` labels
  that link. Don't infer physical links from reachability. `sources` lists other IDs for the same device, such as a
  second collector's host ID; an ID belongs to one device only.
- **Applications.** Each has a unique `id`, a `name` and a `host` (its home). Set `project` to follow a Compose
  project on that host (keepwatch-agent reports it), `exclude` for exceptions and `services` for other members by
  name: containers, and units as [components](apps.md#user-units) name them (`user/<user>/<unit>` for a user's). `dependsOn` lists the application IDs it needs. An existing Keepwatch app matches by ID or by name; `appId`
  picks one explicitly and `url` overrides its address. An app can span hosts: `deployments` lists where it runs
  (units, containers, Compose projects, deploy and data folders on any host, plus its endpoints), and `code` links its
  repos and T3 Code projects. `aliases` and `description` help search. See [Apps](apps.md).
- **Links** are extra named connections (`from`, `to`, `label`), such as a backup path or a VPN.
- **Locations** lists places that have no device yet.
- **`unversionedIgnore`** lists folders meant to stay out of git (`host`, `path`, an optional `note`), so the App
  map's **Not in git** list leaves them out. See [Apps](apps.md#not-in-git).
- **Plans.** `planned: true` marks a future device, application or link. For an existing device, `plan` overrides only
  `name`, `location`, `note`, `via` and `medium` in the Planned view. For a migration keep the current `host` and add
  `moveTo`; after the real move, update `host` and remove `moveTo`. Both today's and the planned wiring must be free
  of loops.

Keepwatch refuses a document with duplicate IDs, unknown references, loops, unknown fields or URLs with credentials.
To check a file before importing it, run this from the repository root. It prints the counts, or throws:

```sh
bun -e 'import {parseFleet} from "./apps/server/src/fleet"; const f=parseFleet(await Bun.file(process.argv[1]).text()); console.log(f.devices.length, f.applications.length)' inventory.yaml
```

The inspector marks an entry you saved as **Inventory** and a reported host you haven't edited as **Discovered**.
**Unobserved** means a configured service name is
missing from its host's report (a stopped one-shot job can be normal). Application counts describe service states,
not end-to-end availability.
