# Pull agent reports over SSH

`keepwatch-agent` pushes its report to Keepwatch. Some hosts must not open connections to the Keepwatch server: a
locked-down tailnet tag, a DMZ box, an outbound firewall you don't want to punch a hole in. For those, the Keepwatch
host pulls instead. `keepwatch_pull.py` runs there on a timer, runs one fixed command on the host over SSH, checks the
JSON it prints and posts it to Keepwatch as that host's agent report, with that host's agent token. The token never
leaves the Keepwatch host, and the pulled host gets no way in.

Keepwatch shows the host like any agent host, and marks it stale when pulls stop working.

## What it checks

The remote output is untrusted:

- One 30-second deadline covers the SSH process and both output streams. The report POST refuses redirects so the bearer token stays at the configured endpoint.

- SSH runs with no config file, no agent, no forwarding, one key (`IdentitiesOnly`) and one pinned host key
  (`StrictHostKeyChecking=yes` with its own known-hosts file and no global one), in batch mode, with timeouts.
- At most 256 KiB of output is read, and it must be one JSON object.
- The report's own `at` must be under five minutes old (`--max-age`). Keepwatch judges freshness by when a report
  arrives, so without this a stuck producer on the host would still look healthy.
- `hostId` is forced to `--host-id`, `intervalSeconds` to `--interval`. Only fields an agent report has are copied;
  metrics, containers and listening sockets are rebuilt field by field. Keepwatch validates everything again.
- Errors are one line on stderr and in `last.json`, never the output itself.

The remote command prints either an agent report (`keepwatch-agent --print`) or a wrapper:

```json
{
  "report": { "at": "2026-01-01T12:00:00Z", "agent": "my-snapshot", "metrics": { "cpuPct": 3 } },
  "boot_id": "…",
  "problems": [{ "key": "unit:web", "priority": 3, "message": "web.service is failed" }]
}
```

Each problem becomes a journal line (priority 0 to 7, 3 is error, 4 warning) whose ID and time stay the same while
the problem lasts, so Keepwatch shows it once rather than every minute. A new `boot_id` starts them over.

For site-specific facts, `--hook FILE` loads a Python file of yours with `problems(snapshot)`, returning
`[(key, priority, message)]`, and/or `state(snapshot)`, returning a dict to keep in `last.json`.

Each run writes `~/.local/state/keepwatch-pull/<host-id>/last.json` (0600; `--state-dir`): `ok`, `keepwatch_status`,
`snapshot_at`, `problems`, `error` and `last_ok`, for other checks of yours to read. The exit status is 0 only when
Keepwatch accepted the report. `--print` prints the cleaned report and sends nothing.

## Set up

On the pulled host, install `keepwatch-agent` ([apps/agent](../../apps/agent/README.md)) and create a user for the pull,
such as `agentpull`, with no password. Run as that user the agent only sees what the user may see (no firewall, other
users' process names or SMART), which is often enough. For a fuller report, have a root timer write the report to a
file and make the forced command print that file instead.

On the Keepwatch host, as the user that runs Keepwatch, pin the host key and run the setup script from your checkout:

```sh
ssh-keyscan -t ed25519 box.example.test > ~/.ssh/known_hosts.keepwatch-pull-box
ssh-keygen -lf ~/.ssh/known_hosts.keepwatch-pull-box   # compare with the host's own fingerprint
contrib/pull/setup.sh box agentpull@box.example.test
```

The known-hosts entry must carry the target's host name (or set `--host-key-alias`). The script makes a pull key
(`~/.ssh/keepwatch-pull-box`), the agent token for `box` (`~/.config/keepwatch/agent-box.token`, with
`cli.ts agent-token add`; set `KEEPWATCH_CONFIG` if your config isn't in `~/.config/keepwatch/keepwatch.yaml`),
`~/.config/keepwatch/pull-box.env`, and installs and enables the user units `keepwatch-pull@.service` and
`keepwatch-pull@box.timer`. It prints the line for the pulled user's `~/.ssh/authorized_keys`:

```text
restrict,from="192.0.2.10",command="/usr/local/bin/keepwatch-agent --print" ssh-ed25519 AAAA… keepwatch-pull-box@keepwatch
```

`restrict` turns off forwarding, a TTY and user rc files; `command=` makes the key run that and nothing else,
whatever the client asks; `from=` limits it to the Keepwatch host's addresses. Use `from=`: the key has no
passphrase. Then check:

```sh
systemctl --user start keepwatch-pull@box
journalctl --user -u keepwatch-pull@box -n 5
cat ~/.local/state/keepwatch-pull/box/last.json
```

Host IDs for the template unit may use letters, digits and `._:@-`. Set more flags (`--hook`, `--command`,
`--max-age`, `--journal-unit`) in `PULL_ARGS` in the env file. Re-copy the units after you update Keepwatch.

## Test

```sh
uv run --no-project --with pytest pytest contrib/pull
```

The tests use a fake `ssh` and a local fake Keepwatch. `testdata/report.json` is a cleaned report; the server's own
test (`apps/server/test/contrib-feeds.test.ts`) checks the agent report schema accepts it.
