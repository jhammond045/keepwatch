"""Tests for wyze_inventory.py: `uv run --no-project --with pytest pytest contrib` (see contrib/README.md)."""
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

HERE = Path(__file__).parent
spec = importlib.util.spec_from_file_location("wyze_inventory", HERE / "wyze_inventory.py")
w = importlib.util.module_from_spec(spec)
spec.loader.exec_module(w)


class WyzeTests(unittest.TestCase):
    def test_allowlist(self):
        data = dict(device_list=[dict(mac="AABBCCDDEEFF", nickname="Lamp", product_model="Bulb",
                                      firmware_ver="2.0", conn_state=0, enr="SECRET",
                                      device_params={"thumbnail": "SECRET"})],
                    device_group_list=[dict(group_name="Room", device_list=["aa-bb-cc-dd-ee-ff"])])
        result = w.normalize(data)
        self.assertEqual(result["devices"], [dict(mac="AA:BB:CC:DD:EE:FF", name="Lamp", model="Bulb",
                                                firmware="2.0", status="offline", groups=["Room"])])
        self.assertNotIn("SECRET", json.dumps(result))

    def test_hub_and_lock_ids(self):
        data=dict(device_list=[dict(mac=m) for m in ["DX_PVLOC_AA1122334455","1234ABCD","YD_BT1."+"a"*32,"JA.SC.112233445566"]])
        result=w.normalize(data)
        self.assertEqual(result["skipped"],0)
        self.assertEqual(result["devices"][0]["mac"],"AA:11:22:33:44:55")
        for d in result["devices"][1:]:
            self.assertRegex(d["sourceId"], r"^wyze:[0-9a-f]{64}$")
            self.assertNotIn("mac",d)

    def test_ambiguous(self):
        data = dict(device_list=[dict(mac=m) for m in ["NOT-A-MAC","000000000000","AA1122334455","aa1122334455"]])
        self.assertEqual(w.normalize(data)["skipped"], 4)

    @patch.object(w, "post")
    def test_login_and_refresh(self, post):
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            post.side_effect = [dict(access_token="a", refresh_token="r", user_id="SECRET"),
                                dict(device_list=[]),w.Expired(),dict(access_token="a2",refresh_token="r2"),
                                dict(device_list=[])]
            w.sync(folder, ["SECRET"]*4)
            w.sync(folder)
            self.assertEqual([c.args[0] for c in post.call_args_list], [w.LOGIN,w.LIST,w.LIST,w.REFRESH,w.LIST])
            for p in folder.iterdir():
                self.assertEqual(p.stat().st_mode & 0o777, 0o600)
                self.assertNotIn("SECRET", p.read_text())
            self.assertEqual(json.loads((folder/"session.json").read_text())["refresh_token"], "r2")

    @patch.object(w, "post")
    def test_failure_preserves_snapshot(self, post):
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            post.side_effect = [dict(access_token="a", refresh_token="r"),dict(device_list=[]),{}]
            w.sync(folder, ["x"]*4)
            previous=(folder/"inventory.json").read_bytes()
            with self.assertRaises(ValueError):
                w.sync(folder)
            self.assertEqual(previous,(folder/"inventory.json").read_bytes())

    def test_export_matches_the_documented_shape(self):
        # testdata/inventory.json is also parsed by the server's own parser (apps/server/test/contrib-feeds.test.ts).
        data = dict(device_list=[
            dict(mac="02005E100061", nickname="Garage camera", product_model="WYZE_CAKP2JFUS", product_type="Camera",
                 firmware_ver="4.36.11", conn_state=1, p2p_id="NEVER"),
            dict(mac="YD_BT1." + "b" * 32, nickname="Side door lock", product_type="Lock", conn_state=0),
        ], device_group_list=[dict(group_name="Garage", device_list=[dict(device_mac="02005E100061")])])
        with patch.object(w.time, "time", return_value=1767268800):
            result = w.normalize(data)
        expected = json.loads((HERE / "testdata/inventory.json").read_text())
        self.assertEqual({k: v for k, v in result.items() if k != "skipped"}, expected)

    def test_refuses_a_shared_folder(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp) / "wyze"
            folder.mkdir(mode=0o755)
            folder.chmod(0o755)
            with self.assertRaises(SystemExit):
                w.main(["--dir", str(folder)])
            self.assertEqual(list(folder.iterdir()), [])


if __name__ == "__main__":
    unittest.main()
