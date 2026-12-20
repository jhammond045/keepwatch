"""Checks install-agent.sh's config and argument handling without a target (`--print-config`).

The install itself (root, sudo with and without a password, kept config and token, macOS layout) was exercised
against throwaway sshd containers; see README.md. Run with `uv run --no-project --with pytest pytest contrib/agent`.
"""
from pathlib import Path
import subprocess

import pytest

SCRIPT = Path(__file__).with_name("install-agent.sh")


def run(*args):
    return subprocess.run(["bash", str(SCRIPT), *args], capture_output=True, text=True, env={"PATH": "/usr/bin:/bin"})


def test_plain_config():
    r = run("--print-config", "--url", "https://kw.example.test", "pve:qemu:122")
    assert r.returncode == 0, r.stderr
    assert r.stdout == ('url: "https://kw.example.test"\nhost_id: "pve:qemu:122"\n'
                        "token_file: /etc/keepwatch/agent.token\ninterval: 60s\n")


def test_inventory_block():
    r = run("--print-config", "--url", "http://100.64.0.1:8763", "--interval", "2m", "--roots", "~/src /srv /www",
            "--user-units", "alice,bob", "box")
    assert r.returncode == 0, r.stderr
    assert r.stdout.endswith('interval: 2m\ninventory:\n  units: true\n  compose_dirs: true\n'
                             '  user_units: ["alice", "bob"]\n  locations:\n    roots: ["~/src", "/srv", "/www"]\n')
    r = run("--print-config", "--url", "http://kw", "--inventory", "--user-units", "lingering", "box")
    assert r.stdout.endswith("  user_units: lingering\n  locations: true\n")


@pytest.mark.parametrize("args,message", [
    (["box"], "a new config needs --url"),
    (["--url", "ftp://x", "box"], "--url"),
    (["--url", 'http://x"y', "box"], "--url"),
    (["--url", "http://x", "bad id"], "host id"),
    (["--url", "http://x", "box", "-oProxyCommand=x"], "unknown option"),
    (["--url", "http://x", "--", "box", "-oProxyCommand=x"], "must not start with -"),
    (["--url", "http://x", "--roots", "/srv /a$(id)", "box"], "not a plain path"),
    (["--url", "http://x", "--user-units", "Root", "box"], "--user-units"),
    (["--url", "http://x", "--interval", "soon", "box"], "--interval"),
    (["--url", "http://x", "--token", "/nonexistent", "box"], "--token"),
    (["--bogus", "box"], "unknown option"),
])
def test_bad_input_is_refused(args, message):
    r = run("--print-config", *args)
    assert r.returncode != 0 and message in r.stderr
