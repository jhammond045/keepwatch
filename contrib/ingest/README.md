# Agent-only ingest front door

Some hosts should send agent reports but reach nothing else of Keepwatch: a public VPS, a box on a guest VLAN, a
tailnet node with a restrictive tag. Keepwatch's own listener serves the UI, the API and MCP on one port, so instead
give those hosts a second, narrow door: this [Caddyfile](Caddyfile) listens on the addresses you choose and passes
exactly one call through.

| Request | Answer |
| --- | --- |
| `POST /api/agent/report` with `Authorization: Bearer …` | forwarded to Keepwatch, which checks the agent token |
| anything else (other paths, other methods, no bearer token) | `404`, without reaching Keepwatch |

It also caps bodies at 4 MB (Keepwatch itself refuses reports over 256 KB), speaks HTTP/1.1 only, turns off Caddy's
admin API, and retries a refused connection to Keepwatch for 10 seconds, so a Keepwatch restart doesn't drop a report.
Keepwatch sees the proxy as a loopback peer and the agent's token as usual; nothing changes on the server.

The listener is plain HTTP: the agent token travels in the `Authorization` header. Bind it only to addresses on a
network that encrypts already (a tailnet, WireGuard) or that you trust. For anything else, put TLS in front (Caddy
can do that too, with a certificate for the name the agents use) and keep the same two `handle` blocks.

Limit who may connect with the network as well: allow only the agent hosts to this port in your firewall or tailnet
policy, and nothing else on the Keepwatch host.

## Set up

Run it on the Keepwatch host, next to Keepwatch, as the same user. You need [Caddy](https://caddyserver.com/) 2.7
or later.

```sh
install -D -m 0644 contrib/ingest/keepwatch-ingest.service -t ~/.config/systemd/user/
cat > ~/.config/keepwatch/ingest.env <<EOF
KEEPWATCH_DIR=$PWD
# This host's address(es) on the agents' network, space separated. Required.
KEEPWATCH_INGEST_BIND=100.64.0.1
# Optional: KEEPWATCH_INGEST_PORT=8763, KEEPWATCH_UPSTREAM=127.0.0.1:8762, CADDY=/usr/local/bin/caddy
EOF
systemctl --user daemon-reload
systemctl --user enable --now keepwatch-ingest
```

Without `KEEPWATCH_INGEST_BIND` Caddy refuses to start (it names the variable in the error), rather than listen
everywhere. If the address belongs to a VPN that comes up after the user manager, the first start fails and the unit
retries every 5 seconds.

Then point those agents at it in `/etc/keepwatch/agent.yaml`:

```yaml
url: http://100.64.0.1:8763
```

Check it from an agent host: `curl -si http://100.64.0.1:8763/` answers `404`, and the agent's log shows its reports
accepted. To run it without systemd: `KEEPWATCH_INGEST_BIND=100.64.0.1 caddy run --adapter caddyfile --config
contrib/ingest/Caddyfile`.

## Test

```sh
uv run --no-project --with pytest pytest contrib/ingest
```

The test starts Caddy on loopback in front of a fake Keepwatch and checks what gets through. It is skipped when
`caddy` isn't installed (set `CADDY=` to its path otherwise).
