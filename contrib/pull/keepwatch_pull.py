#!/usr/bin/env python3
# /// script
# requires-python = ">=3.10"
# dependencies = []
# ///
"""Pull one agent report over SSH from a host that can't reach Keepwatch, and post it for that host.

For a host that may not open connections to the Keepwatch server (a locked-down tailnet tag, a DMZ box, an outbound
firewall). The Keepwatch host connects out instead, on a timer: `ssh TARGET COMMAND` must print one JSON document,
either an agent report (`keepwatch-agent --print`) or `{"report": {...}, "problems": [...]}`. Pin the key on the
remote side to a forced command that prints only that (see README.md).

The output is untrusted: at most 256 KiB, the report's own `at` must be recent (Keepwatch judges freshness by when a
report arrives, so a stuck producer would otherwise look healthy), only fields an agent report has are copied, and
`hostId` is forced to --host-id. Each problem becomes a journal line with an ID that stays the same while the problem
lasts. The report goes to Keepwatch with that host's agent token, which never leaves this machine. The outcome goes
to STATE_DIR/last.json (0600) for other checks to read.

Exit status 0 when Keepwatch accepted the report, 1 otherwise (one line on stderr, never the snapshot's content).
"""
import argparse
import datetime
import hashlib
import json
import os
from pathlib import Path
import re
import runpy
import selectors
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request

MAX_BYTES = 256 * 1024  # Keepwatch's own cap for one report
REPORT_FIELDS = ("hostname", "interfaces", "containers", "listening", "firewall", "journal", "disks", "metrics",
                 "skipped", "inventory")
HOST_ID = re.compile(r"[A-Za-z0-9._:@/-]{1,128}")
JOURNAL_MAX = 200


def log(msg):
    print(f"keepwatch-pull: {msg}", file=sys.stderr, flush=True)


def ssh_argv(args):
    """No ssh config, no agent, no forwarding, one pinned key and host key: only this one command can run."""
    alias = args.host_key_alias or args.target.rpartition("@")[2]
    return ["ssh", "-F", "/dev/null", "-i", str(args.identity), "-o", "IdentitiesOnly=yes",
            "-o", "IdentityAgent=none", "-o", f"UserKnownHostsFile={args.known_hosts}",
            "-o", "GlobalKnownHostsFile=/dev/null", "-o", "StrictHostKeyChecking=yes",
            "-o", f"HostKeyAlias={alias}", "-o", "UpdateHostKeys=no", "-o", "BatchMode=yes",
            "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=10", "-o", "ForwardAgent=no",
            "-o", "ForwardX11=no", "-o", "ClearAllForwardings=yes", "-o", "RequestTTY=no",
            "-o", "ControlMaster=no", "-o", "ControlPath=none", "-o", "PermitLocalCommand=no",
            *(["-p", str(args.port)] if args.port else []), "--", args.target, *args.command]


def pull(argv, timeout=30):
    p = subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                         env={"PATH": "/usr/bin:/bin", "LANG": "C"})
    deadline = time.monotonic() + timeout
    out, err = bytearray(), bytearray()
    try:
        # Drain both pipes concurrently. A silent peer or a full stderr pipe must not defeat the deadline.
        with selectors.DefaultSelector() as pipes:
            for stream in (p.stdout, p.stderr):
                pipes.register(stream, selectors.EVENT_READ)
            while pipes.get_map():
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise RuntimeError("ssh timed out")
                for key, _ in pipes.select(remaining):
                    chunk = os.read(key.fd, min(16384, MAX_BYTES + 1 - len(out)))
                    if not chunk:
                        pipes.unregister(key.fd)
                    elif key.fileobj is p.stdout:
                        out.extend(chunk)
                        if len(out) > MAX_BYTES:
                            raise RuntimeError("snapshot larger than 256 KiB")
                    else:
                        err.extend(chunk[:4096 - len(err)])
        p.wait(timeout=max(0, deadline - time.monotonic()))
    except subprocess.TimeoutExpired:
        raise RuntimeError("ssh timed out") from None
    finally:
        p.stdout.close()
        p.stderr.close()
        if p.poll() is None:
            p.kill()
            p.wait()
    if p.returncode != 0:
        first = err.decode("utf-8", "replace").strip().splitlines()[:1]
        raise RuntimeError(f"ssh exit {p.returncode}: {first[0][:200] if first else 'no message'}")
    return json.loads(out.decode("utf-8"))


def s(v, n):
    return v[:n] if isinstance(v, str) else None


def num(v):
    return v if isinstance(v, (int, float)) and not isinstance(v, bool) and v >= 0 else None


def parse_time(ts):
    if not isinstance(ts, str) or not ts:
        raise ValueError("report has no `at` time")
    try:
        dt = datetime.datetime.fromisoformat(ts.replace("Z", "+00:00"))
    except ValueError:
        raise ValueError(f"report `at` is not a time: {ts[:40]}") from None
    if dt.tzinfo is None:
        raise ValueError("report `at` has no time zone")
    return dt.timestamp()


