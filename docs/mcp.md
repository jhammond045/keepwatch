# MCP

Keepwatch is an MCP server, so an AI assistant such as Claude or Codex can read your lab and ask you to approve
changes. It never changes anything on its own.

Two transports:

- **HTTP** at `/mcp` (or `mcp.http_path`) on the running server. Uses the server's live snapshot. Needed for write
  tools, because approvals happen in that server.
- **stdio**: a separate local process that collects its own snapshot. Read tools only.

## HTTP

With owner login on, every HTTP MCP client needs a token. Set `mcp.tokens_file` in the config, then:

```sh
bun apps/server/src/cli.ts mcp-token add claude    # prints the token once; save it
```

Without owner login (loopback only), no token is needed.

### Claude Code

```sh
claude mcp add --transport http keepwatch https://keepwatch.example.test/mcp \
  --header "Authorization: Bearer $KEEPWATCH_MCP_TOKEN"
```

### Codex

In `~/.codex/config.toml`:

```toml
[mcp_servers.keepwatch]
url = "https://keepwatch.example.test/mcp"
bearer_token_env_var = "KEEPWATCH_MCP_TOKEN"
```

Export `KEEPWATCH_MCP_TOKEN` in the shell that starts Codex.

### Other clients

Any client that speaks streamable HTTP works. Send `Authorization: Bearer <token>`.

## stdio

The client starts the process in its own working directory, so use an absolute `KEEPWATCH_CONFIG` and an absolute
`server.data_dir` in that config.

### Claude Code

```sh
claude mcp add keepwatch --env KEEPWATCH_CONFIG=/home/you/.config/keepwatch/keepwatch.yaml \
  -- bun /home/you/keepwatch/apps/server/src/stdio.ts
```

### Codex

```toml
[mcp_servers.keepwatch]
command = "bun"
args = ["/home/you/keepwatch/apps/server/src/stdio.ts"]
env = { KEEPWATCH_CONFIG = "/home/you/.config/keepwatch/keepwatch.yaml" }
```

The stdio server shares the tool switches and call log with the web server (same
`data_dir`), but it can't request actions: use HTTP for that.

## Tools

Read tools are on by default. Write tools are off by default. Turn each one on or off on the **Assistant** page. Every
call is logged there.

| Tool | Mode | What |
| --- | --- | --- |
| `inventory.list` | read | The [fleet map](fleet-map.md) inventory document and its revision. `observations: true` adds what [discovery](discovery.md) saw (names, addresses, MACs); off by default. |
| `plans.diff` | read | Compare current and planned devices, applications and connections. |
| `inventory.propose` | write | Submit a revision-checked inventory for owner review in Fleet map. |
| `hosts.list` | read | Hosts and guests with their status. |
| `hosts.get` | read | One host: storage, pending changes, history. |
| `metrics.query` | read | Recent samples for a host or monitor. |
| `apps.search` | read | Find launcher apps by name, group, host, port or URL; the result is the list of launcher apps, as it always was. With `applications: true`, also [apps](apps.md) by alias, unit, container, folder or T3 Code title: launcher apps carry the app they belong to (`application`), and the apps follow with `kind: "application"`, their ids, hosts and code roles, never folders. |
| `apps.where` | read | Where an [app](apps.md) lives: code copies with branch, last commit, uncommitted changes and links to open them (T3 Code, editor, and `ssh -t -- host 'cd … && exec "$SHELL" -l'`, the same command the app page copies); deployments with components and endpoints per host; its monitors; log commands and log pages; recent moves. Folder paths come only from this tool, `code.unversioned` and `t3.projects`. |
| `code.unversioned` | read | Projects [not in git](apps.md#not-in-git): T3 Code projects and apps' source code whose folder isn't a git repo (`not-git`) or has no remote (`no-remote`), with host, path, T3 title and link, app id and last seen; `host` filters, `unknown: true` adds the folders no agent scan covers (otherwise only their count). Folders the owner ignored are only counted. Its description tells an agent to check with the owner, then `git init`, add a `.gitignore`, commit, create a remote and push; the tool itself changes nothing. Like `apps.where`, it gives folder paths. |
| `t3.environments` | read | [T3 Code](t3code.md) servers and environments, and the host each runs on. |
| `t3.projects` | read | T3 Code projects grouped by repo, with their checkouts and an "Open in T3 Code" link. Never threads. |
| `monitors.list` | read | Uptime monitors and recent drifts. |
| `backups.list` | read | Backup coverage, recent runs and destinations. |
| `findings.list` | read | Current findings and their evidence. With `muted: true`, the mutes and the findings they hide. |
| `collectors.status` | read | Collector health and last result. |
| `actions.list` | read | Runbooks, pending changes, recent runs, whether actions are on. |
| `actions.plan` | read | Preview a runbook on one host. Changes nothing. |
| `notes.add` | read | Leave a note for you on the Assistant page. Changes nothing in the lab. |
| `actions.request` | write | Ask you to approve a plan. |
| `vm.start` | write | Plan starting a guest and ask you to approve it. |
| `vm.stop` | write | Plan shutting down a guest and ask you to approve it. |
| `vm.snapshot` | write | Plan a snapshot and ask you to approve it. |

### Actions on plain Linux hosts

`actions.plan` and `actions.request` work the same on hosts in `actions.ssh.hosts`
([security.md](security.md#ssh-hosts)), but only once an owner password is set: planning there logs in to the host
and runs read-only checks, so without owner login (and so without MCP tokens) `actions.plan` on an SSH host is
refused, whether or not actions are on. Checks are capped at one at a time per host and four overall, with a short
queue; past that a plan is refused with "Too many host checks at once". These runbook ids run there:

| `runbookId` | `params` |
| --- | --- |
| `restart-unit` | `{ "unit": "nginx.service" }`, or `"user/syncthing.service"` for a user unit. Only allowlisted units. |
| `vacuum-journal` | `{ "size": "500M" }`: `100M`, `250M`, `500M` or `1G`. |
| `restart-container` | `{ "container": "app" }` on a host with `docker: true`: a running container reported there by `keepwatch-agent` or the Docker or Beszel collector (never a listening daemon). |

`actions.list` shows which hosts each runbook can run on now, and for `restart-unit` and `restart-container` each
host's own units and containers (`hostOptions`). A plan step with `irreversible: true` can't be undone. If a run's
result is unknown, its host stays locked: `held: "checking"` while Keepwatch probes it, then
`held: "awaiting-release"` if it couldn't prove the host settled. Only the owner can release it, in Keepwatch.

## Write tools need your approval

`inventory.propose` is off by default; switch it on under **Assistant**. It works over HTTP MCP with an owner password
set (not over stdio). The assistant reads `inventory.list`, edits a copy of `inventory` (moves a device by changing its
`location`, groups services in `applications`, adds equipment) and sends the whole document back with the same
`revision` and a short `message`. The proposal waits under **Fleet map → History**, with its differences, until you
approve or dismiss it. If the inventory changed in the meantime it can't be approved; the assistant reads it again and
proposes afresh. A seeded inventory is stored as revision 1 the first time it is read, so a proposal always names a
stored revision. At most 20 proposals wait at once; in demo mode they last until restart, like demo edits. Approving only saves a new inventory revision: nothing in the lab
changes.

Other write tools make a plan and put it in **Needs you**. The assistant gets back
"waiting for the owner to approve it". Nothing happens until you press **Approve** in Keepwatch. Actions must also be
on (`actions.enabled: true`). See [security.md](security.md#actions-and-approvals).
