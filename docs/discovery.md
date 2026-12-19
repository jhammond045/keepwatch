# Local discovery feed

The optional Linux adapter [inventory-discovery.py](../scripts/inventory-discovery.py) writes one private snapshot for the [Fleet map](fleet-map.md). Run it on the machine hosting the listed services, as the user whose systemd services you want to see. Set the Keepwatch host ID explicitly.

```sh
python3 scripts/inventory-discovery.py --host workshop --output ~/.local/state/keepwatch/discovery.json
```

Add the path to the existing `fleet` section in the server configuration and restart Keepwatch once.

```yaml
fleet:
  discovery: ~/.local/state/keepwatch/discovery.json
```

Run the command every two to five minutes, for example from a systemd user timer. Keepwatch rejects snapshots older than ten minutes. For containers, mount the enclosing directory read-only so atomic file replacements remain visible. Keep the directory private and outside source control. The file includes local names, IPs, hardware addresses, service names and application hostnames.

## Sources

- Linux `ip` reports active IPv4 network interfaces. Common virtual bridges are excluded. A stable ID is derived from the Keepwatch host and interface name.
- `systemctl` lists running system and user services. Only unit names pass through. Transient run units and instances with parameters are skipped.
- `tailscale status --json` reports the local device. Add `--tailnet` to include online peers. IDs derive from node IDs. No keys, accounts or endpoint lists are copied.
- `--mdns` browses IPP, IPPS, AirPlay and HomeKit advertisements. This option requires Python's `zeroconf` package. Specify `--interface` with the local IPv4 address to limit multicast traffic to one interface. The default browse time is six seconds. Only the service name, model and IPv4 address are copied. Renaming an advertisement may change its ID.
- `--caddy-json /path/to/config.json` reads a local Caddy JSON configuration. Alternatively, `--caddy-admin` reads the HTTP server section from the loopback admin endpoint on port 2019. Both copy only explicit hostname matchers for conventional HTTP and HTTPS listeners. Wildcards, route paths, upstreams, cookies and headers are excluded. DNS names alone do not establish reachability or exposure. The feed uses the local URL category unless the name ends in `.ts.net`.

Example with optional sources and an isolated Python dependency:

```sh
uv run --with zeroconf python scripts/inventory-discovery.py \
  --host workshop --output ~/.local/state/keepwatch/discovery.json \
  --mdns --tailnet --caddy-admin
```

The adapter uses discovery protocols and local status commands. It does not probe device ports or change equipment settings. Missing tools emit a short source warning on stderr. If every source returns no data, the previous file is retained. The adapter writes a mode 0600 file via atomic rename.

Run the adapter tests with `python3 scripts/test_inventory_discovery.py`.

## Wyze inventory

This optional adapter collects account device metadata. It calls login, refresh and the home object list only. Wyze documents [developer authentication](https://support.wyze.com/hc/en-us/articles/16129834216731-Creating-an-API-Key). Device listing follows the [community SDK](https://github.com/shauntarves/wyze-sdk) and may change. Treat tokens as account credentials. The adapter limits its own operations but the tokens may have wider permissions.

1. Sign in to the [developer portal](https://developer-api-console.wyze.com/). Use your existing key ID and key if another integration already uses them.
2. Run `python3 -I scripts/wyze_inventory.py --login` interactively as the collector user. The prompts hide all four inputs. If verification prevents login, leave MFA enabled and check the account. The script never logs response bodies.
3. Schedule `python3 -I scripts/wyze_inventory.py` every ten minutes as the same user. A private directory at `~/.local/state/keepwatch/wyze` holds session tokens and the sanitized inventory. Use `--dir` on both commands to change it. Tokens rotate automatically. Run the interactive login again if the refresh token expires.
4. Add `wyze: ~/.local/state/keepwatch/wyze/inventory.json` under `fleet` and restart Keepwatch. Only the inventory file is read by the adapter in the server. Keep the session file out of shared mounts and backups accessible to other users.

The inventory contains full MAC, nickname, model, product type, firmware, connection state and groups when supplied. Hub accessories and supported non-LAN identifiers use stable Wyze-specific hashes. The DX_PVLOC lock model prefix is stripped before matching its full address. Duplicate or unrecognized identifiers are skipped and counted. The server joins exact MACs to LAN observations on read. Unmatched devices appear in Inbox. Cloud sync time and LAN last seen are independent. After 20 minutes without a fresh snapshot the server hides Wyze details and displays a warning. To disconnect, stop the schedule, remove the config entry, restart Keepwatch and remove the private files. Check other integrations before revoking a shared developer key.
