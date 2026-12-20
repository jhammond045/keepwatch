"""Tests for keepwatch_pull.py: `uv run --no-project --with pytest pytest contrib` (see contrib/README.md)."""
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import importlib.util
import json
from pathlib import Path
import sys
import threading

import pytest

HERE = Path(__file__).parent
spec = importlib.util.spec_from_file_location("keepwatch_pull", HERE / "keepwatch_pull.py")
kp = importlib.util.module_from_spec(spec)
spec.loader.exec_module(kp)


def iso(ts):
    return datetime.fromtimestamp(ts, timezone.utc).isoformat().replace("+00:00", "Z")


def agent_report(at):
    return {"hostId": "WRONG", "agent": "keepwatch-agent/0.2", "at": at, "intervalSeconds": 999, "hostname": "box",
            "metrics": {"cpuPct": 140, "cpus": 4, "load": [0.1, 0.2, 0.3], "memory": {"used": 1, "total": 2},
                        "filesystems": [{"mount": "/", "type": "ext4", "used": 5, "total": 4},
                                        {"mount": "/", "type": "ext4", "used": 1, "total": 4}]},
            "containers": [{"id": "c1", "name": "web", "state": "running", "image": "nginx", "env": "NEVER"},
                           {"name": "no-state"}],
            "listening": [{"protocol": "tcp", "port": 22, "loopback": False, "process": "sshd", "cmd": "NEVER"},
                          {"protocol": "tcp", "port": 0, "loopback": True}],
            "journal": [{"id": "j1", "time": at, "priority": 4, "message": "disk slow"}],
            "firewall": {"backend": "nft", "rules": []},
            "secrets": "NEVER"}


class Keepwatch(BaseHTTPRequestHandler):
    got = []
    status = 204

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["content-length"])))
        Keepwatch.got.append((self.path, self.headers["authorization"], body))
        self.send_response(Keepwatch.status)
        if Keepwatch.status == 302:
            self.send_header("Location", "/elsewhere")
        self.end_headers()

    def log_message(self, *args):
        pass


@pytest.fixture
def keepwatch():
    server = ThreadingHTTPServer(("127.0.0.1", 0), Keepwatch)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    Keepwatch.got, Keepwatch.status = [], 204
    yield f"http://127.0.0.1:{server.server_port}"
    server.shutdown()


@pytest.fixture
def setup(tmp_path, monkeypatch, keepwatch):
    """Runs main() with a fake ssh that prints `snapshot`."""
    (tmp_path / "token").write_text("s3cret\n")
    box = {}

    def run(snapshot, *extra):
        def fake_ssh(argv):
            box["argv"] = argv
            if isinstance(snapshot, Exception):
                raise snapshot
            return snapshot

        monkeypatch.setattr(kp, "pull", fake_ssh)
        return kp.main(["--host-id", "box", "--target", "pull@box.example.test", "--token-file",
                        str(tmp_path / "token"), "--url", keepwatch, "--state-dir", str(tmp_path / "state"),
                        "--identity", str(tmp_path / "key"), "--known-hosts", str(tmp_path / "known"), *extra])

    return run, tmp_path / "state" / "last.json", box


def test_cleaned_report_matches_the_agent_schema():
    # testdata/report.json is also parsed by the server's agent report schema (apps/server/test/contrib-feeds.test.ts).
    at = "2026-01-01T12:00:00.000Z"
    report = kp.clean_report(agent_report(at), "box", kp.parse_time(at) + 30, 300, 60)
    assert report == json.loads((HERE / "testdata/report.json").read_text())


def test_agent_print_report_is_cleaned_and_posted(setup):
    run, last, box = setup
    assert run(agent_report(iso(kp.time.time()))) == 0
    (path, auth, body), = Keepwatch.got
    assert path == "/api/agent/report" and auth == "Bearer s3cret"
    assert body["hostId"] == "box" and body["intervalSeconds"] == 60 and body["agent"] == "keepwatch-agent/0.2"
    assert "NEVER" not in json.dumps(body) and "secrets" not in body
    assert body["metrics"]["cpuPct"] == 100
    assert body["metrics"]["filesystems"] == [{"mount": "/", "type": "ext4", "used": 4, "total": 4}]
    assert body["containers"] == [{"image": "nginx", "id": "c1", "name": "web", "state": "running", "ports": []}]
    assert body["listening"] == [{"protocol": "tcp", "port": 22, "loopback": False, "process": "sshd"}]
    assert body["journal"][0]["id"] == "j1" and body["firewall"] == {"backend": "nft", "rules": []}
    state = json.loads(last.read_text())
    assert state["ok"] and state["keepwatch_status"] == 204 and state["last_ok"] == state["at"]
    assert last.stat().st_mode & 0o777 == 0o600 and last.parent.stat().st_mode & 0o777 == 0o700
    argv = box["argv"]
    assert argv[:3] == ["ssh", "-F", "/dev/null"] and argv[-4:] == ["--", "pull@box.example.test",
                                                                   "keepwatch-agent", "--print"]
    assert "HostKeyAlias=box.example.test" in argv and "StrictHostKeyChecking=yes" in argv


