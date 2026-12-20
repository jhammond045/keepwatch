# Security

Keepwatch sees a lot of your lab, and with actions on it can change it. This page says how it is protected and what
it never keeps.

To report a security problem, open a private advisory on GitHub (Security → Report a vulnerability). Please don't
open a public issue.

## Network exposure

- By default Keepwatch binds to `127.0.0.1` and has no login.
- It refuses to bind any other address unless owner login is on (`auth.password_hash_file`).
- It only answers requests addressed to `localhost`, its bind address, or one of the machine's own addresses. A
  request from a browser page on another origin is refused.
- Keep it on your LAN or tailnet. Don't forward a port to it from the internet.

### Agents on another network

An agent only needs `POST /api/agent/report`. When agent hosts sit where they shouldn't reach the rest of Keepwatch
(a public VPS, a guest VLAN, a restricted tailnet tag), don't open Keepwatch's port to them:

- give them an [agent-only ingest front door](../contrib/ingest/), a second listener that forwards that one call with
  a bearer token and answers 404 to everything else, and allow only that port to them; or
- when they may not connect to the Keepwatch host at all, [pull their reports over SSH](../contrib/pull/) with a key
  pinned to one read-only command on their side.

Either way each host still uses its own agent token, which Keepwatch checks.

## Owner login

There is one account, the owner.

```sh
bun apps/server/src/cli.ts set-password
```

- The password is stored as an Argon2id hash in a file with mode 0600. Keepwatch refuses to start if the mode is wider.
- Sign-in is rate limited per client address.
- A browser session is a random 256-bit value in the `kw_session` cookie (`HttpOnly`, `SameSite=Strict`, and `Secure`
  behind HTTPS). Keepwatch stores only its SHA-256 hash.
- Browser sessions last 30 days and slide with use. **Sign out** in Settings ends the current one.
- `cli.ts session issue --ttl 8h --label <name>` makes a fixed-length session for a test browser.
  `session list` and `session revoke <name>` manage them.

### HTTPS with a reverse proxy

Run the proxy on the same machine as Keepwatch and keep Keepwatch on `127.0.0.1`. The proxy must:

- forward the original `Host` header;
- set `X-Forwarded-Proto: https`;
- set or append the client address in `X-Forwarded-For`.

Keepwatch trusts these headers only from a loopback peer, and then marks the cookie `Secure`.

## MCP tokens

HTTP MCP clients use bearer tokens once owner login is on.

```sh
bun apps/server/src/cli.ts mcp-token add claude     # prints the token once
bun apps/server/src/cli.ts mcp-token list
bun apps/server/src/cli.ts mcp-token revoke claude  # takes effect at once
```

The tokens file (`mcp.tokens_file`, mode 0600) holds names and SHA-256 hashes only. Tokens are compared in constant
time. The stdio MCP server runs with the permissions of the local user who starts it. See [mcp.md](mcp.md).

## Actions and approvals

Nothing changes your lab without you.

- **Off by default.** Actions need `actions.enabled: true` in a live config. Demo mode only simulates them.
- **Plan first.** Every action starts as a plan that shows each step, the exact commands and what it will change.
  Planning can't change anything: it gets a writer that refuses every call.
- **Plans expire and run once.** A plan is valid for `actions.plan_ttl` (30 minutes by default).
- **Approval.** When you run your own plan, that is the approval. A plan the assistant or a schedule made waits in
  **Needs you** until you approve or deny it.
