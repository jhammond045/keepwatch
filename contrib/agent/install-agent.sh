#!/usr/bin/env bash
# Build keepwatch-agent from this checkout and install it on a Linux (systemd) or macOS (launchd) host, this one or
# one over ssh. Safe to run again: it updates the binary and the unit, and keeps the host's config and token.
#
#   contrib/agent/install-agent.sh [options] <host-id> [ssh-target]
#
#   --url URL                 Keepwatch server, for a new config (or KEEPWATCH_URL)
#   --interval DURATION       report interval for a new config (default 60s)
#   --token FILE              install this agent token (from `cli.ts agent-token add <host-id>`)
#   --move-token              delete FILE here once it is installed
#   --inventory               add an inventory block (units, Compose folders, code locations)
#   --roots "DIR DIR …"       inventory code roots (implies --inventory; default: the agent's defaults)
#   --user-units VALUE        inventory user_units: lingering, or users "alice,bob" (implies --inventory)
#   --force-config            replace an existing /etc/keepwatch/agent.yaml (the old one is kept as .bak-<time>)
#   --bin-dir DIR             where the binary goes (default /usr/local/bin on Linux, /Library/Keepwatch on macOS)
#   --sudo-password-file FILE for a target whose sudo asks for a password (sent to `sudo -S` on stdin only)
#   --print-config            print the config a new install would get, and stop
#
# The target is root, or a user with sudo (passwordless over ssh, or --sudo-password-file). Without ssh-target it
# installs here, with sudo unless run as root. Env: KEEPWATCH_URL, SSH (default "ssh", e.g. "ssh -F ~/.ssh/lab_config").
set -euo pipefail

usage() { sed -n '5,17p' "$0" | sed 's/^# \{0,1\}//' >&2; exit 2; }
url="${KEEPWATCH_URL:-}" interval=60s token="" move_token=0 inventory=0 roots="" user_units="" force=0
bin_dir="" pwfile="" print_config=0
args=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --url) url="$2"; shift 2 ;;
    --interval) interval="$2"; shift 2 ;;
    --token) token="$2"; shift 2 ;;
    --move-token) move_token=1; shift ;;
    --inventory) inventory=1; shift ;;
    --roots) roots="$2"; inventory=1; shift 2 ;;
    --user-units) user_units="$2"; inventory=1; shift 2 ;;
    --force-config) force=1; shift ;;
    --bin-dir) bin_dir="$2"; shift 2 ;;
    --sudo-password-file) pwfile="$2"; shift 2 ;;
    --print-config) print_config=1; shift ;;
    -h|--help) usage ;;
    --) shift; args+=("$@"); break ;;
    -*) echo "unknown option $1" >&2; usage ;;
    *) args+=("$1"); shift ;;
  esac
