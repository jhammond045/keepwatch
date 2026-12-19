# Fleet map

Open **Infrastructure → Fleet map** at `/fleet`. Hosts, services and apps with a host ID appear automatically. The existing Network page still shows observed routes, traffic and exposure. The fleet map adds named locations, wiring, application groups and proposed changes.

## Connect an inventory

Add any of these optional paths to the main Keepwatch YAML. Use paths readable by the server process. Mount the files read-only when running in Docker.

```yaml
fleet:
  inventory: ~/.config/keepwatch/inventory.yaml
  development: ~/.local/state/keepwatch/development.json
  discovery: ~/.local/state/keepwatch/discovery.json
```

Restart Keepwatch after changing the paths. Before the first save, the inventory file seeds the editor. After that, the latest revision in `inventory.db` in the server data directory takes precedence. Development and [discovery](discovery.md) feeds keep updating independently. Back up the database using SQLite’s online backup mechanism. Exports contain private identifiers and should stay outside public repositories.

## Editing and discovery

Use Places to explore location paths. Select a card to inspect the source data and edit labels, placement, links and plans. Drag a device into a room to move it. Use Wiring to trace an upstream connection, Applications to assign services and Planned → Compare & apply to review future changes. Moving a service here changes its grouping only.

Use Inbox to match a discovered interface to an existing device, add it or ignore it. A device can own multiple source IDs. Leave uncertain identities separate. IP addresses and reported names can change. Prefer an agent host ID, a source association or a Compose project over copying observed properties. Set `project` to follow a host’s Compose project, `exclude` for exceptions, `services` for additional members and `appId` for a check. A manual URL overrides the check URL.

History keeps the last 100 revisions. A restore creates a new revision. An owner session is required to save. Concurrent changes trigger a conflict instead of overwriting someone else’s work. Agents can use [MCP](mcp.md) to read inventory and compare plans. When proposals are enabled, owners review them before applying changes. Export the current document before bulk edits. Import previews a replacement document.

## Example inventory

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
  - id: preview
    name: Preview
    host: studio
    development: true
```

## Editing with an agent

1. Read the existing inventory. Match device IDs exactly to Keepwatch host IDs. Supply a stable new ID for unmanaged equipment. Prefer Compose projects. For individual exceptions use the host's exact service names. Never include credentials or private access links.
2. Use a location array from broad to specific. Every prefix is a filter. Leave unknown locations empty. Device kinds are `host` (default), `router`, `switch`, `storage`, `cloud` and `device`. Use `via` for one primary upstream device and `medium` for the link label. Do not infer physical links from reachability.
3. Give each application a unique ID, name and host. Services match only on that host. Split distributed components into separate groups and join them with `dependsOn` application IDs. Existing app checks match by ID or by name on a compatible host. An optional HTTP(S) `url` opens from host details. Use `note` for context.
4. Set `planned: true` on future devices or applications. For changes to existing devices use a partial override such as `plan: {via: studio-switch, medium: Ethernet, note: Wired uplink}`. The Planned view overrides only the supplied fields (`name`, `location`, `note`, `via`, `medium`). Both topologies must be acyclic. For a migration keep the current `host` and add `moveTo`. After the real migration, update the host and remove the proposal. The map never deploys anything.
5. Validate the candidate from the repository root before importing it. A successful check prints only the counts.

```sh
bun -e 'import {parseFleet} from "./apps/server/src/fleet"; const f=parseFleet(await Bun.file(process.argv[1]).text()); console.log(f.devices.length, f.applications.length)' ~/.config/keepwatch/inventory.yaml
```

Select a host to inspect metrics, links, services and transitive dependents. **Inventory** means a device has no matching host report. **Unobserved** means a configured service name was absent from the current report. A stopped one-shot job can be normal. Application counts describe service states, not end-to-end availability.

## Development adapter

A local producer can atomically replace a JSON file with this shape. Supply a unique workload ID, the host ID, a display label and state. Use a UTC timestamp and refresh at least once a minute. Data over three minutes old is hidden with a warning. Never write environment variables, command lines or logs here.

```json
{"updated":"2026-01-01T12:00:00Z","workloads":[{"id":"run-42","host":"studio","name":"Docs preview","state":"running"}]}
```

Use an empty workloads array for a successful idle poll. The Development view also includes applications marked `development: true`.

## Wireless associations

Physical → Wiring shows the latest reported access point. Wi-Fi only isolates wireless clients and their access points. Expand a group to inspect a client. A device with wired and wireless interfaces can have both paths. Inspect its source observations for timestamps.

With Deco enabled, the collector reads the client list for each online node in the same session as the main list. It omits ambiguous wireless associations, wired clients and unavailable reports. An observation disappears from the wireless topology when superseded by a new poll or after two polling intervals. A room assignment never determines an access point.

## Applying plans

Open Planned and switch on Changes only in Places or Wiring. The map keeps affected devices and the endpoints needed to describe moves or connections. Purple labels open the relevant editor. Use Planning to change future properties. New devices, applications and connections created in Planned default to planned status.

Compare & apply lists the whole plan, independent of search and location filters. Edit plan opens an item. Apply… previews one item. Check several items for Review selected or choose Review all. Review includes required future hosts, their new uplinks and required planned applications. Confirm to save a single inventory revision. Undo or History can restore the previous state. Applying inventory changes does not deploy applications, rewire devices or change collector reports.
