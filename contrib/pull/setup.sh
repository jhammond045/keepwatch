#!/usr/bin/env bash
# Set up an SSH pull for one host, on the Keepwatch host, as the user that runs Keepwatch. Safe to run again.
#
#   contrib/pull/setup.sh [--no-timer] <host-id> <user@host>
#
# 1. A pull key, ~/.ssh/keepwatch-pull-<host-id> (no passphrase: a timer uses it; used for nothing else).
# 2. The host's agent token, ~/.config/keepwatch/agent-<host-id>.token (0600), made once with
#    `cli.ts agent-token add <host-id>`. It stays here; the pulled host never sees it.
# 3. ~/.config/keepwatch/pull-<host-id>.env, unless it exists.
# 4. keepwatch-pull@.service and .timer (user units), and keepwatch-pull@<host-id>.timer enabled (not with --no-timer).
#
# Pin the remote host key yourself first, in ~/.ssh/known_hosts.keepwatch-pull-<host-id> (see README.md).
# Env: KEEPWATCH_CONFIG (default ~/.config/keepwatch/keepwatch.yaml), IDENTITY, KNOWN_HOSTS, TOKEN_FILE to change paths.
set -euo pipefail
timer=1
if [[ "${1:-}" == "--no-timer" ]]; then timer=0; shift; fi
[[ $# -eq 2 ]] || { sed -n '4p' "$0" | sed 's/^# *//' >&2; exit 2; }
host_id="$1"; target="$2"
[[ "$host_id" =~ ^[A-Za-z0-9._:@-]{1,128}$ ]] || { echo "host id: letters, digits and ._:@- only" >&2; exit 2; }
[[ "$target" != -* ]] || { echo "target must not start with -" >&2; exit 2; }
repo="$(cd "$(dirname "$0")/../.." && pwd)"
config="${KEEPWATCH_CONFIG:-$HOME/.config/keepwatch/keepwatch.yaml}"
key="${IDENTITY:-$HOME/.ssh/keepwatch-pull-$host_id}"
known="${KNOWN_HOSTS:-$HOME/.ssh/known_hosts.keepwatch-pull-$host_id}"
token="${TOKEN_FILE:-$HOME/.config/keepwatch/agent-$host_id.token}"
envfile="$HOME/.config/keepwatch/pull-$host_id.env"
units="$HOME/.config/systemd/user"
umask 077

[[ -s "$known" ]] || echo "warning: no $known yet: pin the host key before the first pull (README.md)" >&2
if [[ ! -s "$key" ]]; then
  [[ ! -e "$key.pub" ]] || { echo "$key.pub exists without $key: move it away" >&2; exit 1; }
  install -d -m 0700 "$(dirname "$key")"
  ssh-keygen -q -t ed25519 -N '' -C "keepwatch-pull-$host_id@$(hostname -s)" -f "$key"
  echo "generated $key"
fi
chmod 0600 "$key"

if [[ ! -s "$token" ]]; then
  [[ -f "$config" ]] || { echo "no Keepwatch config at $config (set KEEPWATCH_CONFIG)" >&2; exit 1; }
  install -d -m 0700 "$(dirname "$token")"
  (cd "$repo" && KEEPWATCH_CONFIG="$config" bun apps/server/src/cli.ts agent-token add "$host_id") > "$token.tmp"
  [[ -s "$token.tmp" ]] || { rm -f "$token.tmp"; echo "agent-token add printed nothing" >&2; exit 1; }
  mv "$token.tmp" "$token"
  echo "created $host_id's agent token ($token)"
fi
chmod 0600 "$token"

if [[ ! -e "$envfile" ]]; then
  install -d -m 0700 "$(dirname "$envfile")"
  {
    echo "KEEPWATCH_DIR=$repo"
    echo "PULL_ARGS=--target $target --identity $key --known-hosts $known --token-file $token"
  } > "$envfile"
  echo "wrote $envfile"
fi

install -D -m 0644 "$repo/contrib/pull/keepwatch-pull@.service" "$units/keepwatch-pull@.service"
install -D -m 0644 "$repo/contrib/pull/keepwatch-pull@.timer" "$units/keepwatch-pull@.timer"
systemctl --user daemon-reload
if [[ $timer == 1 ]]; then systemctl --user enable --now "keepwatch-pull@$host_id.timer"; fi

echo "On $target, in the pull user's ~/.ssh/authorized_keys (one line; add from=\"<this host's addresses>\"):"
echo "restrict,command=\"/usr/local/bin/keepwatch-agent --print\" $(cat "$key.pub")"
echo "Check: systemctl --user start keepwatch-pull@$host_id; journalctl --user -u keepwatch-pull@$host_id -n 5"
