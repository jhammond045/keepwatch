import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import wyze_inventory as w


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