done
[[ ${#args[@]} -ge 1 && ${#args[@]} -le 2 ]] || usage
host_id="${args[0]}" target="${args[1]:-}"
die() { echo "install-agent: $*" >&2; exit 1; }

[[ "$host_id" =~ ^[A-Za-z0-9._:@/-]{1,128}$ ]] || die "host id: letters, digits and ._:@/- only"
[[ "$target" != -* ]] || die "ssh target must not start with -"
[[ -z "$url" || "$url" =~ ^https?://[^[:space:]\"\\]+$ ]] || die "--url: an http(s) URL"
[[ "$interval" =~ ^[0-9]+[smh]$ ]] || die "--interval: a duration such as 60s"
[[ -z "$user_units" || "$user_units" =~ ^(lingering|[a-z_][a-z0-9_-]{0,31}(,[a-z_][a-z0-9_-]{0,31})*)$ ]] ||
  die "--user-units: lingering, or login names separated by commas"
[[ -z "$bin_dir" || "$bin_dir" =~ ^/[A-Za-z0-9._/-]+$ ]] || die "--bin-dir: an absolute path"
[[ -z "$token" || -s "$token" ]] || die "--token: $token is missing or empty"
[[ -z "$pwfile" || -r "$pwfile" ]] || die "--sudo-password-file: cannot read $pwfile"

for w in $roots; do [[ "$w" =~ ^[A-Za-z0-9._~/@+-]+$ ]] || die "--roots: $w is not a plain path"; done
yaml_list() { # checked words -> ["a", "b"]
  local out="" w
  for w in $1; do out+="${out:+, }\"$w\""; done
  printf '[%s]' "$out"
}

config() {
  [[ -n "$url" ]] || die "a new config needs --url (or KEEPWATCH_URL)"
  printf 'url: "%s"\nhost_id: "%s"\ntoken_file: /etc/keepwatch/agent.token\ninterval: %s\n' "$url" "$host_id" "$interval"
  if [[ $inventory == 1 ]]; then
    printf 'inventory:\n  units: true\n  compose_dirs: true\n'
    if [[ "$user_units" == lingering ]]; then printf '  user_units: lingering\n'
    elif [[ -n "$user_units" ]]; then printf '  user_units: %s\n' "$(yaml_list "${user_units//,/ }")"
    fi
    if [[ -n "$roots" ]]; then printf '  locations:\n    roots: %s\n' "$(yaml_list "$roots")"
    else printf '  locations: true\n'
    fi
  fi
}

if [[ $print_config == 1 ]]; then config; exit 0; fi

# shellcheck disable=SC2206 # SSH is a command line, split on purpose
ssh_cmd=(${SSH:-ssh})
on_target() { # run a shell command on the target, as the login user
  if [[ -n "$target" ]]; then "${ssh_cmd[@]}" -- "$target" "$1"; else sh -c "$1"; fi
}
put() { # local file -> path on the target
  if [[ -n "$target" ]]; then "${ssh_cmd[@]}" -- "$target" "cat > '$2'" < "$1"; else cp "$1" "$2"; fi
}

here="$(cd "$(dirname "$0")" && pwd)"
repo="$(cd "$here/../.." && pwd)"
# shellcheck disable=SC2016 # expanded on the target
facts="$(on_target 'echo "$(uname -s) $(uname -m) $(id -u)"')" || die "cannot run commands on ${target:-this host}"
read -r os arch uid <<< "$facts"
case "$os/$arch" in
  Linux/x86_64|Linux/amd64) bun_target=bun-linux-x64 ;;
  Linux/aarch64|Linux/arm64) bun_target=bun-linux-arm64 ;;
  Darwin/arm64) bun_target=bun-darwin-arm64 ;;
  Darwin/x86_64) bun_target=bun-darwin-x64 ;;
  *) die "unsupported target: $os $arch" ;;
esac
if [[ $os == Darwin ]]; then bin_dir="${bin_dir:-/Library/Keepwatch}"; else bin_dir="${bin_dir:-/usr/local/bin}"; fi
echo "target: ${target:-this host} ($os $arch, uid $uid); binary $bin_dir/keepwatch-agent"

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
out="${XDG_CACHE_HOME:-$HOME/.cache}/keepwatch/keepwatch-agent-${bun_target#bun-}"
mkdir -p "$(dirname "$out")"
(cd "$repo" && bun build apps/agent/src/index.ts --compile --minify --no-compile-autoload-dotenv \
  --no-compile-autoload-bunfig --target="$bun_target" --outfile "$out") >&2

# Only written over an existing config with --force-config; checked on the target.
new_config=0
if [[ -n "$url" || $force == 1 ]]; then config > "$work/agent.yaml"; new_config=1; fi
if [[ $os == Darwin ]]; then
  sed "s#<string>/Library/Keepwatch/keepwatch-agent</string>#<string>$bin_dir/keepwatch-agent</string>#" \
    "$here/keepwatch-agent.plist" > "$work/service"
else
  sed "s#^ExecStart=/usr/local/bin/keepwatch-agent\$#ExecStart=$bin_dir/keepwatch-agent#" \
    "$here/keepwatch-agent.service" > "$work/service"
fi
# The root part, as one POSIX sh script. $1 is the staging folder on the target.
cat > "$work/install.sh" <<SH
set -eu
stage="\$1"; os=$os; bin_dir='$bin_dir'; force=$force; new_config=$new_config
if [ "\$os" = Darwin ]; then group=wheel; else group=root; fi
cfg=/etc/keepwatch/agent.yaml tok=/etc/keepwatch/agent.token
# Check before changing anything.
if [ ! -f "\$cfg" ] && [ "\$new_config" = 0 ]; then echo "install-agent: no \$cfg on the host: give --url" >&2; exit 1; fi
if [ ! -s "\$stage/agent.token" ] && [ ! -s "\$tok" ]; then
  if [ ! -f "\$cfg" ] || grep -q '^token_file: /etc/keepwatch/agent.token\$' "\$cfg" || [ "\$force" = 1 ]; then
    echo "install-agent: no token on the host (\$tok): give --token" >&2; exit 1
  fi
fi
install -d -m 0755 -o root -g "\$group" /etc/keepwatch "\$bin_dir"
install -m 0755 -o root -g "\$group" "\$stage/keepwatch-agent" "\$bin_dir/keepwatch-agent"
if [ ! -f "\$cfg" ]; then
  install -m 0644 -o root -g "\$group" "\$stage/agent.yaml" "\$cfg"; echo "config: new \$cfg"
elif [ "\$force" = 1 ]; then
  backup="\$cfg.bak-\$(date +%Y%m%d-%H%M%S)"; cp -p "\$cfg" "\$backup"
  install -m 0644 -o root -g "\$group" "\$stage/agent.yaml" "\$cfg"; echo "config: replaced (old one in \$backup)"
else
  echo "config: kept \$cfg"
fi
if [ -s "\$stage/agent.token" ]; then
  install -m 0600 -o root -g "\$group" "\$stage/agent.token" "\$tok"; echo "token: installed"
else
  echo "token: kept"
fi
if [ "\$os" = Darwin ]; then
  install -m 0644 -o root -g wheel "\$stage/service" /Library/LaunchDaemons/keepwatch-agent.plist
  launchctl bootout system/keepwatch-agent 2>/dev/null || true
  launchctl bootstrap system /Library/LaunchDaemons/keepwatch-agent.plist
  launchctl print system/keepwatch-agent | grep -E '^[[:space:]]*(state|pid) ' || true
else
  install -m 0644 -o root -g root "\$stage/service" /etc/systemd/system/keepwatch-agent.service
  systemctl daemon-reload
  systemctl enable keepwatch-agent >/dev/null 2>&1
  systemctl restart keepwatch-agent
  echo "keepwatch-agent: \$(systemctl is-active keepwatch-agent || true)"
fi
SH

# shellcheck disable=SC2016 # expanded on the target
stage="$(on_target 'mktemp -d "${TMPDIR:-/tmp}/keepwatch-agent.XXXXXX"')"
[[ "$stage" =~ ^/[A-Za-z0-9._/-]+$ ]] || die "could not make a staging folder on the target"
cleanup_stage() { on_target "rm -rf '$stage'" || true; }
trap 'cleanup_stage; rm -rf "$work"' EXIT
put "$out" "$stage/keepwatch-agent"
put "$work/service" "$stage/service"
put "$work/install.sh" "$stage/install.sh"
[[ $new_config == 0 ]] || put "$work/agent.yaml" "$stage/agent.yaml"
[[ -z "$token" ]] || put "$token" "$stage/agent.token"
on_target "chmod 0600 '$stage'/*"

if [[ "$uid" == 0 ]]; then
  on_target "sh '$stage/install.sh' '$stage'"
elif [[ -n "$pwfile" ]]; then
  if [[ -n "$target" ]]; then
    "${ssh_cmd[@]}" -- "$target" "sudo -S -p '' sh '$stage/install.sh' '$stage'" < "$pwfile"
  else
    # shellcheck disable=SC2024 # the redirect is the password, for sudo to read
    sudo -S -p '' sh "$stage/install.sh" "$stage" < "$pwfile"
  fi
elif [[ -n "$target" ]]; then
  on_target "sudo -n sh '$stage/install.sh' '$stage'"
else
  sudo sh "$stage/install.sh" "$stage"
fi
if [[ -n "$token" && $move_token == 1 ]]; then rm -f -- "$token"; echo "token: removed $token here"; fi