def clean_metrics(m):
    out = {}
    for k in ("cpuPct", "cpus", "uptimeSeconds"):
        if num(m.get(k)) is not None:
            out[k] = min(100, m[k]) if k == "cpuPct" else m[k]
    if isinstance(m.get("load"), list) and len(m["load"]) == 3 and all(num(x) is not None for x in m["load"]):
        out["load"] = m["load"]
    mem = m.get("memory")
    if isinstance(mem, dict) and isinstance(mem.get("used"), int) and isinstance(mem.get("total"), int):
        out["memory"] = {"used": max(0, mem["used"]), "total": max(0, mem["total"])}
    fss, mounts = [], set()
    for f in (m.get("filesystems") or [])[:32]:
        if (isinstance(f, dict) and s(f.get("mount"), 128) and f["mount"] not in mounts
                and isinstance(f.get("used"), int) and isinstance(f.get("total"), int)):
            mounts.add(f["mount"])
            total = max(0, f["total"])
            fss.append({"mount": f["mount"][:128], "type": s(f.get("type"), 32) or "?",
                        "used": min(max(0, f["used"]), total), "total": total})
    if fss:
        out["filesystems"] = fss
    return out


def clean_containers(items):
    out = []
    for c in items[:300]:
        if isinstance(c, dict) and s(c.get("name"), 128) and s(c.get("state"), 20):
            e = {k: c[k] for k in ("image", "composeProject", "composeService", "composeDir") if isinstance(c.get(k), str)}
            e.update(id=s(c.get("id"), 64) or "", name=c["name"][:128], state=c["state"][:20],
                     ports=c["ports"] if isinstance(c.get("ports"), list) else [])
            out.append(e)
    return out


def clean_listening(items):
    out = []
    for item in items[:500]:
        if (isinstance(item, dict) and isinstance(item.get("port"), int) and 0 < item["port"] < 65536
                and isinstance(item.get("loopback"), bool)):
            e = {"protocol": item.get("protocol") if item.get("protocol") in ("tcp", "udp") else "tcp",
                 "port": item["port"], "loopback": item["loopback"]}
            if s(item.get("process"), 32):
                e["process"] = item["process"][:32]
            if isinstance(item.get("peers"), list):
                e["peers"] = [p for p in item["peers"] if isinstance(p, str)][:32]
            out.append(e)
    return out


def clean_report(report, host_id, now, max_age, interval):
    """The fields an agent report has. Keepwatch validates every one of them again."""
    if not isinstance(report, dict):
        raise ValueError("report is not an object")
    at = s(report.get("at"), 40)
    age = now - parse_time(at)
    if age > max_age:
        raise ValueError(f"report is stale ({int(age)}s old)")
    if age < -120:
        raise ValueError(f"report time is {int(-age)}s in the future")
    out = {"hostId": host_id, "agent": s(report.get("agent"), 40) or "keepwatch-pull", "at": at,
           "intervalSeconds": interval}
    for k in REPORT_FIELDS:
        if k in report:
            out[k] = report[k]
    if isinstance(out.get("hostname"), str):
        out["hostname"] = out["hostname"][:128]
    else:
        out.pop("hostname", None)
    if isinstance(out.get("metrics"), dict):
        out["metrics"] = clean_metrics(out["metrics"])
    if isinstance(out.get("containers"), list):
        out["containers"] = clean_containers(out["containers"])
    if isinstance(out.get("listening"), list):
        out["listening"] = clean_listening(out["listening"])
    return out


def snapshot_problems(snapshot):
    """Problems the remote side listed itself: `[{"key": "...", "priority": 3, "message": "..."}]`."""
    out = []
    for p in snapshot.get("problems") or []:
        if isinstance(p, dict) and s(p.get("key"), 128) and s(p.get("message"), 500):
            prio = p.get("priority") if isinstance(p.get("priority"), int) and 0 <= p["priority"] <= 7 else 4
            out.append((p["key"], prio, p["message"]))
    return out


def journal(problems, scope, seen, now, unit):
    """One journal line per problem; its ID and time stay the same while the problem lasts (within `scope`)."""
    lines = []
    for key, prio, msg in problems:
        jid = hashlib.sha256(f"{scope}|{key}".encode()).hexdigest()[:32]
        first = seen.get(jid) or now
        seen[jid] = first
        lines.append({"id": jid, "time": time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime(first)),
                      "priority": prio, "unit": unit, "message": msg[:500]})
    return lines


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def post(url, token_file, report):
    token = Path(token_file).read_text().strip()
    req = urllib.request.Request(f"{url.rstrip('/')}/api/agent/report", data=json.dumps(report).encode(),
                                 method="POST",
                                 headers={"authorization": f"Bearer {token}", "content-type": "application/json"})
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    try:
        with opener.open(req, timeout=15) as r:
            return r.status
    except urllib.error.HTTPError as e:
        return e.code


