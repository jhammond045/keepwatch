# keepwatch-agent

A small read-only agent for Linux and macOS hosts. It shows Keepwatch what Proxmox and Beszel can't see. Every interval
(60 s by default) it reads the host and pushes one report to `POST /api/agent/report` on the Keepwatch server.

## What it reads

On Linux:

| Source | Command | What is sent |
| --- | --- | --- |
| Usage | reads `/proc/stat`, `/proc/meminfo`, `/proc/loadavg`, `/proc/uptime`, `/proc/self/mounts`; `stat -c '%F %n' -- <mounts>`, `df -P -k -- <mounts>` | CPU % since the last report, memory, load, uptime, used and total bytes per local file system |
| Containers | `docker ps --all --format <fixed template>` | id, name, image, state, published ports, Compose project and service names |
| Listening sockets | `ss -Htulnp`, `ss -Htn state established` | protocol, port, process name, loopback only, peer addresses |
| Host firewall | `nft -j list ruleset`, else `iptables-save -t filter` | rule summaries for input, forward and output, without comments |
| Journal | `journalctl --priority=warning --since … --output-fields=…` | the last 200 warnings and errors, 500 characters each |
| Disks | `smartctl --scan --json`, `smartctl --json --all -n standby` | model, size, health, reallocated and pending sectors, temperature, hours |

On macOS (Apple silicon and Intel), the same report from macOS tools:

| Source | Command | What is sent |
| --- | --- | --- |
| Usage | CPU times from the kernel (`os.cpus()`), `sysctl hw.ncpu hw.memsize vm.loadavg kern.boottime`, `vm_stat`, `mount`, `df -P -k -- <mounts>` | as on Linux; memory in use counts app memory, wired and compressed, like Activity Monitor |
| Containers | `docker ps` with the same template (Docker Desktop's CLI) | as on Linux |
| Listening sockets | `lsof -nP +c 0 -iTCP -sTCP:LISTEN -iUDP -F cPn`, `lsof -nP -iTCP -sTCP:ESTABLISHED -F n` | as on Linux |
| Host firewall | `pfctl -s info`, then `pfctl -s rules` if pf is on; `socketfilterfw --getglobalstate`, `--getstealthmode` | pf pass and block rules without labels, and the Application Firewall state as one inbound rule |
| Log | `log show --start … --predicate 'messageType == error OR messageType == fault' --style ndjson` | the last 200 errors and faults from at most the last two minutes, 500 characters each |
| Disks | `smartctl` as on Linux when installed, else `diskutil list -plist physical`, `diskutil info -plist` | model, size, SMART status |

On both platforms the agent reads local interface names, IP addresses and available MAC addresses with
`os.networkInterfaces()`. It skips loopback and Linux veth pairs and sends at most 64 addresses.
Docker labels are restricted to `com.docker.compose.project` and `com.docker.compose.service` (and, with
`inventory.compose_dirs`, `com.docker.compose.project.working_dir`).

It never sends environment variables, command lines, other container labels or mounts, firewall rule comments, disk serial
numbers, or secret values. The docker template only asks for the listed fields. journald only returns the time,
message, priority and unit. Journal messages are masked with the server's rules (values after `password=`, `token:`,
JSON keys like `"secret": …`, `Bearer …`), plus any `Authorization` value in full and `user:pass@` in URLs. Each tool
is taken from `/usr/bin`, `/usr/sbin`, `/bin` or `/sbin` (never `PATH`) and runs with a 10 s deadline (then SIGTERM,
SIGKILL 2 s later), a 4 MB output cap and an environment of only `PATH`, `LANG` and `LC_ALL`. A report stays under the
server's 256 KB cap; the oldest journal lines are dropped first. A missing tool or a failed command is listed under
`skipped` with a short reason, and so is a tool that cannot be started or a source that fails. The other sources are
still sent.

