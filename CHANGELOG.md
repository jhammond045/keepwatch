# Changelog

All notable changes to Keepwatch. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and
versions follow [Semantic Versioning](https://semver.org/).

## Unreleased

### Added

- Mute a finding or a whole host, for 1, 7 or 30 days or until unmuted, with an optional note. Muted findings leave
  Needs you, the host count and notifications, stay listed under Muted, and come back when the mute ends. Mutes can
  also be set in `mutes` in the config. MCP `findings.list` lists them with `muted: true`. In live mode, muting from
  the UI needs an owner password. A host's **Needs you** panel offers **Mute** even when nothing is wrong, for planned
  maintenance.
- Daily security scans for configured Linux hosts, applications and running Docker images. Security shows
  known advisories, available APT upgrades, pending reboots and missed checks. New issues appear in Needs you.

- Orchard interface with a lab briefing, app shortcuts, host comparisons, NAS drive bays, network traces,
  backup history by night, a power schedule calendar and concurrent agent sessions.
- Updated the browser demo, screenshots and Hoot artwork. Use **Simulate incident** to try the sample lab's
  outage scenario.
- Notifications to ntfy, Discord or a signed webhook, with quiet hours and a rate limit. Settings shows where they go
  and sends a test. Links point at the new `server.public_url`.
- Power schedules: stop a guest at one time and start it at another on chosen days. Saving one is an approved plan;
  its runs then start on time. Listed on Actions and each host's Actions tab, with pause, resume and delete.
- Agent-only listener: `collectors.keepwatch_agent.listen` serves just the report route on its own address.
- Live browser demo on GitHub Pages, on a made-up lab.

### Changed

- Notifications not sent yet wait in `notify.db`, queued in the same step that records them, so a failed write or a
  restart never loses one. The rate limit holds across restarts, a message waiting for room is held once quiet hours
  begin, and a quiet-hours digest lists waiting approvals first. Waiting messages go out at start and when the rate
  limit frees or quiet hours end. The `notify.db` upgrade is one way: back it up first if you might go back (see
  [notifications](docs/notifications.md#upgrading-and-going-back)).
- The UPnP and public-sites-without-login findings cover many hosts and no longer name one; a host mute never hides
  them. UPnP evidence keeps two devices with the same name apart.
- Outside probe findings: one per open port, and quiet port forwards grouped into one finding.
- The container image starts with no config (demo on loopback) without a tmpfs mount.
- Login redirects stay under the web app's base path.

## 0.1.0 (2026-12-11)

First release.

### Added

- Server: Bun + Hono API, web UI and MCP on one port. Config in `keepwatch.yaml`, checked at start.
- Demo mode on a synthetic lab, with a typical and an incident set.
- History in SQLite with 1 minute, 1 hour and 1 day rollups.
- Collectors: Proxmox VE (hosts, guests, storage, pending changes, backups, snapshots, firewall, logs), Beszel, nginx
  app discovery (local or over SSH), uptime checks, Synology DSM, ASUS router with UPnP, outside probe, AI agents and
  scheduled jobs.
- Outside probe: a Cloudflare Worker you deploy to your own account. It only probes the caller's own IP.
- Web UI: Overview, Apps launcher, Hosts, Services, Network (map, exposure, firewall, traffic), Backups, Logs,
  Monitors, Actions, Agents, Assistant, Settings. Hoot, the companion.
- Findings ("needs you") with the evidence each is based on.
- Actions with approval: plan, approve, run, roll back. Runbooks for pending changes, growing a disk, freeing space,
  updating and restarting containers, running a command on many hosts, power schedules, and guest start, stop and
  snapshot. Off unless `actions.enabled` is set.
- MCP over HTTP and stdio. Read tools on by default. Write tools off by default, switchable per tool, and always
  waiting for your approval.
- Owner login (Argon2id), sliding browser sessions, CLI-issued test sessions, hashed MCP tokens.
- Findings and drift engine: disks, volumes and pools filling ("full in ~9 days"), memory creep, certificates
  expiring, stale backups, flapping checks and restarts; MCP tool `findings.drifts`.
- Cloud backup with rclone: a per-item switch that previews an rclone dry run, syncs only into Keepwatch's own
  remote prefix and moves files gone from the source to `_removed/` instead of deleting them; daily schedule.
- `keepwatch-agent`: an optional read-only agent per host (containers and ports, listening sockets, host firewall,
  warning logs, SMART) that reports with a per-host token and may only describe its own host.
- Phone layout for the network map (top to bottom, fitted to the screen width).
- Container image (`Dockerfile`, `compose.yaml`) and CI. Release builds publish the image to GitHub's container
  registry and attach `keepwatch-agent` binaries for Linux x64 and arm64.
- Docs: install, configuration, collectors, security, MCP.
