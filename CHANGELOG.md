# Changelog

All notable changes to Keepwatch. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and
versions follow [Semantic Versioning](https://semver.org/).

## Unreleased

### Added

- `contrib/`: optional tools that run beside Keepwatch, each with a README, tests and example user units. CI runs
  their Python tests, and the server's tests parse the producers' sample output.
- `contrib/discovery`: a discovery feed producer for Linux hosts (network interfaces, Tailscale, running systemd
  services, Caddy host names, mDNS adverts).
- `contrib/wyze`: exports the Wyze account device list for `fleet.wyze`.
- `contrib/agent/install-agent.sh`: builds and installs `keepwatch-agent` on Linux (systemd) or macOS (launchd),
  locally or over ssh, as root or with sudo, with an optional inventory block; keeps an existing config and token.
- `contrib/ingest`: an agent-only Caddy front door that passes only `POST /api/agent/report` with a bearer token.
- `contrib/pull`: pulls an agent report over SSH from a host that can't reach Keepwatch, and posts it with that
  host's token.
- The unit reference forms (`user/<user>/<unit>`, `user/<unit>`, a plain name) work everywhere a unit is named: an
  application's `services` list now names units too (a user unit matches only that user's), and an
  `actions.ssh.hosts[].user_units` entry may be `user/<user>/<unit>`, restarted as root with
  `systemctl --machine=<user>@ --user` (needs `sudo: true`; plain entries stay `unit_user`'s, word for word as
  before). Choices and plan steps say whose user unit it is (`syncthing.service (user alice)`).
- Not in git: T3 Code projects and apps' source code whose folder isn't a git repo or has no remote, from what the
  agents and T3 Code report (never deploy or data folders), at `GET /api/code/unversioned`, on the App map
  (**Not in git**) and each host's Code tab, and over MCP `code.unversioned` (read, on by default), with one info
  finding for all of them. Folders no scan covers are listed apart as unknown. The Fleet map's `unversionedIgnore`
  (with Ignore and Restore buttons) keeps folders meant to stay out of git off the list.
- Agent `inventory.user_units` (`lingering` or a list of users): a root agent also reads lingering users' systemd
  user units through `systemctl --machine=<user>@ --user`, only for users passwd lists whose manager runs (others are
  counted as skipped); at most 32 users and 100 units each. Root's own user units only when the list names root:
  `lingering` leaves root out. Units carry their `user`, and the inventory says whose
  were read. App unit components take `user: <name>` or `user/<name>` / `user/<user>/<name>`; a user unit matches only
  user units, and the app page and host Code tab show the user. Older agents and servers keep working with either side.
- MCP `apps.where`: where an app lives, for agents: code copies with links to open them (T3 Code, editor, SSH),
  deployments with components and endpoints per host, monitors, log commands and log pages. With `applications: true`,
  `apps.search` also finds apps by alias, unit, container, folder or T3 Code title, appended after launcher apps
  with `kind: "application"` and without folders; by default it returns launcher apps only, as before.
- App map (`/applications`) and app pages: code with branch, last commit, uncommitted-changes dot and moved badge;
  deployments by host with components and endpoints; suggestions to accept or ignore; activity. Open code in T3 Code,
  an editor (`fleet.editor_url`, VS Code over SSH by default), a `file://` link on the same host, or copy the path and
  an SSH command (`ssh -t -- host …`, refused for a host id that could read as an option). An editor for aliases,
  code links and deployments that saves against the revision it opened (a save made meanwhile is a conflict) and
  keeps the fields it doesn't show. Search covers aliases, units, folders and T3
  titles; Services and host pages show app chips and a "Not in any app" filter.
- Apps across hosts: Fleet map applications take `aliases`, a `description`, `deployments` (units, containers,
  Compose projects, deploy and data folders on any hosts, and endpoints marked public, tailnet or LAN) and `code`
  links to folders and T3 Code projects. Units and containers join an app by folder and by name. Code is recognised
  by T3 project id, root commit, marker, then path, and followed when it moves (info finding for a day); a clone
  that shares only the root commit is suggested, never followed. Code gone for over an hour, confirmed by a complete
  scan (or a full T3 Code read) on every run of that hour, is a warning; an offline host or environment is just
  unknown. Names match whole aliases at word boundaries, longest first, and `exclude` applies before any inference. Suggestions for unclaimed units under known folders and for matching repos. Served
  at `GET /api/fleet/apps`; state is kept in `inventory.db`, with no `keepwatch.db` migration.
