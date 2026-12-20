# contrib

Optional tools that run beside Keepwatch. None of them is needed to run Keepwatch, and none runs inside the server.
Each folder has its README, the tool, its tests and example units.

| Folder | What | Feeds |
| --- | --- | --- |
| [`discovery/`](discovery/) | Discovery feed producer: interfaces, Tailscale, systemd services, Caddy host names, mDNS | `fleet.discovery` ([docs](../docs/discovery.md)) |
| [`wyze/`](wyze/) | Wyze account device export | `fleet.wyze` ([docs](../docs/discovery.md#wyze-inventory)) |
| [`agent/`](agent/) | Build and install `keepwatch-agent` on Linux (systemd) or macOS (launchd), locally or over ssh | the agent ([docs](../apps/agent/README.md)) |
| [`ingest/`](ingest/) | Agent-only ingest front door: a Caddy listener that passes only `POST /api/agent/report` | agent reports ([docs](../docs/security.md#agents-on-another-network)) |
| [`pull/`](pull/) | Pull an agent report over SSH from a host that can't reach Keepwatch | agent reports ([docs](../apps/agent/README.md#hosts-that-cant-reach-keepwatch)) |

The Python tools need Python 3.10 or later and the standard library only (the discovery producer's mDNS also needs
zeroconf). Each declares its needs in [inline script metadata](https://peps.python.org/pep-0723/), so
`uv run --script <tool>.py` works as well as `python3 <tool>.py`. They write their files atomically, with mode 0600,
to the paths the docs use.

The example units are systemd **user** units that take your checkout's path (`KEEPWATCH_DIR`, default `~/keepwatch`)
and the tool's flags from an optional env file in `~/.config/keepwatch/`, so they can be copied as they are. Copy
them again after you update Keepwatch.

## Tests

```sh
uv run --no-project --with pytest --with zeroconf pytest contrib
```

CI runs them too. The ingest test needs `caddy` and is skipped without it. Some tools' expected output also lives in
`testdata/`, which `apps/server/test/contrib-feeds.test.ts` parses with the server's own parsers, so a producer and
the server can't drift apart. Shell scripts are checked with `shellcheck`.
