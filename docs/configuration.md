# Configuration

Keepwatch reads one YAML file. It looks for `./keepwatch.yaml`, or the path in `KEEPWATCH_CONFIG`. With no file it
starts in demo mode with all defaults. Start from [`keepwatch.example.yaml`](../keepwatch.example.yaml).

The file is checked at start (`apps/server/src/config.ts`). An invalid file stops the server and names the bad keys.
Restart Keepwatch after you edit it.

Value types used below:

- **duration**: a number and a unit, `s`, `m`, `h` or `d`, from 1 s to 1 d. Examples: `30s`, `10m`, `1h`.
- **retention**: a whole number and a unit, `h`, `d`, `w` or `y` (365 days). Examples: `48h`, `90d`, `6w`, `2y`.
- **path**: a file or directory path. `~/` expands to your home directory. Relative paths resolve from the working
  directory of the process.
- **secret ref**: a path to a file that holds the secret, or `env:NAME` to read an environment variable. Secret values
  never go in the YAML.
- **url**: `http://` or `https://`, with no user name or password in it. Collector URLs also take no query or `#`.

## Top level

| Key | Type | Default | What |
| --- | --- | --- | --- |
| `mode` | `demo` or `live` | `demo` | `demo` runs on the built-in synthetic lab and never contacts anything. `live` uses the collectors below. |

## `server`

| Key | Type | Default | What |
| --- | --- | --- | --- |
| `server.host` | IP or host name | `127.0.0.1` | Address to bind. Anything other than loopback needs `auth.password_hash_file`. |
| `server.port` | 1–65535 | `8762` | Port for the API, web UI and HTTP MCP. |
| `server.data_dir` | path | `./data` | SQLite databases and history. Demo mode uses `<data_dir>/demo`. |
| `server.public_url` | url | none | Where you open Keepwatch. Notification links point here. |
| `server.trusted_proxies` | list of IPs | `[]` | Reverse proxies on other machines whose HTTPS requests are accepted (a proxy on this machine is trusted already). Needs an owner password. |
| `server.allowed_hosts` | list of names | `[]` | Host names those proxies may forward, for example `keepwatch.example.test`. |

## `auth`

| Key | Type | Default | What |
| --- | --- | --- | --- |
| `auth.password_hash_file` | path | none | Owner password hash, written by `cli.ts set-password`. Mode must be 0600. Setting it turns on owner login. |

## `lab`

| Key | Type | Default | What |
| --- | --- | --- | --- |
| `lab.name` | text | `Home lab` | Shown in the UI. |
| `lab.timezone` | IANA zone | `UTC` | Where a day starts for uptime check days (and their retention), schedules and quiet hours, for example `Pacific/Auckland`. Daily metric rollups always cover UTC days. |

## `collectors`

Every collector has `enabled` (default `false`, except `checks`). Security runs daily. Other collectors accept an `interval`. When `enabled: true`, the keys
marked *required* must be set. See [collectors.md](collectors.md) for what each one needs on the other side.

### `collectors.security`

