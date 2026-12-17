# Roadmap

Keepwatch grows in small releases. Each one ships something usable. Nothing that changes your lab arrives before the
approval flow that guards it.

## Shipped in 0.1.0 (2026-12-11)

The first release. Everything is in [CHANGELOG.md](../CHANGELOG.md).

- **One server.** Bun + Hono, web UI and MCP on one port. Config in `keepwatch.yaml`. Demo mode on a synthetic lab
  with a typical and an incident set.
- **Collectors.** Proxmox VE, Beszel, nginx app discovery, uptime checks, Synology DSM, ASUS router with UPnP, the
  outside probe, AI agents and scheduled jobs, and `keepwatch-agent` on Linux hosts.
- **Web UI.** Overview, Apps, Hosts, Services, Network (map, exposure, firewall, traffic), Backups, Logs, Monitors,
  Actions, Agents, Assistant, Settings. Works on a phone. Hoot, the companion.
- **Findings and drift.** What needs you, with the evidence. Disks and pools filling, memory creep, certificates
  expiring, stale backups, flapping checks.
- **Actions with approval.** Plan, approve, run, roll back. Runbooks for pending changes, growing a disk, freeing
  space, updating and restarting containers, running on many hosts, and guest start, stop and snapshot.
- **Cloud backup.** A per-item switch with an rclone dry run first and a daily sync.
- **MCP.** Read tools on by default. Write tools off by default and always waiting for your approval.
- **Security.** Owner login, hashed tokens, secrets by reference only.
- **Release.** Container image on GitHub's registry and `keepwatch-agent` binaries for Linux x64 and arm64.

## Next: 0.2.0

- **Agent usage.** CPU, memory, load, uptime and disk usage from `keepwatch-agent`, filling in hosts that Proxmox and
  Beszel can't see into.
- **Agent on macOS.** `keepwatch-agent` for Macs (Apple silicon and Intel), with a launchd daemon.
- **Notifications.** ntfy, Discord and signed webhooks for new findings and waiting approvals, with quiet hours.
- **Power schedules.** Turn a guest off at night and on in the morning. You approve the schedule once.
- **Firewall planner.** Suggest tighter rules from what the map and the agents see, as a plan you approve.
- **More collectors.** Ask for the one you need with a new collector issue.
- **Live demo.** The web app on fixtures in your browser, no install.

## Later

- More runbooks.
- History views for findings and runs.

Ideas are welcome in the issues.
