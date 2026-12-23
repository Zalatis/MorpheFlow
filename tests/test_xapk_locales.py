import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from zipfile import ZipFile

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
from xapk_locales import enrich_xapk, recover_languages


class LanguageTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.target = self.root / "64.xapk"
        self.other = self.root / "32.xapk"
        for path, arch in [(self.target, "arm64_v8a"), (self.other, "armeabi_v7a")]:
            with ZipFile(path, "w") as z:
                z.writestr("manifest.json", json.dumps({"split_apks": [], "split_configs": []}))
                z.writestr("org.test.apk", b"base")
                z.writestr("config.en.apk", b"english")
                z.writestr(f"config.{arch}.apk", arch)
                if path == self.other:
                    z.writestr("config.fr.apk", b"french")
                    z.writestr("config.hdpi.apk", b"density")

    @patch("xapk_locales._identity", return_value=("org.test", "1", None, {b"cert"}))
    @patch("xapk_locales._language_split", return_value=True)
    def test_only_languages_and_matching_base(self, check, identity):
        with ZipFile(self.root / "wrong.xapk", "w") as z:
            z.writestr("org.test.apk", b"different")
            z.writestr("config.fr.apk", b"other")
        self.assertEqual(enrich_xapk(self.target, [self.root / "wrong.xapk"], "org.test"), [])
        check.assert_not_called()
        check.return_value = False
        self.assertEqual(enrich_xapk(self.target, [self.other], "org.test"), [])
        check.return_value = True
        self.assertEqual(enrich_xapk(self.target, [self.other], "org.test"), ["config.fr.apk"])
        self.assertEqual(enrich_xapk(self.target, [self.other], "org.test"), [])
        with ZipFile(self.target) as z:
            self.assertEqual(z.read("config.fr.apk"), b"french")
            self.assertIn("config.arm64_v8a.apk", z.namelist())
            self.assertNotIn("config.hdpi.apk", z.namelist())
            self.assertNotIn("config.armeabi_v7a.apk", z.namelist())
            self.assertEqual(json.loads(z.read("manifest.json"))["split_configs"], ["config.fr"])

    @patch("xapk_locales._identity", return_value=("org.test", "1", None, {b"cert"}))
    @patch("xapk_locales._language_split", return_value=True)
    def test_uses_cached_sibling_without_network(self, check, identity):
        from types import SimpleNamespace
        folder = self.root / "org.test/1/armeabi-v7a"
        folder.mkdir(parents=True)
        self.other.replace(folder / "bundle.xapk")
        dl = SimpleNamespace(architecture="arm64-v8a", variant_cache=self.root)
        recover_languages(self.target, "org.test", "1", dl, self.root)
        with ZipFile(self.target) as z:
            self.assertEqual(z.read("config.fr.apk"), b"french")
