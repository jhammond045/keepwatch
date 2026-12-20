#!/usr/bin/env python3
# /// script
# requires-python = ">=3.10"
# dependencies = ["zeroconf>=0.130,<1"]
# ///
"""Write a Keepwatch discovery feed (docs/discovery.md) from what this machine can see.

One local, read-only snapshot: network interfaces (`ip -j address`), this tailnet node and optionally its online
peers (`tailscale status --json`), running systemd services, host names a local Caddy serves (admin API on loopback
or an exported JSON config), and optionally mDNS adverts on the LAN (zeroconf). No remote admin API, no probes, no
credentials. A source that fails is left out with a one-line note on stderr; when every source fails the previous
feed is kept.
"""
import argparse
from datetime import datetime, timezone
from hashlib import sha256
from http.client import HTTPConnection
from ipaddress import ip_address
import json
import os
from pathlib import Path
import re
import socket
import subprocess
import sys
import tempfile
import time

DEFAULT_OUTPUT = Path.home() / ".local/state/keepwatch/discovery.json"
# mDNS service types to browse, and the family they show as.
TYPES = {"_ipp": "Printer", "_ipps": "Printer", "_airplay": "AirPlay", "_hap": "HomeKit"}
HOST_ID = re.compile(r"[A-Za-z0-9._:@/-]{1,80}")
DOMAIN = re.compile(r"(?:[A-Za-z0-9][A-Za-z0-9-]{0,62}\.)+[A-Za-z]{2,63}")


def key(source, *parts):
    """A stable ID scoped to its source. Never an address alone: addresses change."""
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
    return None


def command(*args):
    result = subprocess.run(args, timeout=8, capture_output=True, check=True, stdin=subprocess.DEVNULL)
    return json.loads(result.stdout)


VIRTUAL = ("veth", "br-", "docker", "virbr", "podman", "cni", "flannel")


def interfaces(host, rows, net=Path("/sys/class/net")):
    for row in rows:
        name, mac = row.get("ifname", ""), row.get("address", "")
        if (row.get("link_type") != "ether" or not re.fullmatch(r"(?:[a-fA-F0-9]{2}:){5}[a-fA-F0-9]{2}", mac)
                or name.startswith(VIRTUAL)):
            continue
        ip = address(a.get("local") for a in row.get("addr_info", []))
        if ip:
            yield dict(id=key("interface", host, name), source="interface", kind="host",
                       name=text(f"{host} · {name}"), ip=ip, mac=mac.upper(),
                       medium="Wi-Fi" if (net / name / "wireless").exists() else "Ethernet")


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
        # Leave out templated instances, transient runs and names with escaped parameters.
        if (not re.fullmatch(r"[a-zA-Z0-9_.:-]{1,120}\.service", name)
                or name.startswith("run-") or row.get("sub") != "running"):
            continue
        yield dict(id=key("systemd", host, scope, name), name=f"{scope}/{name}", hostId=host,
                   state="running", source="config", ports=[])


def route_hosts(routes):
    for route in routes:
        for match in route.get("match", []):
            for hostname in match.get("host", []):
                if isinstance(hostname, str) and len(hostname) <= 128 and DOMAIN.fullmatch(hostname):
                    yield hostname.lower()
        for handler in route.get("handle", []):
            if handler.get("handler") == "subroute":
                yield from route_hosts(handler.get("routes", []))


def caddy(host, servers, tailnet_domains=()):
    """One app per static host name a Caddy server serves on 80 or 443. Paths, headers and upstreams are never read."""
    tailnet = tuple("." + d.strip(".").lower() for d in ("ts.net", *tailnet_domains))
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
                               urls=[dict(kind="tailnet" if domain.endswith(tailnet) else "lan", url=url)],
                               source="config")


def loopback_endpoint(value):
    """`host:port` of a Caddy admin API, which must be on loopback."""
    host, sep, port = value.rpartition(":")
    host = host.strip("[]")
    try:
        if not sep or not ip_address(host).is_loopback or not 0 < int(port) < 65536:
            raise ValueError
    except ValueError:
        raise argparse.ArgumentTypeError("use a loopback address and port, such as 127.0.0.1:2019") from None
    return host, int(port)


def caddy_admin_servers(endpoint):
    # A loopback endpoint only, no proxy environment variables, no redirects.
    conn = HTTPConnection(*endpoint, timeout=4)
    try:
        conn.request("GET", "/config/apps/http/servers/")
        reply = conn.getresponse()
        if reply.status != 200:
            raise ValueError("Caddy admin API answered %d" % reply.status)
        return json.loads(reply.read(4 * 1024 * 1024))
    finally:
        conn.close()


def advertised(service, name, info, types=TYPES):
    family = types[service.split(".")[0]]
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
    return None


def mdns(seconds, interface, types=TYPES):
    from zeroconf import IPVersion, ServiceBrowser, ServiceListener, Zeroconf

    results = {}

    class Listener(ServiceListener):
        def add_service(self, zc, service, name):
            if len(results) >= 256:
                return
            info = zc.get_service_info(service, name, 900)
            if info:
                item = advertised(service, name, info, types)
                if item:
                    results[item["id"]] = item

        update_service = add_service

        def remove_service(self, zc, service, name):
            pass

    zc = Zeroconf(ip_version=IPVersion.V4Only, **({"interfaces": [interface]} if interface else {}))
    try:
        browser = ServiceBrowser(zc, [f"{t}._tcp.local." for t in types], Listener())
        time.sleep(seconds)
        browser.cancel()
    finally:
        zc.close()
    return list(results.values())


