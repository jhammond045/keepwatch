# Collectors

Collectors read your lab on a schedule. They are read-only. A failing collector shows its error on the Settings
page, and its last good data stays visible, marked stale.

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
| Modem errors rising | 1 or more uncorrectable codewords a minute, averaged over the last hour. |
| Modem lost channels | A channel seen in the last 24 h is gone. |
| Modem not provisioned | A provisioning step did not succeed, or network access is not permitted (critical). |
| modem restarted | The uptime went back (the general restart rule). |

History keeps the lowest and highest downstream power, the lowest SNR, error rates, and power and SNR per channel
(`modemPower:<channel>`, `modemSnr:<channel>`).
## TP-Link router (Deco)

Keepwatch reads a TP-Link Deco mesh over the main Deco's local web API, the one its web page at `/webpages/` uses.
Each run logs in, reads the Deco list, WAN address, CPU and the client list, and logs out. It only reads: it never
changes a setting. The main Deco shows as the router on the network map, and other Decos show as devices linked to it.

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
  can't lock the login.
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
pools. Usage history is kept like Beszel's. A host that only the agent knows shows up as a device, turns unknown after three missed
reports, and is dropped after ten or when its token is revoked. Use a different file than `mcp.tokens_file`. Reports are kept in memory, so after a restart a host shows up
again on its next push.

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
