# Discovery feed producer

`keepwatch_discovery.py` writes a [discovery feed](../../docs/discovery.md) for the Fleet map from what one Linux
machine can see. It is read-only and local: it never logs in to anything, probes other machines or reads credentials.

| Source | How | Sent | Flag |
| --- | --- | --- | --- |
| Network interfaces | `ip -j address show up` | one observation per physical Ethernet or Wi-Fi interface with an IPv4 address: name, IP, MAC, medium | on; `--no-interfaces` |
| Tailscale | `tailscale status --json` | this node: host name and tailnet IPv4. `--tailnet` adds every online peer | on; `--no-tailscale` |
| systemd | `systemctl --user` and `--system list-units --state=running --output=json` | running services as `user/<unit>` or `system/<unit>`, without templated or transient units | on; `--no-systemd` |
| Caddy | the admin API on loopback (`/config/apps/http/servers/`), or a JSON config file | one app per static host name served on port 80 or 443. Never paths, headers or upstreams | `--caddy-admin [ADDR]`, `--caddy-json FILE` |
| mDNS | zeroconf, IPv4, for `--seconds` (default 6) | printers (`_ipp`, `_ipps`), AirPlay and HomeKit adverts: name, IPv4, model | `--mdns` |

A source that isn't there (no Tailscale, no Caddy) prints one line on stderr and is left out. When no source returns
anything, the previous feed is kept and the run fails.

IDs are stable hashes scoped to their source (`interface:…`, `tailscale:…`, `mdns:…`, `systemd:…`, `caddy:…`), so
an inventory device that claims one keeps it when addresses change. `--host` (default: the short host name) is the
Keepwatch host ID that interfaces, services and apps belong to. Use the ID Keepwatch already shows for the machine,
such as its agent host ID.

Caddy host names under `*.ts.net` are tailnet URLs, the rest LAN URLs. Add your own tailnet-only domains with
`--tailnet-domain lab.example.test` (repeatable). Browse more mDNS types with `--mdns-type _googlecast=Cast`.
`--caddy-admin` only accepts a loopback address.

## Run it

It needs Python 3.10 or later. mDNS also needs [zeroconf](https://pypi.org/project/zeroconf/); the script declares it
in its [inline metadata](https://peps.python.org/pep-0723/), so [uv](https://docs.astral.sh/uv/) installs it:

```sh
uv run --script contrib/discovery/keepwatch_discovery.py --host studio --mdns --caddy-admin
```

Without `--mdns`, plain `python3 contrib/discovery/keepwatch_discovery.py …` works too. The feed goes to
`~/.local/state/keepwatch/discovery.json` (change it with `--output`). The file is replaced atomically, with mode
0600, and its folder is created with mode 0700. Point Keepwatch at it and restart Keepwatch:

```yaml
fleet:
  discovery: ~/.local/state/keepwatch/discovery.json
```

## Every three minutes with systemd

The feed is ignored once it is ten minutes old, so run it on a timer. As the user that runs Keepwatch:

```sh
install -D -m 0644 contrib/discovery/keepwatch-discovery.{service,timer} -t ~/.config/systemd/user/
cat > ~/.config/keepwatch/discovery.env <<EOF
KEEPWATCH_DIR=$PWD
DISCOVERY_ARGS=--host studio --mdns --caddy-admin
EOF
systemctl --user daemon-reload
systemctl --user enable --now keepwatch-discovery.timer
systemctl --user start keepwatch-discovery && journalctl --user -u keepwatch-discovery -n 5
```

The unit runs uv with `--offline`, so run the script once by hand first (above) to cache zeroconf. Set `UV=` in the env
file when uv isn't on the user manager's `PATH` (for example `UV=/home/you/.local/bin/uv`). Re-copy the units after
you update Keepwatch.

## Test

```sh
uv run --no-project --with pytest --with zeroconf pytest contrib/discovery
```

The tests use invented command output only. `testdata/feed.json` is what they expect the producer to write; the
server's own test (`apps/server/test/contrib-feeds.test.ts`) checks that Keepwatch reads that same file.
