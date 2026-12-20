"""Runs the ingest Caddyfile against a fake Keepwatch: only POST /api/agent/report with a bearer token gets through.

Needs `caddy` on PATH (or CADDY=/path/to/caddy); skipped otherwise. Run with
`uv run --no-project --with pytest pytest contrib/ingest`.
"""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import os
from pathlib import Path
import shutil
import socket
import subprocess
import threading
import time
import urllib.error
import urllib.request

import pytest

CADDY = os.environ.get("CADDY") or shutil.which("caddy")
pytestmark = pytest.mark.skipif(not CADDY, reason="caddy not installed")
CADDYFILE = Path(__file__).with_name("Caddyfile")


class Upstream(BaseHTTPRequestHandler):
    seen = []

    def do_POST(self):
        body = self.rfile.read(int(self.headers.get("content-length", 0)))
        Upstream.seen.append((self.command, self.path, self.headers.get("authorization"), body))
        self.send_response(204)
        self.end_headers()

    do_GET = do_POST

    def log_message(self, *args):
        pass


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


@pytest.fixture(scope="module")
def ingest():
    upstream = ThreadingHTTPServer(("127.0.0.1", 0), Upstream)
    threading.Thread(target=upstream.serve_forever, daemon=True).start()
    port = free_port()
    env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "HOME": os.environ.get("HOME", "/tmp"),
           "KEEPWATCH_INGEST_BIND": "127.0.0.1", "KEEPWATCH_INGEST_PORT": str(port),
           "KEEPWATCH_UPSTREAM": f"127.0.0.1:{upstream.server_port}"}
    proc = subprocess.Popen([CADDY, "run", "--adapter", "caddyfile", "--config", str(CADDYFILE)], env=env,
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        for _ in range(100):
            try:
                socket.create_connection(("127.0.0.1", port), timeout=0.1).close()
                break
            except OSError:
                time.sleep(0.05)
        else:
            pytest.fail("caddy did not start")
        yield f"http://127.0.0.1:{port}"
    finally:
        proc.terminate()
        proc.wait(timeout=10)
        upstream.shutdown()


def call(url, method="POST", auth="Bearer t0k3n", body=b'{"hostId":"box"}'):
    req = urllib.request.Request(url, data=body if method == "POST" else None, method=method)
    if auth:
        req.add_header("Authorization", auth)
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(req, timeout=5) as r:
            return r.status
    except urllib.error.HTTPError as e:
        return e.code


def test_report_with_bearer_is_forwarded(ingest):
    Upstream.seen.clear()
    assert call(f"{ingest}/api/agent/report") == 204
    assert Upstream.seen == [("POST", "/api/agent/report", "Bearer t0k3n", b'{"hostId":"box"}')]


@pytest.mark.parametrize("path,method,auth", [
    ("/api/agent/report", "GET", "Bearer t0k3n"),
    ("/api/agent/report", "POST", None),
    ("/api/agent/report", "POST", "Basic dXNlcjpwYXNz"),
    ("/api/agent/report/../../api/health", "POST", "Bearer t0k3n"),
    ("/api/health", "GET", None),
    ("/mcp", "POST", "Bearer t0k3n"),
    ("/", "GET", None),
])
def test_everything_else_is_404(ingest, path, method, auth):
    Upstream.seen.clear()
    assert call(f"{ingest}{path}", method=method, auth=auth) == 404
    assert Upstream.seen == []


def test_unset_bind_refuses_to_start():
    env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "HOME": os.environ.get("HOME", "/tmp"),
           "KEEPWATCH_INGEST_PORT": str(free_port())}
    result = subprocess.run([CADDY, "run", "--adapter", "caddyfile", "--config", str(CADDYFILE)], env=env,
                            capture_output=True, timeout=30)
    assert result.returncode != 0
    assert b"KEEPWATCH_INGEST_BIND-is-not-set" in result.stderr
