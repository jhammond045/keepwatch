# Agent install script

`install-agent.sh` builds [keepwatch-agent](../../apps/agent/README.md) from this checkout and installs it, as in the
agent's README, on a Linux host with systemd or on a Mac with launchd. It works on this machine or on another one over
ssh. Run it again to update: it replaces the binary and the unit, and keeps the host's config and token.

```sh
# A new host: make its token on the Keepwatch server first.
bun apps/server/src/cli.ts agent-token add box > box.token
contrib/agent/install-agent.sh --url https://keepwatch.example.test --token box.token --move-token box root@box

# Later, after updating the checkout: same binary path, config and token kept.
contrib/agent/install-agent.sh box root@box
```

It needs Bun on this machine and only `sh`, `mktemp` and `install` on the target. It asks the target for
`uname -s`/`-m`, cross-compiles for it (Linux x64 or arm64, macOS arm64 or x64) with both `--no-compile-autoload` flags,
copies the files to a private staging folder there, and runs one root script that:

| | Linux | macOS |
| --- | --- | --- |
| binary | `/usr/local/bin/keepwatch-agent` | `/Library/Keepwatch/keepwatch-agent` |
| service | [`keepwatch-agent.service`](keepwatch-agent.service) in `/etc/systemd/system`, enabled and restarted | [`keepwatch-agent.plist`](keepwatch-agent.plist) in `/Library/LaunchDaemons`, booted out and in again |
| config | `/etc/keepwatch/agent.yaml`, root, 0644 | the same, `root:wheel` |
| token | `/etc/keepwatch/agent.token`, root, 0600 | the same, `root:wheel` |

`--bin-dir` puts the binary elsewhere, and the unit or plist follows. Keep it in a folder only root can change.

## Config and token

- **A host with no config** gets one from the flags: `--url` (or `KEEPWATCH_URL`), the host ID, `token_file:
  /etc/keepwatch/agent.token` and `--interval` (default `60s`).
- **An existing config is kept** as it is, whatever the flags say, so hand edits and inventory settings survive an
  update. `--force-config` writes a new one from the flags and keeps the old one as `agent.yaml.bak-<time>`.
- **Inventory** (opt-in): `--inventory` adds an `inventory` block with units, Compose folders and the agent's default
  code roots. `--roots "/srv /opt ~/src"` sets the roots and `--user-units lingering` (or `alice,bob`) reads lingering
  users' units; either implies `--inventory`. For a root agent `~` is root's home: give users' folders in full.
- **Token:** `--token FILE` installs that token; `--move-token` deletes FILE here afterwards. Without `--token` the
  host's token is kept, and the install stops before changing anything if the host has none.

`--print-config` prints the config a new install would get, and stops.

## Root, sudo, or a password

The script logs in as `ssh-target` and checks `id -u` there:

- **root** runs the install directly;
- **any other user** runs it with `sudo -n` (passwordless sudo);
- with `--sudo-password-file FILE`, `sudo -S` reads the password from that file on stdin, never from the command
  line. Keep the file 0600 and delete it afterwards.

Without `ssh-target` it installs on this machine, as root or through `sudo`. Set `SSH="ssh -F ~/.ssh/lab_config"` to
use another ssh command line. Nothing stays in the staging folder: it is removed when the script exits, also after a
failure.

## Test

```sh
uv run --no-project --with pytest pytest contrib/agent
```

This checks the generated config and the argument checks. The install itself was tried against throwaway Debian sshd
containers (as root, with passwordless sudo, with a password file, and with a stand-in for macOS) with stub
`systemctl` and `launchctl`.
