#!/usr/bin/env python3
"""One local, read-only snapshot. No remote admin API, probes, or agent credentials."""
import argparse
from datetime import datetime, timezone
from hashlib import sha256
from http.client import HTTPConnection
from ipaddress import ip_address
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time


def key(source, *parts):
    digest = sha256(json.dumps(parts).encode()).hexdigest()[:24]
    return f"{source}:{digest}"


def text(value):
    if isinstance(value, bytes):
        value = value.decode(errors="replace")
    if not isinstance(value, str):
        return ""
    return " ".join(value.split())[:128]


def address(values):
    for raw in values:
        try:
            ip = ip_address(raw)
        except ValueError:
            continue
        if ip.version == 4 and not (ip.is_loopback or ip.is_multicast or ip.is_unspecified):
            return str(ip)


def command(*args):
    result = subprocess.run(args, timeout=8, capture_output=True, check=True)
    return json.loads(result.stdout)


def interfaces(host, rows):
    for row in rows:
        name, mac = row.get("ifname", ""), row.get("address", "")
        if (row.get("link_type") != "ether" or not re.fullmatch(r"(?:[a-fA-F0-9]{2}:){5}[a-fA-F0-9]{2}", mac)
                or name.startswith(("veth", "br-", "docker", "virbr", "podman", "cni", "flannel"))):
            continue
        ip = address(a.get("local") for a in row.get("addr_info", []))
        if ip:
            yield dict(id=key("interface", host, name), source="interface", kind="host",
                       name=text(f"{host} · {name}"), ip=ip, mac=mac.upper(),
                       medium="Wi-Fi" if (Path("/sys/class/net") / name / "wireless").exists() else "Ethernet")


def tailscale(status, peers):
    nodes = [status.get("Self") or {}]
    if peers:
        nodes.extend(node for node in (status.get("Peer") or {}).values() if node.get("Online"))
    for node in nodes:
        ip = address(node.get("TailscaleIPs") or [])
        if ip and node.get("ID") and node.get("HostName"):
            yield dict(id=key("tailscale", node["ID"]), source="tailscale", kind="host",
                       name=text(node["HostName"]), ip=ip, medium="Tailscale")


def units(host, scope, rows):
    for row in rows:
        name = row.get("unit", "")
        # Exclude templated instances, transient runs, and names with escaped parameters.
        if (not re.fullmatch(r"[a-zA-Z0-9_.:-]{1,120}\.service", name)
                or name.startswith("run-") or row.get("sub") != "running"):
            continue
        yield dict(id=key("systemd", host, scope, name), name=f"{scope}/{name}", hostId=host,
                   state="running", source="config", ports=[])


def route_hosts(routes):
    for route in routes:
        for match in route.get("match", []):
            for hostname in match.get("host", []):
                if isinstance(hostname, str) and len(hostname) <= 128 and re.fullmatch(
                    r"(?:[A-Za-z0-9][A-Za-z0-9-]{0,62}\.)+[A-Za-z]{2,63}", hostname):
                    yield hostname.lower()
        for handler in route.get("handle", []):
            if handler.get("handler") == "subroute":
                yield from route_hosts(handler.get("routes", []))


def caddy(host, servers):
    urls = set()
    for server in servers.values():
        ports = {addr.rsplit(":", 1)[-1] for addr in server.get("listen", [])}
        scheme = "https" if "443" in ports else "http" if "80" in ports else None
        if scheme:
            for domain in route_hosts(server.get("routes", [])):
                url = f"{scheme}://{domain}"
                if url not in urls:
                    urls.add(url)
                    yield dict(id=key("caddy", host, url), name=domain, group="Caddy", hostId=host,
                               urls=[dict(kind="tailnet" if domain.endswith(".ts.net") else "lan", url=url)],
                               status="unknown", source="config", auth="unknown", pinned=False)


def local_servers():
    # Fixed loopback endpoint. Avoid proxy environment variables and redirects.
    conn = HTTPConnection("127.0.0.1", 2019, timeout=4)
    try:
        conn.request("GET", "/config/apps/http/servers/")
        reply = conn.getresponse()
        if reply.status != 200:
            raise ValueError()
        return json.loads(reply.read(4 * 1024 * 1024))
    finally:
        conn.close()


