# Collectors

Collectors read your lab on a schedule. They are read-only. A failing collector shows its error on the Settings
page, and its last good data stays visible, marked stale.

HTTP collectors (Proxmox VE, Beszel, Synology DSM) say why a request failed, after the collector's name, for example
`Synology refused the connection`:

| Error | Usually means |
| --- | --- |
| `could not connect` | No connection: nothing listens on that port, the host name doesn't resolve, or the port doesn't speak TLS. Check the url and that the service is on. |
| `refused the connection` | The host answers, but nothing listens on that port. Check the url and that the service is on. |
| `closed the connection` | The service dropped the connection mid-request. |
| `timed out` / `is unreachable` | Wrong address, or no route from Keepwatch to the host. |
| `host name not found` | The host name in `url` doesn't resolve. |
| `TLS handshake failed` | Certificate or protocol mismatch. Self-signed certificates need `insecure_tls` where supported. |
| `answered with a redirect` | The page sends you elsewhere, often to a login. Redirects are never followed. |
| `returned HTTP 403` | The service answered with an error status, often a permission problem. |
| `returned unexpected data` | The page isn't the JSON Keepwatch expects: wrong url, or an API change. |
| `request was cancelled` | Keepwatch stopped the request itself, for example while shutting down. A collector run stopped this way is not recorded on Settings. |
| `request failed` | Anything else. |

How precise the reason is depends on the Bun runtime. Bun 1.3 reports a closed port, a host name that doesn't resolve
and an `https` url on a plain HTTP port all as `could not connect`. Bun 1.4 and later tell them apart: `refused the
connection`, `host name not found` and `TLS handshake failed`.

Errors never include the url, the response body or the HTTP client's own message.

Give each collector its own account with the least access it needs. Keep every secret in a file with mode 0600 (or an
environment variable) and reference it from the config. Host names below are examples.

## Security

[Daily security scans](security-scans.md) use local package metadata, Trivy and optional SSH access to
check OS packages, project dependencies and running Docker images. Each host is explicitly configured.

## Proxmox VE

Keepwatch uses an API token.

1. Create a user, for example `keepwatch@pve` (Datacenter → Permissions → Users).
2. Create a token for it with **Privilege Separation** on (Datacenter → Permissions → API Tokens).
3. Give the **token** a role on `/` (Datacenter → Permissions → Add → API Token Permission).
4. Save `keepwatch@pve!keepwatch=<secret>` in a 0600 file.

```yaml
collectors:
  proxmox:
    enabled: true
    url: https://pve.example.test:8006
    token_file: ~/.config/keepwatch/proxmox-token
```

### Read only

Create a role with these privileges and grant it on `/`:

| Privilege | Used for |
| --- | --- |
| `Sys.Audit` | Nodes, cluster status, backup jobs, firewall rules, task log |
| `VM.Audit` | Guests, their config and pending changes |
| `Datastore.Audit` | Storage, backup archives, snapshots |
| `Pool.Audit` | Pools used by backup jobs |
| `Sys.Syslog` | Node syslog in Logs (`logs: true`) |

The built-in `PVEAuditor` role covers everything except `Sys.Syslog`. Set `logs: false` if you don't grant it.

### Actions

Actions are off until you set `actions.enabled: true`, and each run still needs your approval. If you want them, add
these privileges to the token's role:

| Privilege | Used for |
| --- | --- |
| `VM.PowerMgmt` | Start, shut down and stop guests, power schedules |
| `VM.Snapshot` | Snapshots taken before risky steps |
| `VM.Snapshot.Rollback` | Rolling back those snapshots after a failure |
| `VM.Config.Disk`, `Datastore.AllocateSpace` | Growing a disk |
| `VM.Config.Memory`, `VM.Config.CPU` | Applying pending changes |
| `VM.GuestAgent.Unrestricted` (VE 9) or `VM.Monitor` (VE 8) | Running commands inside a guest through the QEMU guest agent |

Keepwatch only deletes snapshots it made itself.

## Beszel

Create a Beszel user that can only view systems. Save its login as JSON in a 0600 file:

```json
{ "email": "keepwatch@example.test", "password": "..." }
```

```yaml
collectors:
  beszel:
    enabled: true
    url: http://beszel.example.test:8090
    credentials_file: ~/.config/keepwatch/beszel.json
```

## nginx (app discovery)