- T3 Code connector (`t3code`): reads environments and projects (never threads) from one or more T3 Code servers
  over their MCP with a read-only token, groups them as T3 Code does, and links to each project. Findings 30 days
  before the token expires and when it is refused. Served at `GET /api/t3/environments` and `/api/t3/projects` and
  as MCP `t3.environments` and `t3.projects`. The host Code tab suggests agent scan roots for T3 projects it misses.
- keepwatch-agent inventory (opt-in, `inventory:` in the agent config): systemd units and timers, each Compose
  project's folder, and the git repos and `.keepwatch-app` folders under configurable scan roots (two levels deep, at
  most 500, same file system), with root commit, canonical remote, branch, last commit time and a dirty flag. Sent
  every 10 minutes with a content hash; git runs only as each repo's owner. Shown on the host's new **Code** tab and
  at `GET /api/hosts/:id/inventory`, kept in `inventory.db`.
- Pushover notification channel. Priority follows severity; emergency alerts for `crit` are opt-in.
- Configurable history: a `history` block sets how long one-minute samples, hourly and daily rollups, check results,
  collector runs and logs are kept. Rollups now keep each hour's and day's min and max, so spikes survive.
  `GET /api/metrics` serves host metrics, monitor latency and lab hosts up over 24 h, 7 d, 30 d, 90 d or 1 y. The
  database moves to schema 6 on first start, and older releases refuse to open it: back up `keepwatch.db` before
  upgrading if you might roll back.
- Host metrics and monitor latency have a range picker (24h to 1y). Every range draws each point's min and max as a
  faint band, so spikes stay visible, and refreshes as new samples arrive.
- Cable modem collector with a Hitron (CODA) driver: channel power, SNR, error rates and provisioning, 24 h trends
  on the modem's host page, and findings for out-of-spec signal, rising errors, lost channels and failed
  provisioning. The modem sits between the internet and the router on the network map. When the modem can't be
  read, Settings says why, with a hint such as "is its status page turned off?". The demo lab has a modem too.
- Add Keepwatch to your phone's home screen: web app manifest, icons, full-screen layout clear of the notch, and an
  offline screen over HTTPS. The service worker only keeps the app's static files, never lab data, and after an
  upgrade open tabs show Update ready instead of switching under you.
- Actions on plain Linux hosts over SSH (`actions.ssh.hosts`): restart an allowlisted service, shrink the journal
  and restart a running container the agent reports. Plans and approvals work as for Proxmox guests, including from
  MCP. A timeout or lost connection leaves the host locked until read-only checks show it settled, or you release
  it. Sample sudoers files allow only the exact commands: one for services and the journal (upstream sudo or
  sudo-rs), one for containers (upstream sudo 1.9.10 or later). Each plan is bound to the address, port, user and host
  key it resolved to, and runs only with the key in `actions.ssh.identity_file` and the known_hosts file in
  `actions.ssh.known_hosts_file`. Planning on SSH hosts needs an owner password (from MCP too), and read-only checks
  are capped per host and overall.
- keepwatch-agent reports local interface names, addresses and MACs (from the OS, without running a command) and
  each container's Docker Compose project and service. Only those two labels are read; other labels stay out.
- Fleet map (Infrastructure → Fleet map): places, wiring, application groups and plans that collectors can't see.
  Reported hosts appear on their own; you place them in locations, set each device's uplink, add switches and other
  equipment, and group services into applications (by Compose project or by name). The Planned view shows future
  devices, moves and connections, and Compare & apply turns chosen ones into the current inventory. Every save is a
  numbered revision in a new `inventory.db`, with history, restore, undo, import and export. Edits need an owner
  password in live mode. Nothing on the map changes the lab. `fleet.inventory` can seed it from a YAML file.
- MCP tools for the fleet map: `inventory.list` and `plans.diff` read the inventory and its plan, and
  `inventory.propose` (off by default, HTTP only, needs an owner password) queues a whole new document for the owner
  to approve or dismiss under Fleet map → History. A proposal made from an older revision can't be approved.
- Fleet map discovery: `fleet.discovery` reads a JSON feed from a program of your own (network observations,
  services, apps). Unclaimed observations wait in the map's Inbox, to associate with a device, add or ignore, and two
  devices can be merged. `inventory.list` includes observations only when asked (`observations: true`).
- Fleet map Wyze details: `fleet.wyze` reads a JSON export of Wyze devices and joins it to LAN observations by MAC,
  so the inbox and inspector show their Wyze name, model, firmware, status and groups. Hidden after 20 minutes
  without a fresh export.