Usage reads only the five `/proc` files listed, and stops after the first 1 MB of each. `stat` and `df` only get local
disk file systems (ext4, xfs, btrfs, zfs, vfat and the like), so tmpfs, overlay, squashfs, network and pseudo file
systems are never read. File bind mounts such as `/etc/hosts` are not file systems and are left out: `stat` tells them
apart. Both run as commands under the deadline, so a stalled mount (a hung FUSE disk) can't stall the agent: that
round's report goes out without file systems. Only one `stat` or `df` runs at a time: a child stuck in disk I/O can
outlive SIGKILL, so until it has really exited, each report leaves file systems out and lists `metrics` under
`skipped` (`file system probe still running`) instead of starting another. A full disk counts as 100% even when `df` shows negative space left. A
value too large for the report is left out and the rest is sent. The first report samples CPU over one second.

Usage is the whole host's, not a container's: `/proc` is not cgroup-aware, so in a container the agent still reports
the host's CPU and memory, and only sees the file systems mounted into it. Install the agent natively on the host
(below) rather than in a container.

On macOS, `df` gets `/` and external disks only. The system volumes share the startup disk, so `/` shows the whole
APFS container (its size minus what is still free). From the unified log it keeps the time, type, subsystem (or the
process file name, never its path) and message, masked like journal lines. macOS logs hundreds of errors a minute, so
it reads at most the last two minutes. Three tools come from extra directories, on macOS only and each for itself:
`socketfilterfw` from `/usr/libexec/ApplicationFirewall`, `smartctl` from Homebrew's `/opt/homebrew/bin` or
`/usr/local/bin` (where its formula installs it), then `/opt/homebrew/sbin` or `/usr/local/sbin`, and `docker` from
`/usr/local/bin`. Homebrew and `/usr/local` often belong to a user, and whoever can write there could
make root run anything. So as root the agent resolves such a tool's path itself, one name at a time, and only uses it
when root owns the file, every directory on the way and every symlink it follows, none of the files or directories
is writable by group or others, none of them has an ACL entry that allows anything (`ls -le` shows them; `deny`
entries are fine), and none is on a volume mounted with ownership ignored ("Ignore ownership on this volume",
`noowners` in `mount`), where every file looks like root's. It reads the volume flags from `/sbin/mount`; if that
fails, nothing outside the system directories passes. It then runs the real path it checked, never the name again. Otherwise that source is skipped with
`not root-owned`. Run as a user, it uses them as found. To use a tool from somewhere else, set its
absolute path in the config. As root, that path must pass the same check:

```yaml
tools:                                  # macOS only: smartctl, docker, socketfilterfw
  smartctl: /Library/Keepwatch/smartctl
```

The fixed system directories (`/usr/bin`, `/usr/sbin`, `/bin`, `/sbin`, and `/usr/libexec/ApplicationFirewall` for
the firewall tool) are trusted without this check. That assumes only root can change them: on macOS, System Integrity
Protection guards them (keep it on); on Linux, the distribution's packages own them.

As root, the Docker source usually stays empty on a Mac. Docker Desktop installs `/usr/local/bin/docker` as a link into
`/Applications/Docker.app`, and `/Applications` is writable by the admin group, so the check fails. Containers then
show as skipped with `not root-owned`. Root gets them only when the whole path is root's, for example a copy of the
CLI in a root-owned directory set under `tools`, or when the agent runs as the user (see the launchd daemon below).

Run `keepwatch-agent --print` to see exactly what it would send. It prints one report and sends nothing.

## Set up

[`contrib/agent/install-agent.sh`](../../contrib/agent/) does steps 2 and 3 and installs the unit or launchd daemon
below, on this machine or over ssh, and keeps a host's config and token when you run it again to update. By hand:

1. On the Keepwatch server, set `collectors.keepwatch_agent.tokens_file` in `keepwatch.yaml` (not the MCP tokens
   file). Then make a token for the host, named with the exact host id Keepwatch shows for it, such as
   `pve:qemu:122` for a Proxmox guest. Keepwatch never matches by name or IP: a token for an id it doesn't show
   adds a new device.

   ```sh
   bun apps/server/src/cli.ts agent-token add pve:qemu:122   # prints the token once
   bun apps/server/src/cli.ts agent-token list
   bun apps/server/src/cli.ts agent-token revoke pve:qemu:122
   ```

