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
- **Your ssh client, your keys.** Keepwatch runs `/usr/bin/ssh` with `BatchMode=yes`, `StrictHostKeyChecking=yes`,
  a connect timeout, no password or keyboard-interactive login, and no agent, X11 or port forwarding. Add the host
  key to `known_hosts` yourself first. Keepwatch never stores a key or password.
- **Exact commands.** Each step is a fixed argv. Every argument is quoted, so nothing from a plan is read as shell
  syntax, and every parameter is checked against a strict pattern and the host's config first. The plan shows the
  command as it runs, including `sudo -n`.
- **Bounded.** Each command runs under `timeout` on the host, and output is capped. If the connection drops while a
  command may still be running, Keepwatch doesn't undo anything and keeps the host locked until the command must
  have stopped.
- **A dedicated user.** Use a `keepwatch` user with its own key and a sudoers file that allows only the exact
  commands your runbooks need, rather than root or your own account.

What can run on an SSH host:

| Runbook | Runs | Rollback |
| --- | --- | --- |
| Restart a service | `systemctl restart -- <unit>` for a unit in `units` or `user_units`, then `systemctl is-active`. | None: a restart can't be undone. |
| Apply security updates | Only when the last security scan found APT security updates. The plan rechecks `apt list --upgradable` and names each package; `apt-get install --only-upgrade -- <packages>`, then checks none is still pending. | None: APT can't safely downgrade. The plan says so. |
| Shrink the journal | `journalctl --vacuum-size=<100M, 250M, 500M or 1G>`, then `journalctl --disk-usage`. | None: old logs are deleted. |
| Restart a container | With `docker: true`: `docker restart -- <name>` for a container `docker ps` lists, then `docker inspect`. | None. |

Set it up on each host:

```sh
sudo useradd --system --create-home --shell /bin/sh keepwatch
sudo install -d -m 0700 -o keepwatch -g keepwatch ~keepwatch/.ssh
# Put the Keepwatch server's public key (a key just for this) in ~keepwatch/.ssh/authorized_keys, then:
sudo visudo -cf keepwatch && sudo install -m 0440 keepwatch /etc/sudoers.d/keepwatch
```

The sample [`docs/sudoers/keepwatch`](sudoers/keepwatch) has one exact line per command. Keep only what you use. Two
lines are broader than the rest, and it says so: `apt-get install` takes package names (from your own APT sources,
whose install scripts run as root), and `docker restart` takes any container name. With `sudo: false`, Keepwatch runs
the same commands as the SSH user itself, so that user must already be allowed to run them.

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
