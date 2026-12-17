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
| `lab.timezone` | IANA zone | `UTC` | Used for daily rollups and schedules, for example `Pacific/Auckland`. |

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
### `collectors.tplink`

| Key | Type | Default | What |
| --- | --- | --- | --- |
| `enabled` | bool | `false` | |
| `kind` | `hitron` | `hitron` | Modem driver. |
| `url` | url | *required* | Modem status page, usually `http://192.168.100.1`. |
| `credentials_file` | secret ref | none | For drivers that need a login. `hitron` doesn't use it. |
| `interval` | duration | `5m` | |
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

### `collectors.checks`

Uptime checks. Every app URL is checked without extra config.

| Key | Type | Default | What |
| --- | --- | --- | --- |
| `enabled` | bool | `true` | |
| `interval` | duration | `60s` | |
| `extra` | list | `[]` | Extra targets: `{name, kind, target, hostId?}`. `kind` is `http`, `tcp` or `ping`. |

## `history`

How long Keepwatch keeps history in `data_dir`. Defaults match earlier releases. Old rows are removed once an hour, so
the database stops growing once each tier is full.

| Key | Type | Default | Range | What |
| --- | --- | --- | --- | --- |
| `history.raw` | retention | `48h` | 2h–30d | One-minute samples. The 24 h charts use them when they reach back 24 h, else hourly rollups. |
| `history.hourly` | retention | `90d` | 7d–2y | Hourly rollups: average, lowest and highest sample. |
| `history.daily` | retention | `2y` | 30d–10y | Daily rollups: average, lowest and highest sample. |
| `history.checks` | retention | `90d` | 30d–10y | Uptime check results per day. The monitor strip shows the last 90 days. |
| `history.runs` | retention | `90d` | 1d–2y | Collector run results. |
| `history.logs` | retention | `14d` | 1d–1y | Log lines from every collector and agent, in `logs.db`. |
| `history.log_lines` | number | `50000` | 1 000–5 000 000 | Most log lines kept. The newest win. Each agent host also keeps at most 5 000. |

`raw` must not be longer than `hourly`, and `hourly` not longer than `daily`.

### Ranges

Host charts and monitor latency offer 24 h, 7 d, 30 d, 90 d and 1 y (`GET /api/metrics?id=…&metric=…&range=7d`).
Keepwatch reads each range from the finest tier that still reaches back that far, and returns at most 400 points.
Each point also carries the lowest and highest sample in it, so short spikes stay visible. With the defaults:

| Range | Tier | Step | Points |
| --- | --- | --- | --- |
| 24 h | raw | 5 min | 288 |
| 7 d | hourly | 1 h | 168 |
| 30 d | hourly | 2 h | 360 |
| 90 d | hourly | 6 h | 360 |
| 1 y | daily | 1 day | 365 |

A range longer than a tier keeps falls back to the next tier: with `raw: 12h`, the 24 h chart uses hourly points.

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
## `rules`

### `rules.disk`

When a host disk, Proxmox storage pool or NAS volume counts as full. A status trips on whichever floor it crosses
first: the free percentage or, if set, free GB. Host status, pool and volume colours and Needs you findings all use
these. When a GB floor trips, the finding says how much is free ("12 GB free"). The GB floors never ask for more than half of a filesystem free: on a small partition (a 128 MB EFI
system partition, a 16 GB boot disk) both floors shrink by the same factor, so it is not always full and warn still
comes before critical.

| Key | Type | Default | What |
| --- | --- | --- | --- |
| `warn_free_pct` | number | `10` | Warn when free space is under this percentage. |
| `crit_free_pct` | number | `5` | Critical when free space is under this percentage. At most `warn_free_pct`. |
| `warn_free_gb` | number | off | Also warn when free space is under this many GB (1 GB = 1024³ bytes, as the UI shows it). |
| `crit_free_gb` | number | off | Also critical when free space is under this many GB. At most `warn_free_gb`. |

Sources that report only a percentage (some Beszel systems) use the percentage floors.

## `actions`

| Key | Type | Default | What |
| --- | --- | --- | --- |
| `actions.enabled` | bool | `false` | Allow Keepwatch to change the lab. Every run still needs your approval. |
| `actions.plan_ttl` | duration | `30m` | How long a plan stays valid for approval. |
| `actions.ssh.hosts` | list | `[]` | Plain Linux hosts (no Proxmox) that actions may reach over SSH. Up to 64, below. |

SSH hosts. Keepwatch uses the system `ssh` client with your own `~/.ssh/config`, keys and `known_hosts`. It never
holds a password. Only a host listed here can be a target, and only for what it lists. See
[security.md](security.md#ssh-hosts) for a least-privilege setup.

| Key | Type | Default | What |
| --- | --- | --- | --- |
| `host_id` | string | required | The Keepwatch host id, for example the agent host's id. |
| `ssh` | string | required | `user@host` or a `~/.ssh/config` alias. |
| `sudo` | bool | `true` | Run root commands as `sudo -n <exact command>`. Off: the SSH user must already be allowed to run them. |
| `units` | list | `[]` | System units it may restart, with their type: `nginx.service`. |
| `user_units` | list | `[]` | `systemctl --user` units it may restart. |
| `unit_user` | string | the SSH user | Whose user units those are. Another user needs `sudo: true` (`systemctl --machine=<user>@ --user`). |
| `docker` | bool | `false` | May restart Docker containers the agent reports on this host. |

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
| `pushover` | `token_file`, `user_file`, `device`?, `sound`?, `crit_priority`?, `retry`?, `expire`? | Files holding the application token and user key. `crit_priority: 2` makes `crit` an emergency alert, repeated every `retry` seconds (default 300) for `expire` seconds (default 3600). Default `1`. |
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
