#!/usr/bin/env python3
# /// script
# requires-python = ">=3.10"
# dependencies = []
# ///
"""Export your Wyze account's device list for Keepwatch's `fleet.wyze` (docs/discovery.md#wyze-inventory).

Reads the device list only: no control, event, streaming or media endpoints. Log in once with --login (or
--login-files); after that only the session tokens are kept, in DIR/session.json (0600), and refreshed as needed.
Each run writes DIR/inventory.json atomically (0600). DIR must be private (0700). The Keepwatch server needs only
inventory.json: keep session.json away from anything the server can read.
"""
import argparse
import fcntl
import getpass
import hashlib
import json
import os
from pathlib import Path
import re
import sys
import tempfile
import time
from urllib import error, request
import uuid

LOGIN = "https://auth-prod.api.wyze.com/api/user/login"
REFRESH = "https://api.wyzecam.com/app/user/refresh_token"
LIST = "https://api.wyzecam.com/app/v2/home_page/get_object_list"


class Expired(Exception):
    pass


class NoRedirect(request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def post(url, payload, headers=None):
    req = request.Request(url, json.dumps(payload).encode(),
                          {"Content-Type": "application/json", "User-Agent": "Keepwatch/1", **(headers or {})})
    try:
        with request.build_opener(NoRedirect).open(req, timeout=15) as response:
            result = json.loads(response.read(8 * 1024 * 1024))
    except error.HTTPError as exc:
        if exc.code == 401 and url == LIST:
            raise Expired from None
        raise SystemExit(f"Wyze HTTP {exc.code}. Check authentication or rate limits.") from None
    code = str(result.get("code", result.get("errorCode", 0)))
    if code == "2001" and url == LIST:
        raise Expired
    if code not in ("0", "1", "200"):
        raise SystemExit("Wyze rejected the request. Check account authorization.")
    return result.get("data", result)


DEFAULT_DIR = Path.home() / ".local/state/keepwatch/wyze"


def save(path, obj):
    """Atomic replace in the same directory, mode 0600."""
    with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, prefix="." + path.name + ".", delete=False) as tmp:
        try:
            os.fchmod(tmp.fileno(), 0o600)
            json.dump(obj, tmp)
            tmp.flush()
            os.fsync(tmp.fileno())
            os.replace(tmp.name, path)
        finally:
            Path(tmp.name).unlink(missing_ok=True)


def tokens(data, phone):
    if not all(isinstance(data.get(k), str) and data[k] for k in ("access_token", "refresh_token")):
        raise SystemExit("Wyze did not return a session. Check for verification or MFA requirements.")
    return dict(access_token=data["access_token"], refresh_token=data["refresh_token"],
                phone_id=phone, issued=int(time.time()))


def login(email, password, keyid, apikey):
    # Wyze's required login format. Never store the password or its digest.
    for _ in range(3):
        password = hashlib.md5(password.encode(), usedforsecurity=False).hexdigest()
    data = post(LOGIN, dict(email=email.strip(), password=password),
                {"Keyid": keyid.strip(), "Apikey": apikey.strip()})
    return tokens(data, str(uuid.uuid4()))


def refresh(session):
    body = dict.fromkeys(("app_ver", "app_version", "phone_id", "sc", "sv"), "wyze_developer_api")
    body.update(refresh_token=session["refresh_token"], ts=int(time.time()*1000))
    return tokens(post(REFRESH, body), session["phone_id"])


def devices(session):
    # Home object list uses the community wyze-sdk wire format.
    return post(LIST, dict(access_token=session["access_token"], phone_id=session["phone_id"],
                           ts=int(time.time()*1000), app_name="com.hualai", app_version="2.19.14",
                           app_ver="com.hualai___2.19.14", phone_system_type="2",
                           sc="a626948714654991afd3c0dbd7cdb901", sv="c417b62d72ee44bf933054bdca183e77"))


def text(value):
    return value.strip()[:180] if isinstance(value, str) else ""


