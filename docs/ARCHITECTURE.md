# Architecture

![Sources feed collectors in one Keepwatch server, which serves the web UI, the REST API with live events, and MCP](images/architecture.svg)

Keepwatch is one Bun process. Collectors read your lab on a schedule. The server merges what they find into one
snapshot, keeps history, and turns it into findings. The web UI, the REST API, live events and MCP all read that same
snapshot. Anything that changes the lab goes through the action engine, as a plan you approve.

## Principles

- **Config-driven.** `keepwatch.yaml` names every source. Secrets are file paths or `env:` names. The repo holds no
  lab details. `mode: demo` runs on the synthetic lab in `packages/fixtures`.
- **One snapshot, many views.** Collectors return partial snapshots. The server merges them into the latest state,
  records metrics into history and runs the rules. REST, SSE and MCP all read the same state.
- **Read-only first.** Collectors never change anything. Actions are off unless `actions.enabled` is set, and every
  action is a plan that you approve (plan, approve, run, result), with snapshots and rollback where possible. MCP
  write tools are opt-in per tool and always wait for your approval.
- **Small dependencies.** Bun, Hono, `bun:sqlite`, zod and the MCP SDK on the server. React, Vite, Tailwind and
  TanStack Query in the UI.

## Collectors

A collector is `{ id, kind, intervalSeconds, run(ctx) }` (`apps/server/src/collectors/types.ts`). `run` returns a
partial snapshot: hosts, services, apps, backups, network facts, logs and metrics. A failure never stops the
scheduler. It shows on the Settings page, and the last good data stays visible, marked stale.

Most collectors pull. `keepwatch-agent` pushes one report per interval to `POST /api/agent/report` with a per-host
token, and may only describe its own host. The outside probe is a Cloudflare Worker you deploy, which only probes the
address that calls it.

The [daily security collector](security-scans.md) checks Linux hosts locally or over SSH. It reads APT
updates and uses Trivy to check host packages, applications and running Docker images. The snapshot carries
the findings. The Security page requests the full reports separately from `security.db`.

## Findings and drift

Rules turn the snapshot into findings ("needs you"). Each finding records the evidence it is based on. The drift
engine fits trends over history to say when something will run out ("full in ~9 days").

## Actions

The action engine plans with a writer that refuses every call, so planning can't change anything. A plan lists each
step and the exact command. It expires (30 minutes by default) and runs once. Runs on the same host never overlap.
If a step fails, finished steps are undone in reverse order. Plans from the assistant, MCP or a schedule wait under
Needs you until you approve or deny them.

Steps reach the lab through a few narrow executors: the Proxmox writer (no generic request method), the QEMU guest
agent, and, for plain Linux hosts listed in `actions.ssh.hosts`, the system `ssh` client. Each takes a fixed argv,
never a shell string built from input, and runs it under a timeout on the far side. Planning gets versions that
refuse changes: the SSH one runs only the exact read-only probes the runbooks use, argument for argument, capped per
host and overall, and only once an owner password is set. An SSH plan is bound to the address, port, user and host
key it resolved to; every command checks that binding before it connects. When a
step's outcome is unknown (a timeout or a lost connection), nothing is undone and the host stays locked until the
step's read-only probes show it settled, or the owner releases it. A held run is never pruned from the run history,
and it is saved, with its status, in one write, so a restart can't lose the lock.

## Storage

SQLite in `data_dir`: metrics (one-minute samples, then hourly and daily rollups that keep the average, min and max),
apps (manual entries and accepted discoveries), collector runs, uptime checks, findings, action history, and logs in
`logs.db`. Each tier's retention comes from the `history` config block (by default raw for 48 h, hourly for 90 days,
daily for 2 years). Range queries (`GET /api/metrics`) read from the finest tier whose data covers the range and
return at most 400 points (`apps/server/src/store/ranges.ts`). Migrations run at start. Demo mode uses its own database.
The fleet map's inventory revisions live apart in `inventory.db` (`apps/server/src/store/inventory.ts`), so the map
can be backed up or reset without touching history.

## MCP

Read tools (hosts, metrics, apps, monitors, backups, findings, collectors, action plans) and approval-gated write
tools, over HTTP at `/mcp` or over stdio. The full tool list and client setup are in [mcp.md](mcp.md).