- Fleet map Development view: applications marked `development: true`, and running workloads such as preview builds
  from a JSON file a local program keeps up to date (`fleet.development`). Workloads over three minutes old are hidden.
- Fleet map Wi-Fi: the Deco collector reports each LAN client, and which Deco unit each Wi-Fi client is connected to,
  as fleet map observations. Claimed clients get a Wi-Fi link to their unit in Wiring. This adds one read per online
  Deco per run.
- TP-Link Deco collector: reads the mesh, LAN clients, WAN address and UPnP mappings over the Deco's local web
  API. Read-only.
- Mute a finding or a whole host, for 1, 7 or 30 days or until unmuted, with an optional note. Muted findings leave
  Needs you, the host count and notifications, stay listed under Muted, and come back when the mute ends. Mutes can
  also be set in `mutes` in the config. MCP `findings.list` lists them with `muted: true`. In live mode, muting from
  the UI needs an owner password. A host's **Needs you** panel offers **Mute** even when nothing is wrong, for planned
  maintenance.
- Daily security scans for configured Linux hosts, applications and running Docker images. Security shows
  known advisories, available APT upgrades, pending reboots and missed checks. New issues appear in Needs you.
- Security scans on Arch Linux and Arch-based hosts: host packages are checked against the Arch Security Team
  tracker with `arch-audit`, updates come from `checkupdates` with a private per-run database (root logins are
  refused for this check), and a replaced running kernel shows as a pending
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
  History is kept for at most 64 file systems per host.
- `keepwatch-agent` runs on macOS (Apple silicon and Intel): sockets from `lsof`, pf rules and the Application
  Firewall, errors and faults from the unified log, disks from `diskutil` or `smartctl`, and usage. Releases attach
  macOS binaries, and the agent README has a launchd daemon. As root, it only runs a tool from Homebrew or
  `/usr/local` when root controls its whole path, or when its path is set under `tools` in the agent config.
- Live browser demo on GitHub Pages, on a made-up lab.
- Configurable disk thresholds: `rules.disk` sets the free-space percentage for warn and critical, and optional free
  GB floors. Whichever trips first wins; the defaults (10% and 5% free) match the old behaviour. A GB floor is
  capped at half the filesystem, so small partitions are not always full.
- Check failure threshold: `rules.checks.down_after` calls a check down only after that many failed probes in a
  row, and an extra check can set its own. The default (1) matches the old behaviour. Down and flapping findings
  wait for it; daily uptime still counts every probe. A check that is down stays down across a restart.

### Changed

- HTTP collectors (Proxmox VE, Beszel, Synology DSM) say why a request failed: could not connect, refused, timed
  out, unreachable, host name not found, closed the connection, redirect, TLS handshake failed, cancelled or
  unexpected data, instead of a bare "request failed". On Bun 1.3 a closed port, an unknown host name and TLS to a
  plain HTTP port are all "could not connect"; newer Bun tells them apart.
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
- A Proxmox guest that Beszel also watches is judged on Beszel's disk figure, the one it shows.
- A NAS volume that is only full says how much is free ("volume1 12 GB free") instead of "volume1 failing".
- keepwatch-agent disk usage follows `rules.disk` too, on agent-only hosts and where the agent fills in a guest's disk.
- The lab's hosts-up history counts the same hosts as the overview, NAS, router and agent-only hosts included.
- `keepwatch-agent` binaries no longer read `.env` or `bunfig.toml` from the directory they start in. As root, the
  agent reads its config and `token_file` only from files root controls, and the token file must be mode 0600. It
  checks the open file it reads, not just the path, and on macOS refuses files and tools on a volume that ignores
  ownership.
- **Upgrading a Linux root install of `keepwatch-agent`:** as root it no longer reads `./keepwatch-agent.yaml`, so a
  unit that relied on `WorkingDirectory=` (such as `/opt/keepwatch`) restarts into "Set KEEPWATCH_URL". Before you
  restart it, move the config to `/etc/keepwatch/agent.yaml` (or set `KEEPWATCH_AGENT_CONFIG` in the unit to its
  absolute path), make sure root owns it and the directories above it and only root can write them, and make
  `token_file` an absolute path to a file owned by `root:root` with mode 0600. The agent README has the commands.
- Flapping counts confirmed up/down changes saved with their exact time, not per-minute samples.
  The new `check_status` table starts empty, so for the first 24 h after upgrading flapping has no history and
  can't fire.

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