def save(folder, state):
    folder.mkdir(parents=True, mode=0o700, exist_ok=True)
    with tempfile.NamedTemporaryFile("w", dir=folder, prefix=".last.json.", delete=False) as f:
        try:
            os.fchmod(f.fileno(), 0o600)
            json.dump(state, f, indent=1)
            f.flush()
            os.fsync(f.fileno())
            os.replace(f.name, folder / "last.json")
        finally:
            Path(f.name).unlink(missing_ok=True)


def load_hook(path):
    """A Python file of yours with `problems(snapshot)` -> [(key, priority, message)] and/or `state(snapshot)` -> dict."""
    if not path:
        return {}
    ns = runpy.run_path(str(path))
    return {k: ns[k] for k in ("problems", "state") if callable(ns.get(k))}


def parser():
    home = Path.home()
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--host-id", required=True, help="the Keepwatch host ID the report is for (and the token's name)")
    p.add_argument("--target", required=True, help="ssh destination, user@host")
    p.add_argument("--port", type=int, help="ssh port")
    p.add_argument("--identity", type=Path, help="private key for this pull only (default ~/.ssh/keepwatch-pull-ID)")
    p.add_argument("--known-hosts", type=Path, help="the remote host key, pinned (default ~/.ssh/known_hosts.keepwatch-pull-ID)")
    p.add_argument("--host-key-alias", help="name of the host in the known-hosts file (default: the target's host)")
    p.add_argument("--command", nargs="+", default=["keepwatch-agent", "--print"],
                   help="remote command (default: keepwatch-agent --print; a forced command ignores it)")
    p.add_argument("--token-file", type=Path, help="the host's agent token (default ~/.config/keepwatch/agent-ID.token)")
    p.add_argument("--url", default="http://127.0.0.1:8762", help="Keepwatch (default http://127.0.0.1:8762)")
    p.add_argument("--state-dir", type=Path, help="where last.json goes (default ~/.local/state/keepwatch-pull/ID)")
    p.add_argument("--interval", type=int, default=60, help="seconds between pulls, as the timer runs it (default 60)")
    p.add_argument("--max-age", type=int, default=300, help="refuse reports older than this many seconds (default 300)")
    p.add_argument("--journal-unit", default="keepwatch-pull", help="unit name for problem journal lines")
    p.add_argument("--hook", type=Path, help="Python file with problems(snapshot) and/or state(snapshot)")
    p.add_argument("--print", action="store_true", help="print the cleaned report instead of posting it")
    p.set_defaults(home=home)
    return p


def main(argv=None):
    p = parser()
    args = p.parse_args(argv)
    if not HOST_ID.fullmatch(args.host_id):
        p.error("--host-id: letters, digits and ._:@/- only")
    if args.target.startswith("-"):
        p.error("--target must not start with -")
    if not 10 <= args.interval <= 86400:
        p.error("--interval: 10 to 86400 seconds")
    safe = args.host_id.replace("/", "_")
    args.identity = args.identity or args.home / f".ssh/keepwatch-pull-{safe}"
    args.known_hosts = args.known_hosts or args.home / f".ssh/known_hosts.keepwatch-pull-{safe}"
    args.token_file = args.token_file or args.home / f".config/keepwatch/agent-{safe}.token"
    args.state_dir = args.state_dir or args.home / f".local/state/keepwatch-pull/{safe}"
    os.umask(0o077)
    hook = load_hook(args.hook)

    now = time.time()
    try:
        prev = json.loads((args.state_dir / "last.json").read_text())
    except (OSError, ValueError):
        prev = {}
    state = {"at": int(now), "ok": False}
    try:
        snap = pull(ssh_argv(args))
        if not isinstance(snap, dict):
            raise ValueError("snapshot is not an object")
        wrapped = isinstance(snap.get("report"), dict)
        report = clean_report(snap["report"] if wrapped else snap, args.host_id, now, args.max_age, args.interval)
        probs = snapshot_problems(snap) if wrapped else []
        if "problems" in hook:
            probs += hook["problems"](snap)
        if "state" in hook:
            state.update(hook["state"](snap))
        scope = s(state.get("boot_id"), 64) or s(snap.get("boot_id"), 64) or "?"
        seen = {k: v for k, v in (prev.get("seen") or {}).items() if isinstance(v, (int, float))}
        lines = journal(probs, scope, seen, now, args.journal_unit)
        if lines:
            own = report.get("journal") if isinstance(report.get("journal"), list) else []
            report["journal"] = (own + lines)[-JOURNAL_MAX:]
        if args.print:
            print(json.dumps(report, indent=1))
            return 0
        status = post(args.url, args.token_file, report)
        live = {line["id"] for line in lines}
        state.update({"ok": 200 <= status < 300, "keepwatch_status": status, "snapshot_at": report["at"],
                      "problems": [m for _, _, m in probs], "seen": {k: v for k, v in seen.items() if k in live}})
        if not state["ok"]:
            log(f"Keepwatch answered {status}")
    except Exception as e:  # one line, never the snapshot's content
        state["error"] = f"{type(e).__name__}: {str(e)[:200]}"
        log(state["error"])
        if args.print:
            return 1
    state["last_ok"] = int(now) if state["ok"] else prev.get("last_ok")
    save(args.state_dir, state)
    return 0 if state["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
