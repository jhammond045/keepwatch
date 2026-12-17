# Configuration

Keepwatch reads one YAML file. It looks for `./keepwatch.yaml`, or the path in `KEEPWATCH_CONFIG`. With no file it
starts in demo mode with all defaults. Start from [`keepwatch.example.yaml`](../keepwatch.example.yaml).

The file is checked at start (`apps/server/src/config.ts`). An invalid file stops the server and names the bad keys.
Restart Keepwatch after you edit it.

Value types used below:

- **duration**: a number and a unit, `s`, `m`, `h` or `d`, from 1 s to 1 d. Examples: `30s`, `10m`, `1h`.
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

## `actions`

| Key | Type | Default | What |
| --- | --- | --- | --- |
| `actions.enabled` | bool | `false` | Allow Keepwatch to change the lab. Every run still needs your approval. |
| `actions.plan_ttl` | duration | `30m` | How long a plan stays valid for approval. |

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
