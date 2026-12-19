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
| `inventory.list` | read | Editable inventory, revision and source observations. Set `observations: false` to omit network identifiers. |
| `plans.diff` | read | Compare current and planned devices, applications and connections. |
| `inventory.propose` | write | Submit a revision-checked inventory for owner review in Fleet map. |
| `hosts.list` | read | Hosts and guests with their status. |
| `hosts.get` | read | One host: storage, pending changes, history. |
| `metrics.query` | read | Recent samples for a host or monitor. |
| `apps.search` | read | Find launcher apps by name, group, host, port or URL. |
| `monitors.list` | read | Uptime monitors and recent drifts. |
| `backups.list` | read | Backup coverage, recent runs and destinations. |
| `findings.list` | read | Current findings and their evidence. |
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
([security.md](security.md#ssh-hosts)). These runbook ids run there:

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

For inventory edits, enable owner login and save your inventory in [Fleet map](fleet-map.md) first.
In the Assistant tool settings, enable `inventory.propose` for proposals. This write tool is disabled by default.
Read `inventory.list`, preserve its `revision` and edit a copy of the returned `inventory`.
An agent can associate a device with an observation by adding its ID to the device’s `sources`, move a device
by editing its `location`, or group services in `applications`. Send the complete `inventory`, the original
`revision` and a short `message` to `inventory.propose` over HTTP. The owner can approve or dismiss the
proposal in Fleet map. If the inventory has changed, read it again and submit a fresh proposal.
Approval only updates map metadata. It does not reconfigure equipment or run actions.

Other write tools make a plan and put it in **Needs you**. The assistant gets back
"waiting for the owner to approve it". Nothing happens until you press **Approve** in Keepwatch. Actions must also be
on (`actions.enabled: true`). See [security.md](security.md#actions-and-approvals).
