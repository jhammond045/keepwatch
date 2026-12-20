# Wyze inventory exporter

`wyze_inventory.py` writes the [Wyze inventory](../../docs/discovery.md#wyze-inventory) that `fleet.wyze` reads: each
device's name, model, product, firmware, groups and online state from your Wyze account. Keepwatch itself never talks
to Wyze.

It only lists devices (Wyze's home object list). It never calls control, event, streaming or media endpoints. It
sends nothing but the request, and writes only the allowlisted fields above. Devices are keyed by MAC. A device
without a LAN address (a hub accessory such as a lock or a sensor) gets a `sourceId` (`wyze:` and a SHA-256 of its
Wyze ID) instead. A MAC or ID that appears twice is left out, and so is anything that isn't one.

Python 3.10 or later, standard library only.

## Log in once

You need a Wyze API key (key ID and API key) from the [Wyze developer console](https://developer-api-console.wyze.com/).
Then, as the user that will run the export:

```sh
python3 -I contrib/wyze/wyze_inventory.py --login
```

It asks for the account email, password, key ID and API key. The password is never stored, nor its digest: only the
session tokens Wyze returns, in `~/.local/state/keepwatch/wyze/session.json` (mode 0600). They are refreshed after
36 hours, or when Wyze says they expired. To log in from files instead of a terminal, use
`--login-files EMAIL PASSWORD KEYID APIKEY` (one value per file). Accounts with two-factor login need a verified
session first: the script stops with a message if Wyze asks for one.

Every run writes `inventory.json` next to the session (atomically, mode 0600) and keeps the previous one when
anything fails. The folder (`--dir`, default `~/.local/state/keepwatch/wyze`) must be private (0700). Point Keepwatch at
the export and restart Keepwatch:

```yaml
fleet:
  wyze: ~/.local/state/keepwatch/wyze/inventory.json
```

Keepwatch hides Wyze details 20 minutes after the last export. The server only needs `inventory.json`; if it runs as
another user or in a container, copy or mount just that file, never `session.json`.

## Every ten minutes with systemd

```sh
install -D -m 0644 contrib/wyze/keepwatch-wyze.{service,timer} -t ~/.config/systemd/user/
echo "KEEPWATCH_DIR=$PWD" > ~/.config/keepwatch/wyze.env
systemctl --user daemon-reload
systemctl --user enable --now keepwatch-wyze.timer
systemctl --user start keepwatch-wyze && journalctl --user -u keepwatch-wyze -n 5
```

The unit does nothing until `session.json` exists. With a different `--dir`, set `WYZE_ARGS=--dir …` in the env file
and change the unit's `ConditionPathExists`.

To stop: disable the timer, delete the folder, and remove `fleet.wyze` from the config. To rotate, delete
`session.json` and log in again; revoke the API key in the developer console if it may have leaked.

## Test

```sh
uv run --no-project --with pytest pytest contrib/wyze
```

The tests use invented responses only. `testdata/inventory.json` is what they expect the exporter to write; the
server's own test (`apps/server/test/contrib-feeds.test.ts`) checks that Keepwatch joins that same file.