2. On the host, build the single-file binary and install it (or run `bun apps/agent/src/index.ts` with Bun):

   ```sh
   bun build apps/agent/src/index.ts --compile --minify \
     --no-compile-autoload-dotenv --no-compile-autoload-bunfig --outfile dist/keepwatch-agent
   sudo install -m 0755 dist/keepwatch-agent /usr/local/bin/keepwatch-agent
   ```

   Keep both `--no-compile-autoload` flags: without them the binary reads `.env` and `bunfig.toml` from the working
   directory it starts in, and a `bunfig.toml` there can run any code. The release binaries are built with them. To
   run from source as root, do the same by hand: start it from a directory only root can change (such as `/`), from
   a checkout only root can change, with `bun --no-env-file --config=/dev/null apps/agent/src/index.ts`.

   Releases attach binaries for Linux (x64, arm64) and macOS (`keepwatch-agent-darwin-arm64`, `-darwin-x64`). To
   build for a Mac from another machine, add `--target=bun-darwin-arm64` (or `bun-darwin-x64`). A binary downloaded
   with a browser is quarantined by macOS: clear that with `xattr -d com.apple.quarantine keepwatch-agent`. On a Mac
   that runs it as root, install it in `/Library/Keepwatch` instead (see the launchd daemon below).

3. Configure it in `/etc/keepwatch/agent.yaml` (mode 0644) and the token in its own mode-0600 file:

   ```yaml
   url: https://keepwatch.example.test   # the Keepwatch server
   host_id: pve:qemu:122                 # the exact host id the token was made for
   token_file: /etc/keepwatch/agent.token
   interval: 60s                         # 10s to 24h
   ```

   Env works too and wins over the file: `KEEPWATCH_URL`, `KEEPWATCH_HOST_ID`, `KEEPWATCH_AGENT_TOKEN`, and
   `KEEPWATCH_AGENT_CONFIG` for the file path (default `./keepwatch-agent.yaml`). Use HTTPS or a private network
   such as a tailnet: the token travels in the `Authorization` header.

   As root (the units below), the agent never reads a config from the working directory, `--print` included. It reads
   `KEEPWATCH_AGENT_CONFIG`, which must be an absolute path, else `/etc/keepwatch/agent.yaml`. That file must be owned
   by root and not writable by group or others, and so must every directory above it and any symlink on the way
   (`/etc` on macOS is one; there, none may have an ACL that allows anything either). Otherwise the agent stops with
   an error rather than read it: the config picks the tools root runs. `token_file` must pass the same check, be an
   absolute path and be readable only by root (mode 0600), or the agent stops rather than read or send it. On macOS
   neither may be on a volume that ignores ownership. Each file is then read through one open descriptor, without
   following a symlink, and that descriptor must still show a regular file with the same owner and mode.

   ```sh
   sudo install -d -m 0755 -o root /etc/keepwatch
   sudo install -m 0644 -o root agent.yaml /etc/keepwatch/agent.yaml
   sudo install -m 0600 -o root agent.token /etc/keepwatch/agent.token
   ```

   As root the agent trusts its environment, which it can't check: env wins over the file, and `KEEPWATCH_URL`
   decides where every report, and the bearer token with it, is sent. So whatever starts it must own that
   environment: the systemd unit or launchd plist (root-owned, as below), with any drop-in or `EnvironmentFile`
   writable only by root. Don't start the root agent from a shell profile, script or wrapper a user can change.

### Upgrading a root install from 0.1.0

Before this release the agent read `./keepwatch-agent.yaml` from its working directory, as root too. Now, as root,
it never does: a unit with `WorkingDirectory=/opt/keepwatch` and the config in `/opt/keepwatch/keepwatch-agent.yaml`
restarts into "Set KEEPWATCH_URL", and a `token_file` that is relative, or readable by others, stops it too. Before
you restart it on the new binary:

1. Move the config to `/etc/keepwatch/agent.yaml`, or keep it where it is and set `KEEPWATCH_AGENT_CONFIG` in the
   unit to its absolute path. Either way root must own the file and every directory above it, and only root may write
   them (`/opt/keepwatch` included, if it stays there).