Keepwatch reads nginx site files to find your apps and their upstreams. If nginx runs on the same machine, point
`conf_dir` at the sites directory.

For another machine, use SSH with a key that can only read config. On the nginx host:

1. Create a user, for example `keepwatch`, with no password.
2. Add Keepwatch's public key to `~keepwatch/.ssh/authorized_keys` with a forced command and no forwarding:

```text
command="/usr/local/bin/keepwatch-read-nginx",no-port-forwarding,no-X11-forwarding,no-agent-forwarding,no-pty ssh-ed25519 AAAA... keepwatch
```

3. Make the forced command a small script that prints the site files and nothing else:

```sh
#!/bin/sh
# /usr/local/bin/keepwatch-read-nginx (root-owned, mode 0755)
for f in /etc/nginx/sites-enabled/*; do
  [ -f "$f" ] && cat -- "$f" && printf '\n'
done
```

The forced command ignores what the client asks to run, so the key can only read these files.

```yaml
collectors:
  nginx:
    enabled: true
    ssh: { host: edge.example.test, user: keepwatch, paths: [/etc/nginx/sites-enabled] }
    host: edge
```

Keepwatch runs `ssh` with `BatchMode=yes` and `StrictHostKeyChecking=yes`. Add the nginx host to the Keepwatch user's
`known_hosts` first (`ssh-keyscan edge.example.test >> ~/.ssh/known_hosts`, then check the fingerprint).

## Synology DSM

Create a DSM user for Keepwatch. Most of DSM's storage, backup and log APIs need an administrator, so add it to the
`administrators` group. Turn off 2FA for this account: the API can't answer an OTP prompt. Deny it every shared
folder and app it doesn't need.

```json
{ "username": "keepwatch", "password": "..." }
```

```yaml
collectors:
  synology:
    enabled: true
    url: https://nas.example.test:5001
    credentials_file: ~/.config/keepwatch/synology.json
```

Each run logs in, reads storage, shares, Hyper Backup tasks and the system log, and always logs out.

## ASUS router (ASUSWRT)

ASUSWRT has a single admin account and allows one admin session at a time. Keepwatch logs in once per run, reads, and
logs out. If someone else is logged in, the run backs off and keeps the last data.

```json
{ "username": "admin", "password": "..." }
```

```yaml
collectors:
  asus:
    enabled: true
    url: https://router.example.test:8443
    credentials_file: ~/.config/keepwatch/asus.json
    interval: 10m
```

With `upnp: true` (the default), Keepwatch also reads UPnP port mappings from the router over the LAN, without a login.

## Cable modem

Reads the signal and provisioning status of a DOCSIS cable modem. The modem shows as a host and sits between the
internet and the router on the network map. Its summary lists the channels, error rates and 24 h trends.

`kind` picks the driver. Only `hitron` (Hitron CODA series) exists so far. It needs no login: it GETs the JSON pages
the modem's own status page reads (`data/getSysInfo.asp`, `dsinfo.asp`, `usinfo.asp`, `dsofdminfo.asp`,
`usofdminfo.asp`, `getCMInit.asp`, `getLinkStatus.asp`, `system_model.asp`). It never posts a form, so it can't reboot
the modem or reset its counters. Most cable modems answer on `192.168.100.1` from the LAN side of the router.

```yaml
collectors:
  modem:
    enabled: true
    kind: hitron
    url: http://192.168.100.1
    interval: 5m
```

Findings, with deliberately loose limits (most cable operators treat these as out of spec):

| Finding | When |
| --- | --- |
| Modem signal level off | A downstream channel outside -7..+7 dBmV (warn) or -10..+10 dBmV (critical). |
| Modem signal noisy | A 256QAM downstream channel below 33 dB SNR. |
| Modem upstream power high | An SC-QAM upstream channel above 51 dBmV. OFDMA power is shown, not judged. |
| Modem OFDM not locked | An OFDM channel without PLC, NCP or MDC1 lock. |
| Modem errors rising | 1 or more uncorrectable codewords a minute over the last hour. |
| Modem lost channels | A page that was read no longer lists a channel. Shown for 24 h. |
| Modem not provisioned | A provisioning step did not succeed, or network access is not permitted (critical). |
| modem restarted | The uptime went back (the general restart rule). |

