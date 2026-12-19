# Install

Keepwatch is one Bun process. It serves the API, the web UI and the MCP endpoint on one port (8762 by default).
Run it on bare metal with Bun, or in Docker.

Start in demo mode first. It runs on a synthetic lab and touches nothing real.

## Bare metal (Bun + systemd user unit)

You need [Bun](https://bun.sh) 1.3 or later.

Clone this repository to `~/keepwatch`, then:

```sh
cd ~/keepwatch
bun install --frozen-lockfile
bun run --cwd apps/web build          # the server serves apps/web/dist
mkdir -p ~/.config/keepwatch
cp keepwatch.example.yaml ~/.config/keepwatch/keepwatch.yaml
KEEPWATCH_CONFIG=~/.config/keepwatch/keepwatch.yaml bun apps/server/src/index.ts
```

Open <http://127.0.0.1:8762>. Stop it with Ctrl+C.

The example config binds to `127.0.0.1` with no login. To reach Keepwatch from another machine, set an owner
password first and then change `server.host` (see [security.md](security.md)):

```sh
KEEPWATCH_CONFIG=~/.config/keepwatch/keepwatch.yaml bun apps/server/src/cli.ts set-password
```

### Run it as a service

Save this as `~/.config/systemd/user/keepwatch.service`:

```ini
[Unit]
Description=Keepwatch
After=network-online.target

[Service]
WorkingDirectory=%h/keepwatch
Environment=KEEPWATCH_CONFIG=%h/.config/keepwatch/keepwatch.yaml
ExecStart=%h/.bun/bin/bun apps/server/src/index.ts
Restart=on-failure

[Install]
WantedBy=default.target
```

Then:

```sh
systemctl --user daemon-reload
systemctl --user enable --now keepwatch
loginctl enable-linger "$USER"        # keep it running after you log out
journalctl --user -u keepwatch -f     # logs
```

Relative paths in the config (such as `data_dir: ./data`) resolve from `WorkingDirectory`. Use absolute paths if you
prefer.

### Update

```sh
cd ~/keepwatch
git pull
bun install --frozen-lockfile
bun run --cwd apps/web build
systemctl --user restart keepwatch
```

## Docker

Release builds publish the image at `ghcr.io/declan-watts/keepwatch` (`latest` and one tag per version). To build
it yourself instead, use `docker compose build` or `docker build -t keepwatch .`.

With no config the image runs the demo on loopback. The published 0.1.0 server image is for Linux x86-64.
Give the non-root user a writable temporary directory for the demo database. Stopping the container discards it.

```sh
docker run --rm --network host --tmpfs /app/data:uid=1000,gid=1000 ghcr.io/declan-watts/keepwatch:latest
```

`compose.yaml` runs the demo. Inside a container the server must bind every interface, and Keepwatch only does that
with an owner password. So set the password before the first start:

```sh
docker compose build
docker compose run --rm keepwatch bun apps/server/src/cli.ts set-password
docker compose up -d
```

Open <http://localhost:8762> and sign in. The port is published on `127.0.0.1` only.

The image:

- runs as the non-root `bun` user;
- keeps the database, history and password hash in the `/data` volume;
- reads its config from `KEEPWATCH_CONFIG` (default `/config/keepwatch.yaml`);
- has a TCP health check on port 8762 (`/api/health` needs a session once login is on).

### Your own lab in Docker

Write a config file and mount it in place of the inline demo config:

```yaml
services:
  keepwatch:
    build: .
    restart: unless-stopped
    ports:
      - 127.0.0.1:8762:8762
    volumes:
      - keepwatch-data:/data
      - ./keepwatch.yaml:/config/keepwatch.yaml:ro
      - ./secrets:/secrets:ro         # token and credential files, mode 0600
volumes:
  keepwatch-data:
```

In that config, set `server.host: 0.0.0.0`, `server.data_dir: /data`, `auth.password_hash_file: /data/password.hash`,
and point every `*_file` key at `/secrets/...`.

Things to know:

- Keepwatch accepts requests addressed to `localhost`, to its bind address, or to one of the container's own
  addresses. Open it through the published `127.0.0.1` port, or run the container with `network_mode: host` and set
  `server.host` to the address you want to serve on.
- A reverse proxy in front of Keepwatch must run on the same network namespace (loopback peer) for HTTPS cookies to
  work. See [security.md](security.md).
- Mounted secret files must be readable by uid 1000 (`bun`).
- The image includes `ping` (uptime checks) and an `ssh` client (nginx over SSH). Mount a key and `known_hosts` into
  `/home/bun/.ssh` if you read nginx over SSH.
- The agents collector reads files on the machine it runs on. In a container it only sees what you mount.

## Check it works

```sh
curl -s http://127.0.0.1:8762/api/health
```

Without owner login this returns `{"ok":true,...}`. With owner login it returns 401 until you sign in.

## Add to Home Screen

Keepwatch installs on a phone like an app, full screen with its own icon.

- **iPhone and iPad:** open Keepwatch in Safari, tap **Share**, then **Add to Home Screen**.
- **Android:** open it in Chrome, open the menu, then tap **Install app** (or **Add to Home screen**).

Installing as an app and the offline screen need HTTPS (see
[security.md](security.md#https-with-a-reverse-proxy)) or `localhost`. There, a small service worker keeps the app's
own files on the phone so it opens fast (the fleet map's large layout engine only once you open Wiring), and shows "Can't reach Keepwatch" when it can't reach your lab. It never
stores lab data: the API, live events, sign-in and MCP always go straight to the server. After you upgrade Keepwatch,
open tabs show **Update ready**; tap **Reload** to switch, or close them and the next start uses the new version.
Once one tab switches, the others keep working on the version they started with and still show **Update ready**, so
you can finish what you were typing first.

Over plain HTTP on your LAN, browsers allow no service worker and no install. You get only a home screen shortcut,
with no offline screen, that loads from the network each time. On Android it opens in a Chrome tab.

## Next

- [Set up daily security scans](security-scans.md) to check host packages, app dependencies and running Docker images.
- [configuration.md](configuration.md): every config key.
- [collectors.md](collectors.md): connect Proxmox, Beszel, nginx, Synology, ASUS, TP-Link Deco and the outside probe.
- [mcp.md](mcp.md): connect an AI assistant.