2. Make `token_file` in it an absolute path, to a file owned by `root:root` with mode 0600.
3. Then reload and restart, and check the log.

```sh
sudo install -d -m 0755 -o root -g root /etc/keepwatch
sudo install -m 0644 -o root -g root /opt/keepwatch/keepwatch-agent.yaml /etc/keepwatch/agent.yaml
sudo install -m 0600 -o root -g root /opt/keepwatch/agent.token /etc/keepwatch/agent.token
sudoedit /etc/keepwatch/agent.yaml   # token_file: /etc/keepwatch/agent.token (an absolute path)
sudo systemctl edit --full keepwatch-agent   # Environment=KEEPWATCH_AGENT_CONFIG=/etc/keepwatch/agent.yaml
sudo systemctl daemon-reload && sudo systemctl restart keepwatch-agent
journalctl -u keepwatch-agent -n 20
```

The unit below already sets `KEEPWATCH_AGENT_CONFIG=/etc/keepwatch/agent.yaml`. An install that sets everything in
the unit's environment (`KEEPWATCH_URL`, `KEEPWATCH_HOST_ID`, `KEEPWATCH_AGENT_TOKEN`) needs no change.

## systemd unit

`nft`, `iptables-save`, `smartctl` and other users' process names need root. Docker access is root-equivalent too.
The unit runs as root but read-only: it can't write to the file system, gain privileges or load kernel modules.
Drop sources you don't want by leaving their tool off the host. Each one is skipped on its own.

```ini
# /etc/systemd/system/keepwatch-agent.service
[Unit]
Description=Keepwatch agent (read-only host report)
After=network-online.target docker.service
Wants=network-online.target

[Service]
Environment=KEEPWATCH_AGENT_CONFIG=/etc/keepwatch/agent.yaml
ExecStart=/usr/local/bin/keepwatch-agent
Restart=on-failure
RestartSec=30
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=read-only
PrivateTmp=yes
ProtectKernelModules=yes
ProtectKernelTunables=yes
ProtectControlGroups=yes
RestrictSUIDSGID=yes
LockPersonality=yes
MemoryMax=128M

[Install]
WantedBy=multi-user.target
```

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now keepwatch-agent
journalctl -u keepwatch-agent -f
```

## launchd daemon (macOS)

`pfctl` and other users' sockets need root, so the daemon runs as root. launchd has no read-only sandbox like the
systemd unit: the agent itself only runs the commands listed above. To skip pf and see only one user's sockets, add
a `UserName` key with that user. As root, Docker Desktop's containers usually don't show (see above): its `docker`
must pass the root check, and then "Allow the default Docker socket to be used" must be on in Docker Desktop's
advanced settings. With `UserName` set, the agent finds Docker Desktop's CLI as that user.

Root runs the binary, so keep it where only root can change it: `/Library/Keepwatch`, not `/usr/local/bin`, which
Homebrew may own on Intel Macs.

```sh
sudo install -d -m 0755 -o root -g wheel /Library/Keepwatch
sudo install -m 0755 -o root -g wheel keepwatch-agent /Library/Keepwatch/keepwatch-agent
```

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!-- /Library/LaunchDaemons/keepwatch-agent.plist -->
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>keepwatch-agent</string>
  <key>ProgramArguments</key>
  <array>
    <string>/Library/Keepwatch/keepwatch-agent</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>KEEPWATCH_AGENT_CONFIG</key>
    <string>/etc/keepwatch/agent.yaml</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>30</integer>
  <key>ProcessType</key>
  <string>Background</string>
  <key>LowPriorityIO</key>
  <true/>
  <key>StandardErrorPath</key>
  <string>/var/log/keepwatch-agent.log</string>
</dict>
</plist>
```

```sh
sudo install -m 0644 -o root -g wheel keepwatch-agent.plist /Library/LaunchDaemons/keepwatch-agent.plist
sudo launchctl bootstrap system /Library/LaunchDaemons/keepwatch-agent.plist
sudo launchctl print system/keepwatch-agent | head
tail -f /var/log/keepwatch-agent.log
```

To stop it: `sudo launchctl bootout system/keepwatch-agent`.