See [Daily security scans](security-scans.md) for installation and coverage. Checks run every 24 hours.
Arch-based hosts are detected automatically and need no extra keys. See
[Arch Linux hosts](security-scans.md#arch-linux-hosts).

| Key | Type | Default | What |
| --- | --- | --- | --- |
| `enabled` | bool | `false` | Run checks in live mode. |
| `hosts` | list | *required when enabled* | Up to 32 unique hosts and SSH destinations. |
| `hosts[].host_id` | text | *required* | Exact Keepwatch host ID for the findings. |
| `hosts[].ssh` | text | local | SSH alias, address or `user@host`. Only one host may be local. |
| `hosts[].docker` | bool or `socket` | `true` | Check running Docker images directly, skip Docker, or use the isolated image helper. |
| `hosts[].apps` | list | empty | Up to 32 named checks, each with a unique `name` and absolute `path` on that host. |
| `hosts[].app_roots` | paths | empty | Up to 16 parent directories for discovery of running projects. Local Linux hosts only. |
| `hosts[].audit.helper` | bool | `false` | Run Lynis and Docker Bench through the [hardening helper](security-scans.md#hardening-and-exposure-checks). |
| `hosts[].audit.addresses` | list | empty | Up to 4 IP addresses of this host that the Keepwatch server scans with nmap. No hostnames or ranges. |
| `hosts[].audit.web` | bool | `true` | Run safe Nuclei templates against the web ports nmap finds. |

### `collectors.proxmox`

| Key | Type | Default | What |
| --- | --- | --- | --- |
| `enabled` | bool | `false` | |
| `url` | url | *required* | Proxmox VE API, for example `https://pve.example.test:8006`. |
| `token_file` | secret ref | *required* | `USER@REALM!TOKENID=SECRET`. |
| `insecure_tls` | bool | `false` | Skip TLS checks for this host only (self-signed certificates). |
| `interval` | duration | `30s` | |
| `firewall` | bool | `true` | Read cluster, node and guest firewall rules and 24 h drop counts. |
| `logs` | bool | `true` | Read node syslog and the task log into Logs. |

### `collectors.beszel`

| Key | Type | Default | What |
| --- | --- | --- | --- |
| `enabled` | bool | `false` | |
| `url` | url | *required* | Beszel hub. |
| `credentials_file` | secret ref | *required* | JSON `{"email": "...", "password": "..."}`. |
| `interval` | duration | `60s` | |

### `collectors.nginx`

Set exactly one of `conf_dir` or `ssh`.

| Key | Type | Default | What |
| --- | --- | --- | --- |
| `enabled` | bool | `false` | |
| `conf_dir` | path | none | Local directory of nginx site files. |
| `ssh.host` | host name or IP | none | Read the files on another host over SSH. |
| `ssh.user` | user name | none | SSH user. |
| `ssh.paths` | list of absolute paths | none | Files or directories to read. |
| `host` | text | `ssh.host` | Host id, name or IP that runs nginx, for the network map. |
| `interval` | duration | `10m` | |

### `collectors.synology`

| Key | Type | Default | What |
| --- | --- | --- | --- |
| `enabled` | bool | `false` | |
| `url` | url | *required* | DSM, for example `https://nas.example.test:5001`. |
| `credentials_file` | secret ref | *required* | JSON `{"username": "...", "password": "..."}`. |
| `insecure_tls` | bool | `false` | Skip TLS checks for this host only. |
| `interval` | duration | `5m` | |

### `collectors.asus`

| Key | Type | Default | What |
| --- | --- | --- | --- |
| `enabled` | bool | `false` | |
| `url` | url | *required* | Router admin page, for example `https://router.example.test:8443`. |
| `credentials_file` | secret ref | *required* | JSON `{"username": "...", "password": "..."}`. |
| `insecure_tls` | bool | `false` | Skip TLS checks for this host only. |
| `upnp` | bool | `true` | Also read UPnP mappings over the LAN (no login). |
| `interval` | duration | `10m` | |

### `collectors.modem`

| Key | Type | Default | What |
| --- | --- | --- | --- |
| `enabled` | bool | `false` | |
| `kind` | `hitron` | `hitron` | Modem driver. |
| `url` | url | *required* | Modem status page, usually `http://192.168.100.1`. |
| `interval` | duration | `5m` | |

### `collectors.tplink`

| Key | Type | Default | What |
| --- | --- | --- | --- |
| `enabled` | bool | `false` | |
| `url` | url | *required* | The main Deco, for example `http://192.0.2.1`. |
| `credentials_file` | secret ref | *required* | JSON `{"password": "..."}` (`username` is optional, default `admin`). |
| `model` | `deco` | `deco` | Which web API the router speaks. |
| `insecure_tls` | bool | `false` | Skip TLS checks for this host only. |
| `upnp` | bool | `true` | Also read UPnP mappings over the LAN (no login). |
| `interval` | duration | `10m` | |

### `collectors.probe`

| Key | Type | Default | What |
| --- | --- | --- | --- |
| `enabled` | bool | `false` | |
| `url` | url | *required* | Your outside probe Worker. |
| `secret_file` | secret ref | *required* | The Worker's `PROBE_SECRET`. |
| `interval` | duration | `1h` | |

### `collectors.agents`

Reads AI agent activity and scheduled jobs on the machine Keepwatch runs on.

| Key | Type | Default | What |
| --- | --- | --- | --- |
| `enabled` | bool | `false` | |
| `sources` | list of `{kind, path}` | `[]` | `kind` is `claude-code`, `codex`, `systemd-user-timers` or `crontab`. `path` is the log directory for `claude-code` and `codex`. |
| `secret_dirs` | list of paths | `[]` | Directories of env-style secret files. Keepwatch lists names only, never values. |
| `interval` | duration | `2m` | |

### `collectors.keepwatch_agent`

Accepts reports from [keepwatch-agent](../apps/agent/README.md) at `POST /api/agent/report`. Live mode only.

| Key | Type | Default | What |
| --- | --- | --- | --- |
| `enabled` | bool | `false` | When off, the report route answers 404. |
| `tokens_file` | path | *required* | Hashed per-host agent tokens, managed with `cli.ts agent-token`. |
| `interval` | duration | `30s` | How often Keepwatch reads the latest reports. Set the agents to the same or a longer interval. |
| `listen` | `{ host, port }` | none | A second listener (for example a LAN address) that serves only `POST /api/agent/report`, for hosts that can't reach the main address. Everything else on it answers 404. |

What an agent reports about units and code is set in the agent's own config (`inventory:`, including `user_units`
for systemd user units of other users); see [keepwatch-agent](../apps/agent/README.md#inventory-opt-in).

### `collectors.checks`

Uptime checks. Every app URL is checked without extra config.

| Key | Type | Default | What |
| --- | --- | --- | --- |
| `enabled` | bool | `true` | |
| `interval` | duration | `60s` | |
| `extra` | list | `[]` | Extra targets: `{name, kind, target, hostId?, down_after?}`. `kind` is `http`, `tcp` or `ping`. `down_after` overrides `rules.checks.down_after` for that check. |

## `rules`

When statuses and findings call a disk full (`rules.disk`) or an uptime check down (`rules.checks`).

### `rules.disk`

When a host disk, Proxmox storage pool or NAS volume counts as full. A status trips on whichever floor it crosses
first: the free percentage or, if set, free GB. "Under" is strict: 45 GB free of 100 GB does not trip a 45% floor.
Host status, pool and volume colours and Needs you findings all use these. When a GB floor trips, the finding says how
much is free ("12 GB free", "640 MB free"); otherwise it says how full ("96% full").

The GB floors never ask for more than half of a filesystem free. On a small partition (a 128 MB EFI system partition,
a 16 GB boot disk) the larger floor counts as half its size and the other shrinks in proportion, so it is not always
full and warn still comes before critical. With `warn_free_gb: 20` and `crit_free_gb: 5`, a 16 GB disk warns under
8 GB free and is critical under 2 GB.

A Proxmox guest that Beszel also watches shows Beszel's disk figure, and its disk status is judged on that figure. A
stopped or paused guest stays down. On a NAS, "volume1 failing" means DSM reports the volume or its pool as failing;
a healthy volume that is only full says how much is free. keepwatch-agent's disk and file systems are judged the same
way, and so is a disk figure the agent fills in for a guest Proxmox has none for.

| Key | Type | Default | What |
| --- | --- | --- | --- |
| `warn_free_pct` | number | `10` | Warn when free space is under this percentage. |
| `crit_free_pct` | number | `5` | Critical when free space is under this percentage. At most `warn_free_pct`. |
| `warn_free_gb` | number | off | Also warn when free space is under this many GB (1 GB = 1024³ bytes, as the UI shows it). |
| `crit_free_gb` | number | off | Also critical when free space is under this many GB. At most `warn_free_gb`. |

Sources that report only a percentage (some Beszel systems) use the percentage floors.

### `rules.checks`

When an uptime check counts as down. With `down_after: 3`, one or two failed probes in a row leave the check as it
was; the third makes it down, and the next successful probe makes it up. The status on Uptime, the down finding and
the flapping finding ("12 up/down changes in 24 h") all use this confirmed status, so a link that drops one probe now
and then stays quiet. Once down, a check stays down until a probe succeeds.

| Key | Type | Default | What |
| --- | --- | --- | --- |
| `down_after` | 1–60 | `1` | Failed probes in a row before a check is down. `1` reports every failure. |

An extra check can set its own `down_after` (see `collectors.checks`). The wait is in probes, so with a 60 s interval
`down_after: 3` reports an outage after about three minutes.

What counts each failure, and what waits:

- **Daily bars and 30-day uptime** count every probe, failed or not, whatever `down_after` says.
- **Latency charts** keep one sample per minute, the last probe in it.
- **Flapping** counts confirmed changes between up and down, each saved with its exact time, so several probes in a
  minute are never merged.

**Restarts.** Keepwatch saves each check's confirmed status. After a restart a check that was down is still down,
and a failed probe keeps it down at once, so an ongoing outage is not resolved and notified again. A check that was
up needs `down_after` failures in a row again. The count of failures in a row starts from zero.

**Changing `down_after`.** The new value applies from the next probe. A check that is already down stays down until a
probe succeeds. Changes saved before stay as they were, so the flapping count can reflect the old value for up to
24 hours.

## `history`

How long Keepwatch keeps history in `data_dir`. Defaults match earlier releases. Old rows and log lines are removed
once an hour (log lines also as new ones arrive), so the databases stop growing once each tier is full.

This release moves `keepwatch.db` to schema 6 (min and max columns on the rollups, a record of how far each tier has
been pruned, a table for collector state such as the TP-Link collector's rejected-password marker, each uptime check's
confirmed up/down changes, and saved mutes and the host id pairs they follow) on first start. Older releases refuse to
open a newer database, so copy `keepwatch.db` somewhere safe before upgrading if you might roll back. Keepwatch also
checks the columns it needs on start, and stops with a message naming the missing ones if the file came from a different
build that used the same schema version.

| Key | Type | Default | Range | What |
| --- | --- | --- | --- | --- |
| `history.raw` | retention | `48h` | 2h–30d | One-minute samples. The 24 h charts use them when they reach back 24 h, else hourly rollups. |
| `history.hourly` | retention | `90d` | 7d–2y | Hourly rollups: average, lowest and highest sample. |
| `history.daily` | retention | `2y` | 30d–10y | Daily rollups: average, lowest and highest sample, per UTC day. |
| `history.checks` | retention | `90d` | 30d–10y | Uptime check results per day in `lab.timezone`. The monitor strip shows the last 90 days. |
| `history.runs` | retention | `90d` | 1d–2y | Collector run results. |
| `history.logs` | retention | `14d` | 1d–1y | Log lines from every collector and agent, in `logs.db`. |
| `history.log_lines` | number | `50000` | 1 000–5 000 000 | Most log lines kept. The newest win. Each agent host also keeps at most 5 000. |

`raw` must not be longer than `hourly`, and `hourly` not longer than `daily`.

### Ranges

Host charts and monitor latency offer 24 h, 7 d, 30 d, 90 d and 1 y (`GET /api/metrics?id=…&metric=…&range=7d`;
`id=lab&metric=hostsUp` gives the lab's hosts up). Keepwatch reads each range from the finest tier whose data
reaches back that far, and returns at most 400 points. A tier counts only from where it still holds every sample, so
after raising `raw` or `hourly`, an imported or late sample older than that does not make it look longer than it is. Each point also carries the lowest and highest sample in it,
so short spikes stay visible. The charts refresh at most once a minute as new samples arrive. With the defaults and a
full history:

| Range | Tier | Step | Points |
| --- | --- | --- | --- |
| 24 h | raw | 5 min | 288 |
| 7 d | hourly | 1 h | 168 |
| 30 d | hourly | 2 h | 360 |
| 90 d | hourly | 6 h | 360 |
| 1 y | daily | 1 day | 365 |

A range longer than a tier keeps falls back to the next tier: with `raw: 12h`, the 24 h chart uses hourly points.
The choice follows the data that is there, not only the setting. After raising `raw` from `48h` to `7d`, the 7 d chart
keeps using hourly points until a week of minutes has built up. On a new install, ranges use the minutes collected so
far.

Hourly and daily rollups are rebuilt while the finer tier still holds every sample of the hour or day. Past that, a
rollup is only added when it is missing: re-imported Proxmox history fills gaps but never replaces a finished day.
Keepwatch remembers how far each tier has been pruned, so this holds after you raise `raw` or `hourly` too: hours and
days pruned under the old setting keep their finished rollups.

### Database size

Each series is one metric of one host or check. A host records about 3 to 6 (CPU, memory, disk, and one per NAS disk
or volume). Each uptime check records 2 (latency and up). Samples are stored at most once a minute, whatever the
collector interval. Measured sizes, including the time index:

| Tier | Per row | Per series per day kept | Per series with the default |
| --- | --- | --- | --- |
| raw | ~56 B | ~80 KB | 48 h: ~160 KB |
| hourly | ~76 B | ~1.8 KB | 90 d: ~165 KB |
| daily | ~78 B | ~80 B | 2 y: ~57 KB |

So the defaults take about 380 KB per series, or 1.5 to 2.5 MB per host. Raw samples are the expensive tier: `raw: 7d`
costs about 560 KB per series, `raw: 30d` about 2.4 MB. Hourly is cheap to keep long: `hourly: 1y` is about 670 KB
per series. Log lines take roughly 200 to 400 bytes each, so 50 000 lines is about 10 to 20 MB.

## `actions`

| Key | Type | Default | What |
| --- | --- | --- | --- |
| `actions.enabled` | bool | `false` | Allow Keepwatch to change the lab. Every run still needs your approval. |
| `actions.plan_ttl` | duration | `30m` | How long a plan stays valid for approval. |
| `actions.ssh.identity_file` | path | required with hosts | The private key Keepwatch logs in with. Only this key is offered (`IdentitiesOnly=yes`), whatever `~/.ssh/config` or an ssh-agent holds. Absolute or `~/`. |
| `actions.ssh.known_hosts_file` | path | `~/.ssh/known_hosts` | The only known_hosts file ssh reads (the system-wide one is off), and never writes. |
| `actions.ssh.hosts` | list | `[]` | Plain Linux hosts (no Proxmox) that actions may reach over SSH. Up to 64, below. |

Keepwatch uses `ssh -G` to resolve an alias from your SSH config. Only the hostname, user, port and optional
`HostKeyAlias` carry over to the connection. Use a directly reachable host. Keepwatch refuses aliases that require
`ProxyJump` or `ProxyCommand`. It uses the key and known_hosts file set above. See
[security.md](security.md#ssh-hosts) for a least-privilege setup.

Each plan binds to where the host resolves when it is made (`ssh -G`: address, port and user) and to the host key
fingerprints the known_hosts file holds for it. The plan shows them. Running or approving it checks that nothing
changed, and every command checks again and connects to exactly that address, port and user. If the alias now points
elsewhere or the host key changed, the plan is refused: make a new one.

List each machine once, under one canonical `host_id`: Keepwatch runs one action per host id at a time, so two ids
for one machine could run two actions on it at once. A repeated `host_id` or `ssh` value is refused, but an alias
and `user@host` for the same machine can't be told apart.

| Key | Type | Default | What |
| --- | --- | --- | --- |
| `host_id` | string | required | The Keepwatch host id, for example the agent host's id. One per machine. |
| `ssh` | string | required | `user@host` or a `~/.ssh/config` alias. |
| `sudo` | bool | `true` | Run root commands as `sudo -n <exact command>`. Off: the SSH user must already be allowed to run them. |
| `units` | list | `[]` | System units it may restart, with their type: `nginx.service`. |
| `user_units` | list | `[]` | `systemctl --user` units it may restart: `syncthing.service` (`unit_user`'s), or `user/<user>/<unit>` for a given user's, restarted as root with `systemctl --machine=<user>@ --user` (needs `sudo: true`). |
| `unit_user` | string | the SSH user | Whose plain `user_units` entries those are. Another user needs `sudo: true` (`systemctl --machine=<user>@ --user`). |
| `docker` | bool | `false` | May restart running Docker containers reported on this host by `keepwatch-agent` or the Docker or Beszel collector. |
| `identity_file` | path | `actions.ssh.identity_file` | This host's own key. |
| `known_hosts_file` | path | `actions.ssh.known_hosts_file` | This host's own known_hosts file. |

## `notify`

Off by default. See [notifications.md](notifications.md) for what gets sent and how each channel looks.

| Key | Type | Default | What |
| --- | --- | --- | --- |
| `notify.enabled` | bool | `false` | Send notifications. |
| `notify.min_severity` | `info`, `warn` or `crit` | `warn` | Lowest finding severity that is sent. |
| `notify.approvals` | bool | `true` | Tell you when an approval waits (assistant or schedule request). |
| `notify.resolved` | bool | `false` | Also tell you when a finding clears. |
| `notify.quiet_hours` | `HH:MM-HH:MM` | none | Lab time. Holds everything except `crit` and sends one digest afterwards. |
| `notify.channels` | list | `[]` | Up to 10 channels, below. Secrets come from files only, never `env:`. |

Channels:

| `kind` | Keys | What |
| --- | --- | --- |
| `ntfy` | `url`, `topic`, `token_file`? | ntfy server URL and topic. Optional access token file. |
| `pushover` | `token_file`, `user_file`, `device`?, `sound`?, `crit_priority`?, `retry`?, `expire`? | Files holding the application token and user key. `crit_priority: 2` makes `crit` an emergency alert, repeated every `retry` seconds (default 300) for `expire` seconds (default 3600), at most 50 times. Default `1`. |
| `discord` | `webhook_file` | File holding the full Discord webhook URL (it contains the token). |
| `webhook` | `url`, `secret_file`? | Any HTTP or HTTPS endpoint. With a secret, each body is signed with HMAC-SHA256. |

## `apps`

Apps for the launcher that discovery can't find. A list of:

| Key | Type | Default | What |
| --- | --- | --- | --- |
| `name` | text | *required* | |
| `group` | text | `Ungrouped` | Launcher group. |
| `urls` | list of `{kind, url}` | `[]` | `kind` is `lan`, `tailnet` or `public`. Up to 30. |
| `icon` | text | none | Icon name. |
| `tint` | `#rrggbb` | none | Icon colour. |
| `hostId` | text | none | Host the app runs on. |
| `port` | 1–65535 | none | |
| `auth` | `login`, `public`, `none`, `whitelist`, `unknown` | `unknown` | How the app is protected. |
| `pinned` | bool | `false` | Pin to the top of the launcher. |
| `note` | text | none | Up to 2000 characters. |

## `mutes`

Findings or hosts to keep quiet, for example a device you unplugged on purpose. A muted finding leaves **Needs you**
and notifications, and is listed under **Muted** at the bottom of **Needs you** with every mute in force, even one
whose finding has cleared. A muted host also leaves the overview's host count; the **Hosts** page still lists and
counts it, marked **Muted**. Muting one finding changes no count. You can also mute from the UI: **Mute** on a finding
or on a host's **Needs you** panel; in live mode that needs an owner password, like actions. Mutes set here show
**Set in config** in the UI and can't be saved again from it; remove them here to unmute. A list of:

| Key | Type | Default | What |
| --- | --- | --- | --- |
| `host` | host id | one of `host` or `finding` | Mutes every finding of this host. The id is in the host page URL. |
| `finding` | finding id | one of `host` or `finding` | Mutes one finding. MCP `findings.list` shows the ids. |
| `until` | date or time | none | When the mute ends: `2027-01-31` (start of that day, UTC) or `2027-01-31T09:00:00+10:00`. Without it, it lasts until you remove it. |
| `note` | text | none | Why, up to 200 characters. |

```yaml
mutes:
  - { host: spare-ap, note: Unplugged on purpose }
  - { finding: "pve:disk:disk", until: 2027-01-31 }
```

When a mute ends, its finding comes back on its own. It alerts again only if it first appeared, or got worse, while
muted, or moved between a guest's Proxmox and Beszel ids while muted; see
[notifications](notifications.md#what-gets-sent).

A host mute covers findings about that host only. A finding that spans hosts, such as UPnP ports or public sites
without a login, belongs to no host, so it stays until you mute it by its own id. A host's **Needs you** panel offers
**Mute** even when nothing is wrong, for planned maintenance. When a Proxmox guest is matched to a Beszel system, mutes
follow it under either id, so it stays muted if Proxmox stops reporting it. Keepwatch remembers each match in
`keepwatch.db`, across restarts, and forgets it once the system matches another guest, or both ids are reported
again without matching. A source that is only away keeps the match. A mute here also
covers the same host or finding under its other id, so the UI can't save a second one through it. In demo mode,
mutes are kept per demo set until restart.

## `fleet`

The [Fleet map](fleet-map.md) keeps its inventory in `inventory.db` in the data dir. Everything here is optional.

| Key | Type | Default | What |
| --- | --- | --- | --- |
| `fleet.inventory` | path | none | YAML or JSON inventory imported as revision 1 the first time the map is read. After that the saved revisions win. |
| `fleet.development` | path | none | JSON list of running development workloads for the map's Development view. See [fleet-map.md](fleet-map.md#development-feed). |
| `fleet.wyze` | path | none | JSON export of Wyze devices, joined to LAN observations by MAC. See [discovery.md](discovery.md#wyze-inventory); [`contrib/wyze`](../contrib/wyze/) writes one. |
| `fleet.editor_url` | string | `vscode://vscode-remote/ssh-remote+{host}{path}` | Opens an app's code folder in an editor from its app page. A URL with `{path}` and optionally `{host}`; each browser can override it. See [apps.md](apps.md#opening-code). |
| `fleet.discovery` | path | none | JSON [discovery feed](discovery.md) from a local producer, such as [`contrib/discovery`](../contrib/discovery/): network observations, services and apps. |

```yaml
fleet:
  inventory: ~/.config/keepwatch/inventory.yaml
```

## `t3code`

Read projects and environments from T3 Code servers. Off unless `servers` lists one. See [t3code.md](t3code.md).

| Key | Type | Default | What |
| --- | --- | --- | --- |
| `t3code.interval` | duration | `10m` | How often each server is read. |
| `t3code.servers[].id` | string | `t3` | Names the server in Keepwatch. Each server needs its own. |
| `t3code.servers[].url` | URL | required | Where Keepwatch reaches T3 Code, e.g. `http://127.0.0.1:3773`. |
| `t3code.servers[].token_file` | path | required | Mode 0600 file with a `--subject mcp-client` token (bare or the `--json` output). |
| `t3code.servers[].public_url` | URL | `url` | Where browsers reach T3 Code, for links. |
| `t3code.servers[].hosts` | map | none | Environment id or label → Keepwatch host id. |
| `t3code.servers[].grouping` | enum | `repository` | T3 Code's sidebar grouping: `repository`, `repository_path` or `separate`. |

## `mcp`

| Key | Type | Default | What |
| --- | --- | --- | --- |
| `mcp.enabled` | bool | `true` | Serve MCP over HTTP and allow the stdio server. |
| `mcp.http_path` | path | `/mcp` | HTTP MCP path. Must not be under `/api`. |
| `mcp.tokens_file` | path | none | Hashed MCP tokens, managed with `cli.ts mcp-token`. Needed for HTTP MCP once owner login is on. |

## Environment variables

| Name | What |
| --- | --- |
| `KEEPWATCH_CONFIG` | Path to the config file. |
| any name | Referenced from a secret ref as `env:NAME`. |