def mac(value):
    raw = re.sub("[:-]", "", text(value)).upper()
    if re.fullmatch("[0-9A-F]{12}", raw) and raw != "000000000000" and not int(raw[:2], 16) & 1:
        return ":".join(raw[i:i+2] for i in range(0, 12, 2))
    return None


def identity(value):
    raw = text(value)
    # Wyze reports the lock's LAN address with its model prefix.
    if re.fullmatch(r"DX_PVLOC_[0-9a-fA-F]{12}", raw):
        return mac(raw[9:])
    if re.fullmatch(r"[0-9a-fA-F]{8}|[A-Za-z0-9_.-]+\.[0-9a-fA-F]{12,64}", raw):
        return "wyze:" + hashlib.sha256(raw.upper().encode()).hexdigest()
    return mac(raw)


def normalize(data):
    if not isinstance(data.get("device_list"), list):
        raise ValueError("unexpected list")
    groups = {}
    for group in data.get("device_group_list") or []:
        name = text(group.get("nickname") or group.get("group_name"))
        for member in group.get("device_list") or []:
            addr = identity((member.get("mac") or member.get("device_mac")) if isinstance(member, dict) else member)
            if addr and name:
                groups.setdefault(addr, set()).add(name)
    result = {}
    duplicates = set()
    for device in data["device_list"]:
        addr = identity(device.get("mac"))
        if not addr:
            continue
        if addr in result:
            duplicates.add(addr)
            continue
        info = dict(name=text(device.get("nickname")), model=text(device.get("product_model")),
                    product=text(device.get("product_type")), firmware=text(device.get("firmware_ver")),
                    groups=sorted(groups.get(addr, set()))[:32])
        info["sourceId" if addr.startswith("wyze:") else "mac"] = addr
        if str(device.get("conn_state")) in ("0", "1"):
            info["status"] = "online" if str(device["conn_state"]) == "1" else "offline"
        result[addr] = {k: v for k, v in info.items() if v}
    rows = [v for k, v in result.items() if k not in duplicates]
    return dict(updated=int(time.time()*1000), devices=rows, skipped=len(data["device_list"])-len(rows))


def sync(folder, credentials=None):
    path = folder / "session.json"
    session = login(*credentials) if credentials else json.loads(path.read_text())
    renewed = time.time() - session["issued"] >= 36 * 3600
    if renewed:
        session = refresh(session)
    if renewed or credentials:
        save(path, session)
    try:
        data = devices(session)
    except Expired:
        if renewed or credentials:
            raise
        session = refresh(session)
        save(path, session)
        data = devices(session)
    snapshot = normalize(data)
    save(folder / "inventory.json", snapshot)
    print(f"Wyze inventory: {len(snapshot['devices'])} devices, {snapshot['skipped']} skipped")


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--dir", type=Path, default=DEFAULT_DIR,
                        help=f"private state folder for session.json and inventory.json (default: {DEFAULT_DIR})")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--login", action="store_true",
                      help="ask for email, password, API key ID and API key (from the Wyze developer console)")
    mode.add_argument("--login-files", nargs=4, type=Path, metavar=("EMAIL", "PASSWORD", "KEYID", "APIKEY"),
                      help="read the same four values from files, one value each")
    args = parser.parse_args(argv)
    os.umask(0o077)
    args.dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    if args.dir.stat().st_mode & 0o077:
        raise SystemExit("Use a private directory (mode 0700).")
    credentials = None
    if args.login:
        if not sys.stdin.isatty():
            raise SystemExit("Interactive login needs a terminal.")
        credentials = [getpass.getpass(k + ": ") for k in ("Email", "Password", "Key ID", "API key")]
    elif args.login_files:
        credentials = [p.read_text().rstrip("\r\n") for p in args.login_files]
    with (args.dir / "lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        sync(args.dir, credentials)
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception:
        sys.exit("Wyze sync failed. Check network, session and response format. Last inventory retained.")