## Inventory (opt-in)

The agent can also tell Keepwatch which systemd units a host runs and where code lives on it, so Keepwatch can tie
an app's units, containers and folders to its source. It is off unless the config has an `inventory` block:

```yaml
inventory:
  units: true          # systemd services and timers (Linux)
  user_units: lingering  # as root: also every lingering user's units (or a list: [dev, deploy]); default false
  compose_dirs: true   # each Compose project's folder
  locations:
    roots: [~/src, /srv/apps, /www]   # where code lives on this host
```

| Part | Command | What is sent |
| --- | --- | --- |
| Units | `systemctl list-units --all --type=service,timer`, then `systemctl show --property=Id,ActiveState,SubState,UnitFileState,WorkingDirectory,ExecStart,Triggers` | name, system or user (and whose), state, enabled state, `WorkingDirectory`, the program path of the first `ExecStart` (never its arguments), a timer's target unit |
| User units (`user_units`, root) | the same two, as `systemctl --machine=<user>@ --user …` | the same, per user, and which users were read |
| Compose folders | the docker template above plus one label, `com.docker.compose.project.working_dir` | each container's Compose project folder |
| Locations | reads folders under the roots; in each git repo `git symbolic-ref`, `git log -1`, `git rev-list --max-parents=0 HEAD`, `git config --get-regexp ^remote\..*\.url$`, `git status --porcelain -uno` | path, scan root, root commit, canonical remote (`host/owner/name`), branch, last commit time, a dirty flag; for a folder with a `.keepwatch-app` file, the app id in it |