TYPES = {"_ipp": "Printer", "_ipps": "Printer", "_airplay": "AirPlay", "_hap": "HomeKit"}


def advertised(service, name, info):
    family = TYPES[service.split(".")[0]]
    props = {k.lower(): text(v) for k, v in info.properties.items() if k.lower() in (b"ty", b"model", b"md")}
    title = text(name.removesuffix("." + service))
    ip = address(info.parsed_addresses())
    if title and ip:
        model = props.get(b"ty") or props.get(b"model") or props.get(b"md")
        item = dict(id=key("mdns", family, title, info.server), source="mdns",
                    name=title, kind="device", ip=ip, medium="LAN")
        if model:
            item["model"] = model
        return item


def mdns(seconds, interface):
    from zeroconf import IPVersion, ServiceBrowser, ServiceListener, Zeroconf

    results = {}

    class Listener(ServiceListener):
        def add_service(self, zc, service, name):
            if len(results) >= 256:
                return
            info = zc.get_service_info(service, name, 900)
            if info:
                item = advertised(service, name, info)
                if item:
                    results[item["id"]] = item

        update_service = add_service

        def remove_service(self, zc, service, name):
            pass

    zc = Zeroconf(ip_version=IPVersion.V4Only, **({"interfaces": [interface]} if interface else {}))
    try:
        browser = ServiceBrowser(zc, [f"{t}._tcp.local." for t in TYPES], Listener())
        time.sleep(seconds)
        browser.cancel()
    finally:
        zc.close()
    return list(results.values())


def publish(path, data):
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    with tempfile.NamedTemporaryFile(dir=path.parent, mode="w", delete=False) as f:
        try:
            json.dump(data, f, separators=(",", ":"))
            f.flush()
            os.replace(f.name, path)
        finally:
            Path(f.name).unlink(missing_ok=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", required=True)
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--tailnet", action="store_true", help="Also include online peers")
    parser.add_argument("--mdns", action="store_true", help="Browse local service advertisements with zeroconf")
    parser.add_argument("--interface", help="Local IPv4 address for mDNS")
    parser.add_argument("--seconds", default=6, type=int, choices=range(1, 31))
    sources = parser.add_mutually_exclusive_group()
    sources.add_argument("--caddy-admin", action="store_true")
    sources.add_argument("--caddy-json", type=Path)
    args = parser.parse_args()
    if not re.fullmatch(r"[A-Za-z0-9._:@/-]{1,80}", args.host):
        parser.error("Use a Keepwatch host ID")

    def collect(label, fn):
        try:
            return list(fn())
        except (OSError, ValueError, TypeError, KeyError, AttributeError, subprocess.SubprocessError,
                ImportError, RuntimeError):
            print(f"Discovery unavailable: {label}", file=sys.stderr)
            return []

    observations = collect("interfaces", lambda: interfaces(args.host, command("ip", "-j", "address", "show", "up")))
    observations += collect("Tailscale", lambda: tailscale(command("tailscale", "status", "--json"), args.tailnet))
    services = []
    for scope in ("user", "system"):
        services += collect(scope, lambda: units(args.host, scope, command(
            "systemctl", f"--{scope}", "list-units", "--no-pager", "--type=service",
            "--state=running", "--output=json")))
    apps = []
    if args.caddy_admin:
        apps = collect("Caddy admin", lambda: caddy(args.host, local_servers()))
    elif args.caddy_json:
        apps = collect("Caddy config", lambda: caddy(args.host, json.loads(
            args.caddy_json.read_text())["apps"]["http"]["servers"]))
    if args.mdns:
        observations += collect("mDNS", lambda: mdns(args.seconds, args.interface))
    if not (observations or services or apps):
        raise SystemExit("No sources returned data. Last snapshot retained.")
    now = datetime.now(timezone.utc)
    publish(args.output, dict(updated=now.isoformat().replace("+00:00", "Z"),
                              observations=[dict(o, seen=int(now.timestamp() * 1000)) for o in observations],
                              services=services, apps=apps))


if __name__ == "__main__":
    main()