def test_problems_become_stable_journal_lines(setup):
    run, last, _ = setup
    snap = lambda probs: {"report": agent_report(iso(kp.time.time())), "boot_id": "b1", "problems": probs}
    p1 = {"key": "unit:web", "priority": 3, "message": "web is down"}
    p2 = {"key": "disk", "priority": 9, "message": "disk full"}
    run(snap([p1, p2, {"key": "", "message": "ignored"}]))
    lines = Keepwatch.got[-1][2]["journal"][1:]
    assert [(line["priority"], line["unit"], line["message"]) for line in lines] == [
        (3, "keepwatch-pull", "web is down"), (4, "keepwatch-pull", "disk full")]
    run(snap([p1]))
    again = Keepwatch.got[-1][2]["journal"][1:]
    assert again == lines[:1]  # same id and first-seen time
    assert json.loads(last.read_text())["seen"] == {lines[0]["id"]: json.loads(last.read_text())["seen"][lines[0]["id"]]}
    assert json.loads(last.read_text())["problems"] == ["web is down"]


def test_stale_or_bad_reports_are_refused_and_last_ok_kept(setup):
    run, last, _ = setup
    assert run(agent_report(iso(kp.time.time()))) == 0
    good = json.loads(last.read_text())["last_ok"]
    for bad, why in [(agent_report(iso(kp.time.time() - 301)), "stale"),
                     (agent_report(iso(kp.time.time() + 600)), "future"),
                     (agent_report("2026-01-01T00:00:00"), "time zone"),
                     ({**agent_report(""), "at": None}, "no `at`"),
                     ([1, 2], "not an object"),
                     (RuntimeError("ssh exit 255: Host key verification failed."), "Host key")]:
        assert run(bad) == 1
        state = json.loads(last.read_text())
        assert why in state["error"] and state["last_ok"] == good and not state["ok"]
    assert len(Keepwatch.got) == 1


def test_keepwatch_refusal_is_a_failure(setup):
    run, last, _ = setup
    Keepwatch.status = 401
    assert run(agent_report(iso(kp.time.time()))) == 1
    assert json.loads(last.read_text())["keepwatch_status"] == 401


def test_hook_adds_problems_and_state(setup, tmp_path):
    run, last, _ = setup
    hook = tmp_path / "hook.py"
    hook.write_text("def problems(snap):\n    return [('fw', 2, 'firewall off')] if not snap['facts']['fw'] else []\n"
                    "def state(snap):\n    return {'boot_id': 'b9', 'fw': snap['facts']['fw']}\n")
    assert run({"report": agent_report(iso(kp.time.time())), "facts": {"fw": False}}, "--hook", str(hook),
               "--journal-unit", "site-health") == 0
    line = Keepwatch.got[-1][2]["journal"][-1]
    assert line["unit"] == "site-health" and line["priority"] == 2
    assert line["id"] == kp.hashlib.sha256(b"b9|fw").hexdigest()[:32]
    state = json.loads(last.read_text())
    assert state["fw"] is False and state["boot_id"] == "b9" and state["problems"] == ["firewall off"]


def test_print_sends_nothing(setup, capsys):
    run, last, _ = setup
    assert run(agent_report(iso(kp.time.time())), "--print") == 0
    assert json.loads(capsys.readouterr().out)["hostId"] == "box"
    assert Keepwatch.got == [] and not last.exists()


def test_pull_caps_output_and_reports_ssh_errors():
    big = [sys.executable, "-c", f"print('x' * {kp.MAX_BYTES + 10})"]
    with pytest.raises(RuntimeError, match="256 KiB"):
        kp.pull(big)
    fail = [sys.executable, "-c", "import sys; print('Permission denied (publickey).', file=sys.stderr); sys.exit(255)"]
    with pytest.raises(RuntimeError, match="ssh exit 255: Permission denied"):
        kp.pull(fail)
    ok = [sys.executable, "-c", "print('{\"a\": 1}')"]
    assert kp.pull(ok) == {"a": 1}


def test_arguments_are_checked(tmp_path):
    for bad in (["--host-id", "bad id", "--target", "a@b"], ["--host-id", "box", "--target", "-oProxyCommand=x"],
                ["--host-id", "box", "--target", "a@b", "--interval", "5"]):
        with pytest.raises(SystemExit):
            kp.main(bad)


def test_defaults_follow_the_host_id(monkeypatch, tmp_path):
    seen = {}
    monkeypatch.setattr(kp, "pull", lambda argv: seen.setdefault("argv", argv) and {})
    monkeypatch.setattr(kp.Path, "home", staticmethod(lambda: tmp_path))
    assert kp.main(["--host-id", "box", "--target", "pull@box"]) == 1
    argv = " ".join(seen["argv"])
    assert f"-i {tmp_path}/.ssh/keepwatch-pull-box" in argv
    assert f"UserKnownHostsFile={tmp_path}/.ssh/known_hosts.keepwatch-pull-box" in argv
    assert (tmp_path / ".local/state/keepwatch-pull/box/last.json").exists()


def test_pull_deadline_and_full_stderr():
    with pytest.raises(RuntimeError, match="ssh timed out"):
        kp.pull([sys.executable, "-c", "import time; time.sleep(5)"], timeout=0.1)
    assert kp.pull([sys.executable, "-c", "import sys; sys.stderr.write('e'*500000); print('{}')"]) == {}


def test_post_refuses_redirects(keepwatch, tmp_path):
    token = tmp_path / "token"
    token.write_text("test-token")
    Keepwatch.status = 302
    assert kp.post(keepwatch, token, {}) == 302