It never sends file contents, environment variables, command lines, other labels, remote URLs (only the
`host/owner/name` part, so credentials in a URL never leave the host) or untracked file names. Units skip the
plumbing every machine has (`systemd-*`, `getty@`, `user@` and the like), units that are neither active nor enabled
and have no working directory, and desktop autostart entries. As a user, the agent reads the system's units and its
own (`systemctl --user`, with `XDG_RUNTIME_DIR` set to that user's runtime folder); as root, system units only,
unless `user_units` is set.

### User units

Many apps run as systemd **user** units of a lingering user (`loginctl enable-linger dev`), which a root agent
doesn't see by default. `user_units` adds them:

- `false` (the default): system units only.
- `lingering`: every user with a file in `/var/lib/systemd/linger/`, except root.
- a list of login names, such as `[dev, deploy]` (lower-case letters, digits, `_` and `-`, up to 32 characters).

Root's own user units (`root`, or any user with uid 0) are read only when the list names that user: `lingering` leaves
root out even when root lingers, since root's services belong in system units.

For each user, the root agent checks that `/etc/passwd` lists them and that their manager runs (`/run/user/<uid>`
is a folder they own), then runs `systemctl --machine=<user>@ --user list-units …` and `show …` with the same
properties as for system units: `systemctl` from `/usr/bin`, the same minimal environment, never the user's own. A
user passwd doesn't list, or whose manager isn't running, is skipped and counted under `skipped`. At most 32 users,
100 units per user and 400 units in all (system units first) are sent; a user whose units were cut isn't reported as
read in full. Each user unit carries `user`, and the inventory lists the users it read (`unitUsers`), so Keepwatch
knows a user unit that isn't there is missing rather than unknown. As a user, the agent reads its own user units
whatever `user_units` says (it can't read anyone else's). On macOS it does nothing.

**Set `roots` for each host.** Folder names vary: `~/Documents/workspace`, `/opt/<company>`, `/www`, a T3 Code
projects folder. When `locations: true` or `roots` is left out, these are used:

- Linux: `~/src`, `~/code`, `~/projects`, `/opt`, `/srv`, `/www`
- macOS: `~/Developer`, `~/Projects`, `~/src`, `~/code`

`~` is the agent user's home (root's, for a root agent: list users' folders by their full path). A root that
doesn't exist is skipped. Each root is walked two levels down. A git repo (a `.git` folder or file) or a folder with a
`.keepwatch-app` file is a location, and the walk doesn't go inside it. Hidden folders, `node_modules`, `vendor`,
`target`, `dist`, `build`, symlinks and folders on another file system than the root are skipped. A scan stops at
500 locations or after 30 s and then says it is truncated. The Keepwatch host page (**Code** tab) shows what was
found, so you can check the roots.

A `.keepwatch-app` file holds one Keepwatch app id (letters, digits and `._:@/-`). Use it for a deploy or data
folder that isn't a git repo, so Keepwatch can follow it when it moves.

Git can start programs a repo's config names (filters, an fsmonitor), so the agent runs git only as the owner of the
repo's `.git`: as itself for its own repos, and as root on Linux through `setpriv --reuid=<owner> --regid=<gid>
--clear-groups --reset-env`, where `<gid>` is the owner's primary group from `/etc/passwd`, so a repo can't make root
run anything its owner couldn't. An owner `/etc/passwd` doesn't list (a directory-service user) gets no git details.
`git status`, the one read that can run a repo's filters, never runs as root: a root agent's root-owned repos get
`dirty: null` (not checked) and every other git field. A repo of another user, as a non-root agent or as root on
macOS, is still listed but without git details (`skipped` says how many). Git always runs with
`--no-optional-locks -c core.fsmonitor=false -c core.untrackedCache=false`, from `/usr/bin` like every other tool,
four at a time.

The walk opens each folder without following a symlink and checks it is the folder it saw (same device and inode)
before reading it, reads at most 2000 entries of one folder and the first 256 bytes of a `.keepwatch-app` file (which
must be a regular file, not a symlink), and checks the 30 s budget between entries. A path over 512 characters or with
a control character is left out (`skipped` counts them) rather than sent. When a report has to trim the inventory to
fit, the trimmed inventory is marked truncated and hashed as sent.

The agent scans in the background every 10 minutes and sends the result with its next report. When nothing changed
since the server last took it, it sends only the scan time and a hash; once an hour, or when the server answers
`keepwatch-inventory: resend` (it doesn't know the hash, e.g. after its database was reset), it sends it all.
`--print` and `--once` scan first and include it.

## On the server

The server checks the bearer token against `collectors.keepwatch_agent.tokens_file` (names and SHA-256 hashes only;
an MCP token never works here, nor an agent token for MCP). A report must be for the token's own host, and only
describes that host: its services, disks and logs attach to it, its inbound rules point at it, its outbound rules
start from it, a rule naming another host is dropped, and every map edge it adds has it as one end.

Each host may send one report per half the server's `interval`, one at a time, and the server takes at most 8 at
once. A report must be JSON, at most 256 KB, and fully sent within 10 s. Log lines more than 5 minutes ahead or
older than 24 hours are dropped, their source is always `agent/<unit>`, and each host keeps at most its newest
5 000 lines. Keepwatch keeps the latest report per host in memory (at most 256 hosts) and maps it to services
(containers and listening daemons), host firewall rules, logs, SMART disks, usage, and map edges from peers it
already knows (any host Keepwatch shows). Usage only fills what another collector lacks: the root file system is the
host's disk and the others show as pools. Its history is kept under its own id, so it never mixes with Proxmox or
Beszel history for the same host. A host goes `unknown` after three missed intervals and is dropped after ten, or
as soon as its token is revoked.

Inventories are kept apart from reports, in `inventory.db` in the data dir, so they survive a restart: the latest one
per host, dropped after 30 days without a report. A hash-only inventory just confirms the stored one.

## Hosts that can't reach Keepwatch

The agent pushes. For hosts that should reach only the report endpoint, put the
[agent-only ingest front door](../../contrib/ingest/) in front of Keepwatch and point `url` at it. For hosts that may
not open connections to the Keepwatch host at all, the Keepwatch host can [pull their report over
SSH](../../contrib/pull/) instead (`keepwatch-agent --print` behind a forced command) and post it with their token.
See [security.md](../../docs/security.md#agents-on-another-network).

## Develop

```sh
bun test apps/agent
bunx tsc -p apps/agent/tsconfig.json
```

Tests use invented command output (Linux and macOS), invented `/proc` files and a fake runner. They never read the
real host's firewall, journal, disks or `/proc`.
