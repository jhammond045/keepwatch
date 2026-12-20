"""Tests for keepwatch_discovery.py: `uv run --no-project --with pytest pytest contrib` (see contrib/README.md)."""
import argparse
from datetime import datetime, timezone
import importlib.util
import json
from pathlib import Path
from types import SimpleNamespace

import pytest

HERE = Path(__file__).parent
spec = importlib.util.spec_from_file_location("keepwatch_discovery", HERE / "keepwatch_discovery.py")
d = importlib.util.module_from_spec(spec)
spec.loader.exec_module(d)

NOW = datetime(2026, 1, 1, 12, 0, tzinfo=timezone.utc)
NIC = {"ifname": "eth0", "link_type": "ether", "address": "02:00:5e:10:00:01", "addr_info": [{"local": "192.0.2.4"}]}


def printer():
    return SimpleNamespace(
        server="office.local.", parsed_addresses=lambda: ["fe80::1", "192.0.2.40"],
        properties={b"ty": b"LaserJet", b"token": b"NEVER", b"adminurl": b"NEVER"},
    )


def sample_feed(tmp_path):
    """The feed testdata/feed.json holds, built from invented command output."""
    (tmp_path / "eth0").mkdir()
    observations = list(d.interfaces("studio", [NIC], net=tmp_path))
    observations += d.tailscale({"Self": {"HostName": "studio", "ID": "n1", "TailscaleIPs": ["100.64.0.2"]}}, False)
    observations.append(d.advertised("_ipp._tcp.local.", "Office Laser._ipp._tcp.local.", printer()))
    services = list(d.units("studio", "user", [{"unit": "syncthing.service", "sub": "running"}]))
    servers = {"srv0": {"listen": [":443"], "routes": [{"match": [{"host": ["wiki.example.test"]}]}]}}
    apps = list(d.caddy("studio", servers))
    return d.feed(NOW, observations, services, apps)


def test_feed_matches_the_documented_shape(tmp_path):
    # testdata/feed.json is also parsed by the server's own feed parser (apps/server/test/contrib-feeds.test.ts).
    expected = json.loads((HERE / "testdata/feed.json").read_text())
    assert sample_feed(tmp_path) == expected


def test_mdns_reads_only_model_fields():
    info = printer()
    result = d.advertised("_ipp._tcp.local.", "Ink._ipp._tcp.local.", info)
    assert result["name"] == "Ink" and result["model"] == "LaserJet" and result["ip"] == "192.0.2.40"
    assert "NEVER" not in json.dumps(result)
    both = d.advertised("_ipps._tcp.local.", "Ink._ipps._tcp.local.", info)
    assert result["id"] == both["id"]


def test_caddy_static_host_names_only():
    route = {"match": [{"host": ["portal.example.org", "*.example.org", "user@example.org", "bad/name.example.org"],
                        "path": ["/NEVER"]}],
             "handle": [{"handler": "reverse_proxy", "headers": {"Authorization": "NEVER"}}]}
    servers = {"a": {"listen": [":443"], "routes": [{"handle": [{"handler": "subroute", "routes": [route]}]}, route]},
               "b": {"listen": [":8080"], "routes": [route]}}
    apps = list(d.caddy("node", servers))
    assert [a["urls"] for a in apps] == [[{"kind": "lan", "url": "https://portal.example.org"}]]
    assert "NEVER" not in json.dumps(apps)


def test_caddy_tailnet_domains():
    servers = {"a": {"listen": [":443"], "routes": [{"match": [{"host": ["a.lab.example.test", "b.tail0.ts.net",
                                                                         "c.example.test"]}]}]}}
    kinds = {a["name"]: a["urls"][0]["kind"] for a in d.caddy("node", servers, ["lab.example.test"])}
    assert kinds == {"a.lab.example.test": "tailnet", "b.tail0.ts.net": "tailnet", "c.example.test": "lan"}


def test_unit_allowlist():
    items = [{"unit": unit, "sub": "running", "description": "NEVER"}
             for unit in ["web.service", "app@NEVER.service", "run-NEVER.service"]]
    items.append({"unit": "idle.service", "sub": "exited"})
    result = list(d.units("node", "system", items))
    assert [r["name"] for r in result] == ["system/web.service"]
    assert "NEVER" not in json.dumps(result)


def test_tailscale_peers_need_opt_in():
    node = {"HostName": "local", "ID": "n1", "TailscaleIPs": ["100.64.0.2"], "PublicKey": "NEVER"}
    status = {"Self": node, "Peer": {"remote": {**node, "Online": True, "ID": "n2"},
                                     "off": {**node, "Online": False, "ID": "n3"}}}
    ours = list(d.tailscale(status, False))
    assert len(ours) == 1 and "NEVER" not in json.dumps(ours)
    assert len(list(d.tailscale(status, True))) == 2


def test_virtual_interfaces_are_skipped(tmp_path):
    rows = [NIC, {**NIC, "ifname": "veth123"}, {**NIC, "ifname": "lo", "link_type": "loopback"}]
    assert [i["name"] for i in d.interfaces("node", rows, net=tmp_path)] == ["node · eth0"]


def test_publish_is_atomic_and_private(tmp_path):
    path = tmp_path / "state" / "feed.json"
    d.publish(path, {"a": 1})
    path.write_text("old")  # a reader holding the old inode keeps it; the rename replaces it
    d.publish(path, {"a": 2})
    assert json.loads(path.read_text()) == {"a": 2}
    assert path.stat().st_mode & 0o777 == 0o600
    assert path.parent.stat().st_mode & 0o777 == 0o700
    assert [p.name for p in path.parent.iterdir()] == ["feed.json"]


def test_caddy_admin_must_be_loopback():
    assert d.loopback_endpoint("127.0.0.1:2019") == ("127.0.0.1", 2019)
    assert d.loopback_endpoint("[::1]:2020") == ("::1", 2020)
    for bad in ("192.0.2.1:2019", "localhost:2019", "127.0.0.1", "127.0.0.1:0"):
        with pytest.raises(argparse.ArgumentTypeError):
            d.loopback_endpoint(bad)


def test_cli_end_to_end_without_live_sources(tmp_path, capsys):
    config = {"apps": {"http": {"servers": {"s": {"listen": [":80"], "routes": [
        {"match": [{"host": ["wiki.example.test"]}]}]}}}}}
    (tmp_path / "caddy.json").write_text(json.dumps(config))
    out = tmp_path / "out" / "discovery.json"
    d.main(["--host", "studio", "--output", str(out), "--no-interfaces", "--no-tailscale", "--no-systemd",
            "--caddy-json", str(tmp_path / "caddy.json")])
    data = json.loads(out.read_text())
    assert data["apps"][0]["urls"] == [{"kind": "lan", "url": "http://wiki.example.test"}]
    assert data["observations"] == [] and data["services"] == []
    with pytest.raises(SystemExit, match="Last snapshot retained"):
        d.main(["--output", str(out), "--no-interfaces", "--no-tailscale", "--no-systemd"])
    assert json.loads(out.read_text()) == data
    with pytest.raises(SystemExit):
        d.main(["--host", "bad host", "--output", str(out)])
