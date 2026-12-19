import json
from pathlib import Path
import runpy
import tempfile
from types import SimpleNamespace
import unittest

adapter = runpy.run_path(str(Path(__file__).with_name("inventory-discovery.py")))


class DiscoveryTests(unittest.TestCase):
    def test_macos_print_and_airplay_fields(self):
        info = SimpleNamespace(
            server="office.local.", parsed_addresses=lambda: ["fe80::1", "192.0.2.1"],
            properties={b"ty": b"USB printer", b"token": b"NEVER", b"adminurl": b"NEVER"},
        )
        name = "Ink._ipp._tcp.local."
        result = adapter["advertised"]("_ipp._tcp.local.", name, info)
        self.assertEqual(result["name"], "Ink")
        self.assertEqual(result["model"], "USB printer")
        self.assertNotIn("NEVER", json.dumps(result))
        info.parsed_addresses = lambda: ["192.0.2.5"]
        both = adapter["advertised"]("_ipps._tcp.local.", name.replace("_ipp", "_ipps"), info)
        self.assertEqual(result["id"], both["id"])

    def test_only_static_host_matches_from_caddy(self):
        route = {"match": [{"host": ["portal.example.org", "*.example.org", "user@example.org",
                                    "bad/name.example.org"], "path": ["/NEVER"]}],
                 "handle": [{"handler": "reverse_proxy", "headers": {"Authorization": "NEVER"}}]}
        servers = {"a": {"listen": [":443"], "routes": [
            {"handle": [{"handler": "subroute", "routes": [route]}]}, route]}}
        apps = list(adapter["caddy"]("node", servers))
        self.assertEqual(len(apps), 1)
        self.assertEqual(apps[0]["urls"][0]["url"], "https://portal.example.org")
        self.assertNotIn("NEVER", json.dumps(apps))

    def test_unit_allowlist(self):
        items = [{"unit": unit, "sub": "running", "description": "NEVER"}
                 for unit in ["web.service", "app@NEVER.service", "run-NEVER.service"]]
        result = list(adapter["units"]("node", "system", items))
        self.assertEqual(len(result), 1)
        self.assertEqual(result[0]["name"], "system/web.service")
        self.assertNotIn("NEVER", json.dumps(result))

    def test_tailscale_peers_require_opt_in(self):
        node = {"HostName": "local", "ID": "n1", "TailscaleIPs": ["100.64.0.2"], "PublicKey": "NEVER"}
        status = {"Self": node, "Peer": {"remote": {**node, "Online": True, "ID": "n2"}}}
        ours = list(adapter["tailscale"](status, False))
        self.assertEqual(len(ours), 1)
        self.assertNotIn("NEVER", json.dumps(ours))
        self.assertEqual(len(list(adapter["tailscale"](status, True))), 2)

    def test_interfaces_and_atomic_private_snapshot(self):
        nic = {"ifname": "eth0", "link_type": "ether", "address": "00:AA:BB:CC:DD:EE",
               "addr_info": [{"local": "192.0.2.4"}]}
        items = list(adapter["interfaces"]("node", [nic, {**nic, "ifname": "veth123"}]))
        self.assertEqual(len(items), 1)
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "feed.json"
            adapter["publish"](path, items)
            self.assertEqual(json.loads(path.read_text()), items)
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)


if __name__ == "__main__":
    unittest.main()