Error rates compare each channel with its reading the last time its page was read. If the OFDM page couldn't be read
for a while, the new errors are spread over the whole gap. The hourly finding adds up the new errors in the last hour
and divides by the minutes they cover, so errors found after a gap count in full. A counter that went back is treated
as a reset, whether the modem reset it or it wrapped: that channel gives no rate for that one interval, and counts
again from the next. After a modem restart no channel gives a rate until the next run.

If an optional page (OFDM, OFDMA, provisioning, link, model) can't be read, Settings shows a warning such as
`Hitron OFDM unavailable`. Its channels are not counted as lost, and channels already lost stay lost. If the OFDM or
OFDMA page stays unreadable for an hour, the modem is marked warn (`OFDM page unreadable`). A channel is lost when its
page is read without it, however long the page was unreadable before.

Each page must have the shape the driver knows, with every field the driver reads in every row. An idle receiver's
row has all of them, just no frequency. If `getSysInfo.asp`, `dsinfo.asp` or `usinfo.asp` doesn't, the run fails and
the last good data stays. Any other page that doesn't is treated as unavailable, so a login error page never looks
like a modem with no OFDM channels. Pages over 1 MB are cut off.
Channel ids, provisioning states and model names are checked before they are shown, so modem text never reaches a
finding: an unknown provisioning state shows as `Unknown`.

History keeps the lowest and highest downstream power, the lowest SNR, error rates, power and SNR per channel
(`modemPower:<channel>`, `modemSnr:<channel>`), and per channel family (`down`, `ofdm`) the new uncorrectables of each
run and the minutes they cover (`modemUncorrectedCount:<family>`, `modemUncorrectedMinutes:<family>`).

When the modem can't be read, Settings says why (see [the error list](#collectors)), with a hint where one helps:

| Error | Usually means |
| --- | --- |
| `Hitron refused the connection: is its status page turned off?` | The modem answers but its web page is off (some firmware and operators turn it off). |
| `Hitron could not connect: check the url` | No connection. On Bun 1.3 this covers a closed port, a host name that doesn't resolve and `https` on a plain HTTP port. |
| `Hitron timed out` / `Hitron is unreachable` | Wrong address, or no route from Keepwatch to the modem. |
| `Hitron host name not found: check the url` | The host name in `url` doesn't resolve. |
| `Hitron returned HTTP 403` | The page answered with an error status. |
| `Hitron answered with a redirect: does it need a login?` | The page now sends you to a login. Redirects are never followed. |
| `Hitron returned unexpected data: did the firmware change?` | The page isn't the JSON the driver knows. |
| `Hitron sent too much data` | A page was over 1 MB, so it isn't a status page. Check the url. |

## TP-Link router (Deco)

Keepwatch reads a TP-Link Deco mesh over the main Deco's local web API, the one its web page at `/webpages/` uses.
Each run logs in, reads the Deco list, WAN address, CPU and the client list, and logs out. It only reads: it never
changes a setting. The main Deco shows as the router on the network map, and other Decos show as devices linked to it.
For the [fleet map](fleet-map.md), the same session also reads the client list of each online Deco, to learn which
unit each Wi-Fi client is connected to. That is one extra read per Deco per run.

Sign-in is the Deco owner password. Deco uses one admin account (`admin`), so the username is optional.

```json
{ "password": "..." }
```

```yaml
collectors:
  tplink:
    enabled: true
    url: http://192.0.2.1
    credentials_file: ~/.config/keepwatch/tplink.json
    interval: 10m
```

- The Deco web API has no port-forwarding list and no WAN byte counters. With `upnp: true` (the default), Keepwatch
  reads UPnP port mappings from the router over the LAN, without a login. Port forwards you set in the Deco app are
  not shown.
- A Deco allows one admin session. Signing in from Keepwatch may sign you out of the Deco web page.
- If the router rejects the password, Keepwatch does not try it again until you change the credentials file, so it
  can't lock the login. It remembers this across restarts, as a salted hash in its database.
- If the router answers with data Keepwatch doesn't recognise (for example after a firmware update changes it),
  the run fails and the last good data stays.
- New-device and UPnP events stay on the network page for seven days, even while the router is not answering.
- The Deco web API has weak protection of its own: the request key is 16 hex characters (64 random bits), as the Deco
  web page and other clients use, and it is sent under a 512-bit RSA key, often over plain HTTP. Treat the LAN
  between Keepwatch and the router as trusted.
- `model: deco` is the only model for now. Archer routers use a different web API.