- **One run per host.** Runs on the same host never overlap.
- **Rollback.** If a step fails, finished steps are undone in reverse order. Growing a disk takes a snapshot first.
- **Least access.** The Proxmox token only needs action privileges if you turn actions on. See
  [collectors.md](collectors.md#actions).

### SSH hosts

Hosts without Proxmox (a plain Linux box running `keepwatch-agent`, a VPS) can run actions over SSH once you list them
in `actions.ssh.hosts` ([configuration.md](configuration.md#actions)).

- **Only listed hosts.** Nothing else can become an SSH target. A host is only reachable for the units it lists.
  List each machine once, under one host id: locks are per host id.
- **Your ssh client, one pinned key.** Keepwatch runs `/usr/bin/ssh` with `BatchMode=yes`, `StrictHostKeyChecking=yes`,
  a connect timeout, no password or keyboard-interactive login, no agent, X11 or port forwarding, and no shared
  connections (`ControlMaster=no`, `ControlPath=none`). After resolving the alias, Keepwatch connects with
  `-F /dev/null` so user and system config cannot add identities or certificates. It offers only the configured
  `identity_file` (`IdentitiesOnly=yes`) and reads only the configured `known_hosts_file` (`UpdateHostKeys=no`, no
  global file). Add the host key there yourself first. Keepwatch never stores a key or password.
- **A plan is bound to one machine.** Planning uses `ssh -G` for the address, port, user and optional `HostKeyAlias`.
  It refuses `ProxyJump` and `ProxyCommand` so a direct connection cannot bypass a proxy. It reads the
  host key fingerprints from the known_hosts file; the plan shows them. Running or approving a plan, and every
  command, checks they are unchanged, and each command connects to exactly that address, port and user. An alias
  repointed to another machine after the plan, even one whose key you trust, makes the plan fail before anything
  runs: plan again.
- **Exact commands.** Each step is a fixed argv. Every argument is quoted, so nothing from a plan is read as shell
  syntax, and every parameter is checked against a strict pattern and the host's config first. The plan shows the
  command as it runs, including `sudo -n`, and marks each step that can't be undone.
- **Owner login first.** Planning on an SSH host logs in there and runs read-only checks, some under `sudo -n`. In a
  live lab without an owner password, loopback MCP needs no token, so planning on SSH hosts is refused, from MCP and
  the API alike, as are all actions routes.
- **Capped checks.** At most one read-only check runs per host at a time and four overall; a few more wait, and past
  that a plan is refused. A burst of previews can't pile up ssh processes or logins.
- **Planning only reads.** While planning or checking a host after an unknown result, the SSH executor runs only the
  exact read-only probes the runbooks use (`systemctl show` of two fixed property sets, `docker inspect` of one
  container with a fixed format, `journalctl --no-pager --disk-usage`), matched argument for argument,
  optionally under `sudo -n`. Anything else is refused before it reaches `ssh`. Only the steps of an approved plan get
  the full executor.
- **Unknown means locked.** Each command runs under `timeout` on the host, and output is capped. If a command times
  out or the connection drops, Keepwatch can't know what happened: `systemctl` and `docker` hand work to a daemon
  that carries on. It undoes nothing, waits until the remote `timeout` must have ended the command, then checks the
  host read-only (`systemctl show -p ActiveState,SubState,Job`, `docker inspect`). The host is free again only when
  that positively shows it settled; a check that fails or can't be read never counts. Otherwise it stays locked, across restarts too, until you check it and press
  **Checked, release** on the run (offered once checking is over). A Keepwatch restart in the middle of a run on an
  SSH host, or while it was checking one, is treated the same way. A held run is never dropped from the run history.
- **Clear results.** A run says whether the change was applied but its check failed, was only partly applied, or was
  cancelled after a change was made. Cancelling never kills a command mid-way: the running step finishes, then the
  run stops.
- **A dedicated user.** Use a `keepwatch` user with its own key and a sudoers file that allows only the exact
  commands your runbooks need, rather than root or your own account.

What can run on an SSH host:

| Runbook | Runs | Rollback |
| --- | --- | --- |
| Restart a service | `systemctl --no-pager restart -- <unit>` for a unit in `units` or `user_units`, then `systemctl --no-pager is-active`. Another user's unit (`unit_user`, or a `user_units` entry `user/<user>/<unit>`) runs as root with `--machine=<user>@ --user` added; the plan names whose unit it is. | None: a restart can't be undone. |
| Shrink the journal | `journalctl --no-pager --vacuum-size=<100M, 250M, 500M or 1G>` in a transient unit (`systemd-run --unit=keepwatch-journal-vacuum.service --collect --wait`, stopped by systemd after 4 minutes), then `journalctl --no-pager --disk-usage`. After an unknown result the host is free again only once systemd reports that unit gone or stopped: systemd tracks all of its processes by cgroup, so this holds with `hidepid` on `/proc` and whatever became of `sudo` or `timeout`. | None: old logs are deleted. |
| Restart a container | With `docker: true`: only a running container reported there by `keepwatch-agent` or the Docker or Beszel collector. The plan records its full ID; immediately before the restart, the run checks it is still that container and running, then `docker restart -- <id>` and `docker inspect`. A container found stopped is refused. The check and the restart are separate commands, so if something else stops the container in between, the restart starts it again. | None. |

Set it up on each host:

```sh
sudo useradd --system --create-home --shell /bin/sh keepwatch
sudo install -d -m 0700 -o keepwatch -g keepwatch ~keepwatch/.ssh
# Put the Keepwatch server's public key (a key just for this) in ~keepwatch/.ssh/authorized_keys, then:
sudo visudo -cf keepwatch && sudo install -m 0440 keepwatch /etc/sudoers.d/keepwatch
# Only with docker: true, and upstream sudo 1.9.10 or later:
sudo visudo -cf keepwatch-docker && sudo install -m 0440 keepwatch-docker /etc/sudoers.d/keepwatch-docker
```

The sample [`docs/sudoers/keepwatch`](sudoers/keepwatch) has one exact line per command, each `systemctl` and
`journalctl` with `--no-pager`, so no pager (a shell escape as root) can start. Keep only what you use. It is plain
sudoers syntax and works with upstream sudo and with sudo-rs, the default on Ubuntu 26.04.

Another user's user units take four lines per unit, the same whether the user comes from `unit_user` or from the
entry. With this host config:

```yaml
- host_id: web1
  ssh: keepwatch@web1
  unit_user: alice
  user_units: [syncthing.service, user/bob/notes.service]
```

the plan for bob's unit shows `Restart notes.service (user bob)` and runs
`sudo -n systemctl --no-pager --machine=bob@ --user restart -- notes.service`, which this line allows (with the
`show` and `is-active` lines next to it in the sample):

```sudoers
keepwatch ALL=(root) NOPASSWD: /usr/bin/systemctl --no-pager --machine\=bob@ --user restart -- notes.service
```

The user name must be a plain login name (lower-case letters, digits, `_` and `-`, as the agent requires), so it
can't carry sudoers or shell syntax. An entry that names a user always runs as root through `--machine`, even when it
names the SSH user: list the SSH user's own units plainly, with no `unit_user`, to run them without sudo.

Restarting containers needs the second file, [`docs/sudoers/keepwatch-docker`](sudoers/keepwatch-docker). Its lines
are sudoers regular expressions, which need upstream sudo (sudo.ws) 1.9.10 or later: Debian 12 or 13, Ubuntu 24.04,
or Ubuntu 26.04 after `update-alternatives --set sudo /usr/bin/sudo.ws`. sudo-rs and older sudo (Ubuntu 22.04 has
1.9.9) reject the file, so keep `docker: false` on those hosts. There is no wildcard form for them: a `*` matches
several words, so it would allow restarting many containers at once. The lines allow inspecting one container by name
or ID and restarting exactly one container by its full ID. That is still any one container on the host, running or
stopped; Keepwatch itself only ever sends the ID of a running container reported there by `keepwatch-agent` or the
Docker or Beszel collector. `visudo -c` checks the syntax but not what a regular expression matches: `sudo -l
<command>`, run as the keepwatch user, says whether one exact command is allowed without running it.

Which sudo the samples were checked with: `visudo -c -f`, then `sudo -n -l` for each exact command the runbooks send
and 40 variants that must be refused (another unit, a second container, a short ID, no `--no-pager`, a changed
`systemd-run` property, and so on), on upstream sudo 1.9.9, 1.9.13, 1.9.15, 1.9.16 and 1.9.17 and sudo-rs 0.2.2,
0.2.5 and 0.2.13 (Debian 12 and 13, Ubuntu 22.04, 24.04 and 26.04). With `sudo: false`, Keepwatch runs the same
commands as the SSH user itself, so that user must already be allowed to run them.

On the Keepwatch server, add the host key first (`ssh-keyscan` and compare, or one manual `ssh`). Keepwatch never
accepts an unknown key.

## What Keepwatch never stores

- **Secret values.** Config holds only file paths or `env:` names. Collectors read secrets when they connect and keep
  nothing.
- **Secret file contents.** The agents collector lists variable names, file names and ages, never values.
- **Agent conversations.** From AI agent logs it keeps time, model, working directory name and tool-call count. Never
  prompts, responses, environment variables or command lines.
- **Your password or tokens.** Only hashes.
- **Credentials in action history.** A plan and a pending approval show the exact commands, so you approve what
  really runs. Once a run is decided it becomes history, and anything that looks like a password, token, key or
  `Authorization` header is replaced with `•••`. The MCP call log hides arguments with secret-looking names.

Collectors are read-only. Keepwatch never sends data anywhere except the sources you configure (and your own outside
probe Worker, if you deploy one).
