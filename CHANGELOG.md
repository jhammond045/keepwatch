# Changelog

All notable changes to Keepwatch. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and
versions follow [Semantic Versioning](https://semver.org/).

## Unreleased

### Added

- Cable modem collector with a Hitron (CODA) driver: channel power, SNR, error rates and provisioning, 24 h trends
  on the modem's host page, and findings for out-of-spec signal, rising errors, lost channels and failed
  provisioning. The modem sits between the internet and the router on the network map.
- TP-Link Deco collector: reads the mesh, LAN clients, WAN address and UPnP mappings over the Deco's local web
  API. Read-only.
- Pushover notification channel. Priority follows severity; emergency alerts for `crit` are opt-in.
- Add Keepwatch to your phone's home screen: web app manifest, icons, full-screen layout clear of the notch, and an
  offline screen. The service worker only keeps the app's static files, never lab data.
- Configurable history: a `history` block sets how long one-minute samples, hourly and daily rollups, check results,
  collector runs and logs are kept. Rollups now keep each hour's and day's min and max, so spikes survive.
  `GET /api/metrics` serves host metrics and monitor latency over 24 h, 7 d, 30 d, 90 d or 1 y.
- Host metrics and monitor latency have a range picker (24h to 1y). Longer ranges draw each point's min and max as a
  faint band, so spikes stay visible.
- Actions on plain Linux hosts over SSH (`actions.ssh.hosts`): restart an allowlisted service, apply the security
  updates the scan found, shrink the journal and restart a container. Plans and approvals work as for Proxmox
  guests, including from MCP. A sample sudoers file allows only the exact commands.

- Daily security scans for configured Linux hosts, applications and running Docker images. Security shows
  known advisories, available APT upgrades, pending reboots and missed checks. New issues appear in Needs you.
- Security scans on Arch Linux and Arch-based hosts: host packages are checked against the Arch Security Team
  tracker with `arch-audit`, updates come from `checkupdates`, and a replaced running kernel shows as a pending
  reboot. Apps and Docker images still use Trivy.

- Orchard interface with a lab briefing, app shortcuts, host comparisons, NAS drive bays, network traces,
  backup history by night, a power schedule calendar and concurrent agent sessions.
- Updated the browser demo, screenshots and Hoot artwork. Use **Simulate incident** to try the sample lab's
  outage scenario.
- Notifications to ntfy, Discord or a signed webhook, with quiet hours and a rate limit. Settings shows where they go
  and sends a test. Links point at the new `server.public_url`.
- Power schedules: stop a guest at one time and start it at another on chosen days. Saving one is an approved plan;
  its runs then start on time. Listed on Actions and each host's Actions tab, with pause, resume and delete.
- Agent-only listener: `collectors.keepwatch_agent.listen` serves just the report route on its own address.
- `keepwatch-agent` sends CPU, memory, load, uptime and local file system usage, so a host without Proxmox or Beszel
  shows its usage and history. For a host another collector reports, it only fills what that collector lacks.
- `keepwatch-agent` runs on macOS (Apple silicon and Intel): sockets from `lsof`, pf rules and the Application
  Firewall, errors and faults from the unified log, disks from `diskutil` or `smartctl`, and usage. Releases attach
  macOS binaries, and the agent README has a launchd daemon.
- Live browser demo on GitHub Pages, on a made-up lab.
- Configurable disk thresholds: `rules.disk` sets the free-space percentage for warn and critical, and optional free
  GB floors. Whichever trips first wins; the defaults (10% and 5% free) match the old behaviour. A GB floor is
  capped at half the filesystem, so small partitions are not always full.

### Changed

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