def feed(now, observations, services, apps):
    stamp = int(now.timestamp() * 1000)
    return dict(updated=now.isoformat(timespec="seconds").replace("+00:00", "Z"),
                observations=[dict(o, seen=stamp) for o in observations], services=services, apps=apps)


def publish(path, data):
    """Atomic replace in the same directory; the file is 0600 and its directory 0700 when created here."""
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    with tempfile.NamedTemporaryFile(dir=path.parent, prefix=".discovery.", mode="w", delete=False) as f:
        try:
            os.fchmod(f.fileno(), 0o600)
            json.dump(data, f, separators=(",", ":"))
            f.flush()
            os.fsync(f.fileno())
            os.replace(f.name, path)
        finally:
            Path(f.name).unlink(missing_ok=True)


def mdns_type(value):
    m = re.fullmatch(r"(_[a-z0-9-]{1,15})=(.{1,32})", value)
    if not m:
        raise argparse.ArgumentTypeError("use _service=Label, such as _googlecast=Cast")
    return m.group(1), m.group(2)


def parser():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--host", default=socket.gethostname().split(".")[0],
                   help="Keepwatch host ID for this machine's interfaces, services and apps (default: short hostname)")
    p.add_argument("--output", type=Path, default=DEFAULT_OUTPUT, help=f"feed file (default: {DEFAULT_OUTPUT})")
    p.add_argument("--no-interfaces", action="store_true", help="skip network interfaces")
    p.add_argument("--no-tailscale", action="store_true", help="skip Tailscale")
    p.add_argument("--tailnet", action="store_true", help="also list online Tailscale peers, not only this node")
    p.add_argument("--no-systemd", action="store_true", help="skip running systemd services (user and system)")
    sources = p.add_mutually_exclusive_group()
    sources.add_argument("--caddy-admin", nargs="?", const="127.0.0.1:2019", type=loopback_endpoint,
                         metavar="ADDR", help="read host names from Caddy's admin API (default 127.0.0.1:2019)")
    sources.add_argument("--caddy-json", type=Path, metavar="FILE", help="read host names from a Caddy JSON config")
    p.add_argument("--tailnet-domain", action="append", default=[], metavar="DOMAIN",
                   help="Caddy host names under this domain are tailnet URLs (*.ts.net always are); repeatable")
    p.add_argument("--mdns", action="store_true", help="browse mDNS adverts on the LAN (needs zeroconf)")
    p.add_argument("--mdns-type", action="append", type=mdns_type, default=[], metavar="_SERVICE=LABEL",
                   help="another mDNS service type to browse, such as _googlecast=Cast; repeatable")
    p.add_argument("--interface", help="local IPv4 address to browse mDNS on")
    p.add_argument("--seconds", default=6, type=int, choices=range(1, 31), metavar="1-30",
                   help="how long to listen for mDNS adverts (default 6)")
    return p


def main(argv=None):
    p = parser()
    args = p.parse_args(argv)
    if not HOST_ID.fullmatch(args.host):
        p.error("--host: use a Keepwatch host ID (letters, digits and ._:@/-)")
    os.umask(0o077)

    def collect(label, fn):
        try:
            return list(fn())
        except (OSError, ValueError, TypeError, KeyError, AttributeError, subprocess.SubprocessError,
                ImportError, RuntimeError):
            print(f"Discovery unavailable: {label}", file=sys.stderr)
            return []

    observations, services, apps = [], [], []
    if not args.no_interfaces:
        observations += collect("interfaces", lambda: interfaces(args.host, command("ip", "-j", "address", "show", "up")))
    if not args.no_tailscale:
        observations += collect("Tailscale", lambda: tailscale(command("tailscale", "status", "--json"), args.tailnet))
    if not args.no_systemd:
        for scope in ("user", "system"):
            services += collect(f"systemd {scope}", lambda scope=scope: units(args.host, scope, command(
                "systemctl", f"--{scope}", "list-units", "--no-pager", "--type=service",
                "--state=running", "--output=json")))
    if args.caddy_admin:
        apps = collect("Caddy admin", lambda: caddy(args.host, caddy_admin_servers(args.caddy_admin),
                                                    args.tailnet_domain))
    elif args.caddy_json:
        apps = collect("Caddy config", lambda: caddy(args.host, json.loads(
            args.caddy_json.read_text())["apps"]["http"]["servers"], args.tailnet_domain))
    if args.mdns:
        types = {**TYPES, **dict(args.mdns_type)}
        observations += collect("mDNS", lambda: mdns(args.seconds, args.interface, types))
    if not (observations or services or apps):
        raise SystemExit("No sources returned data. Last snapshot retained.")
    publish(args.output, feed(datetime.now(timezone.utc), observations, services, apps))
    return 0


if __name__ == "__main__":
    sys.exit(main())