## Outside probe

The outside probe is a small Cloudflare Worker you deploy to your own account. It checks which forwarded ports answer
on your public IP, from outside your network. It only probes the address that calls it.

Deploy it from `apps/probe-worker` (see its [README](../apps/probe-worker/README.md)):

```sh
cd apps/probe-worker
bunx wrangler deploy
openssl rand -hex 32 > ~/.config/keepwatch/probe-secret && chmod 600 ~/.config/keepwatch/probe-secret
bunx wrangler secret put PROBE_SECRET < ~/.config/keepwatch/probe-secret
```

```yaml
collectors:
  probe:
    enabled: true
    url: https://keepwatch-probe.example.workers.dev
    secret_file: ~/.config/keepwatch/probe-secret
```

## Uptime checks

On by default. Every app URL gets an HTTP check. Add more targets under `checks.extra`. `ping` checks need the `ping`
command on the Keepwatch host.

```yaml
collectors:
  checks:
    extra:
      - { name: Internet, kind: ping, target: 192.0.2.1 }
      - { name: Mail, kind: tcp, target: mail.example.test:25 }
```

## Keepwatch agent

A small read-only agent for Linux and macOS hosts ([apps/agent](../apps/agent/README.md)). Each host pushes one
report per interval to `POST /api/agent/report`: CPU, memory, load, uptime and file system usage, containers,
listening ports, firewall rules (nft or iptables; pf and the Application Firewall on macOS), journal warnings (errors
and faults from the unified log on macOS) and SMART disk health. It never sends container commands, env, labels or
mounts, process command lines or disk serials. Keepwatch only receives, so it needs no login on the host.

Turn it on and create one token per host. The token is shown once:

```yaml
collectors:
  keepwatch_agent:
    enabled: true
    tokens_file: ~/.config/keepwatch/agent-tokens.json
```

```sh
bun apps/server/src/cli.ts agent-token add web-01      # prints the token for host id web-01
bun apps/server/src/cli.ts agent-token list
bun apps/server/src/cli.ts agent-token revoke web-01
```

Name each token with the exact host id Keepwatch shows (`pve:qemu:122` for a Proxmox guest); there is no name or IP
matching. A token only accepts reports for its own host, and a report only describes that host. Reports are capped at
256 KB and must arrive within 10 s; each host can send one per half the server interval. Keepwatch adds the SMART disks
to the host with the same id. Its usage only fills what another collector lacks (a Proxmox guest without Beszel or the
QEMU guest agent has no disk usage): the root file system is the host's disk, and other local file systems show as
pools. Usage history is kept like Beszel's, and stays on the charts after a quiet agent's report is dropped. History
is kept for at most 64 file systems per host: past that, a new mount shows live but gets no history until an old one
ages out. When a guest has a token under its own id and another under an id paired with it (its Beszel system), the
report under its own id wins whenever there is one. A host that only the agent knows shows up as a device, turns unknown after three missed
reports, and is dropped after ten or when its token is revoked. Use a different file than `mcp.tokens_file`. Reports are kept in memory, so after a restart a host shows up
again on its next push.

With an `inventory` block in its config, the agent also sends, every 10 minutes, its systemd units and timers
(name, state, working directory and the first `ExecStart` program, never arguments), each Compose project's folder,
and the git repos and `.keepwatch-app` folders under its scan roots (path, root commit, `host/owner/name` remote,
branch, last commit time and a dirty flag). The host's **Code** tab shows them. Set the roots on every host, since
folder names vary: see [Inventory](../apps/agent/README.md#inventory-opt-in) in the agent README. The latest
inventory per host is kept in `inventory.db` and dropped after 30 days without a report.

## T3 Code

Reads the environments and projects each T3 Code server knows, over its MCP with a read-only `mcp-client` token, and
never threads. See [t3code.md](t3code.md).

## Agents

Reads AI agent session logs and scheduled jobs on the machine Keepwatch runs on. It keeps metadata only (time, model,
working directory name, tool-call count), never prompt or response text. For secret files it lists variable names and
file age, never values.

```yaml
collectors:
  agents:
    enabled: true
    sources:
      - { kind: claude-code, path: ~/.claude/projects }
      - { kind: codex, path: ~/.codex/sessions }
      - { kind: systemd-user-timers, path: ~/.config/systemd/user }
    secret_dirs: [~/.secrets]
```
