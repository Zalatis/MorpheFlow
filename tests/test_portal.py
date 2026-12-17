"""Run against temporary application state, without starting scheduled jobs."""

import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

from fastapi.testclient import TestClient


class PortalTests(unittest.TestCase):
    def test_live_logs_use_current_target(self):
        from web.backend.runner import PipelineRunner
        runner = PipelineRunner()
        runner.is_running = True
        runner.active_package = "com.google.android.apps.photos"
        with patch.object(runner, "get_last_run_info", return_value={"package": "one,two"}) as previous:
            data = runner.get_last_run_logs()
            previous.assert_not_called()
            self.assertEqual(data["active_run"]["package"], runner.active_package)
            self.assertEqual(data["run_info"]["package"], runner.active_package)

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.data = self.root / "tools/morpheflow-data"
        (self.data / "state").mkdir(parents=True)
        from web.backend import config_manager, options_manager, portal
        from web.backend.main import app

        self.config = config_manager
        self.portal = portal
        self.client = TestClient(app)
        self.addCleanup(self.client.close)
        for module in (config_manager, options_manager):
            root = module.PROJECT_ROOT
            for name, value in list(vars(module).items()):
                if isinstance(value, Path) and value.is_relative_to(root):
                    mock = patch.object(module, name, self.root / value.relative_to(root))
                    mock.start()
                    self.addCleanup(mock.stop)
        self.config.CONFIG_PATH.write_text("architecture: universal\npackages:\n")
        self.config.SOURCES_PATH.write_text("{}")
        self.pkg = "org.example.app"

    def provision(self, **args):
        response = self.client.post("/api/catalog/provision", json={"package": self.pkg, **args})
        self.assertEqual(response.status_code, 200, response.text)
        return self.client.get("/api/config").json()["packages"][0]

    def test_manual_catalog_sync_and_offline_cache(self):
        from scripts import apkpure_fetcher as catalog
        path = self.root / "catalog.json"
        with (patch.object(catalog, "get_morphe_catalog_path", return_value=path),
              patch.object(catalog, "_MORPHE_CATALOG_CACHE", None),
              patch.object(catalog, "_MORPHE_CATALOG_LOADED_AT", 0),
              patch.object(catalog.requests, "get") as remote):
            remote.return_value.status_code = 200
            remote.return_value.json.return_value = {"store": {}, "bundles": [{"repo": "Test/Example"}]}
            result = self.client.post("/api/catalog/sync")
            self.assertEqual(result.status_code, 200)
            self.assertEqual(result.json()["total_bundles"], 2)
            self.assertEqual(self.client.get("/api/catalog/sync").json(), result.json())
            self.assertEqual(remote.call_count, 1)
            remote.return_value.status_code = 503
            self.assertEqual(self.client.post("/api/catalog/sync").status_code, 502)
            self.assertEqual(self.client.get("/api/catalog/sync").json(), result.json())

    def test_official_defaults_are_versioned_and_independent_of_selection(self):
        import hashlib
        from web.backend import options_manager as manager
        from scripts import desktop
        tools = self.root / "tools"
        (tools / "morphe.jar").write_bytes(b"legacy")
        modern = tools / f"morphe-desktop-{desktop.BASE}-all.jar"
        modern.write_bytes(b"current")
        bundle = self.root / "MorpheApp-morphe-patches" / "test.mpp"
        bundle.parent.mkdir()
        bundle.write_bytes(b"test")
        meta = {"source": bundle.name, "sha256": hashlib.sha256(b"test").hexdigest()}
        options = {"meta": meta, "patches": {"One": {"enabled": False}, "Two": {"enabled": True}}}
        with (patch.object(manager, "PATCHES_CACHE_DIR", self.root),
              patch.object(manager, "get_owner_options", return_value=options),
              patch.object(desktop, "BASE_HASH", desktop.checksum(modern)),
              patch.object(manager.subprocess, "run") as java):
            java.return_value.stdout = "Index: 0\nName: One\nEnabled: true\nIndex: 1\nName: Two\nEnabled: false\n"
            endpoint = "/api/patch-defaults/" + self.pkg
            self.assertEqual(self.client.get(endpoint).json()["defaults"], {"One": True, "Two": False})
            meta["sha256"] = "unmatched"
            self.assertEqual(self.client.get(endpoint).status_code, 503)
            java.assert_called_once()
            self.assertIn(str(modern), java.call_args.args[0])

    def test_explicit_repositories_and_patches(self):
        community = "https://github.com/Test/Community"
        official = self.portal.OFFICIAL_REPO
        app = self.provision(all_repos=[community], repo_url=community)
        self.assertEqual(app["repos"], [official])
        self.assertEqual(app["target_arch"], "universal")
        app = self.provision(
            editing=True,
            connected_repos=[community],
            target_arch="armeabi-v7a",
            patches=[{"repo": community, "name": "Example", "enabled": False, "universal": True}],
        )
        self.assertEqual(app["target_arch"], "armeabi-v7a")
        self.assertEqual(app["repos"], [community])
        files = self.client.get("/api/options/" + self.pkg).json()["files"]
        self.assertIs(files["Test"]["patches"]["Example"]["enabled"], False)
        self.assertEqual(self.provision(editing=True, connected_repos=[])["repos"], [official])

    def test_batch_is_not_a_package(self):
        self.provision()
        with patch.object(self.portal.runner, "trigger_run", new_callable=AsyncMock) as trigger:
            trigger.return_value = {"status": "started"}

            def post(packages):
                return self.client.post("/api/run/batch", json={"packages": packages})

            self.assertEqual(post(["unknown"]).status_code, 400)
            self.assertEqual(post([self.pkg, self.pkg]).status_code, 200)
            trigger.assert_awaited_once_with(source="batch_waiting", package=self.pkg)
            trigger.side_effect = RuntimeError("busy")
            self.assertEqual(post([self.pkg]).status_code, 409)

    def test_source_persistence(self):
        url = "/api/app_sources/" + self.pkg
        for provider in ("uptodown", "apkcombo", "apkpure", "google_play", "auto"):
            response = self.client.post(url, json={"package": self.pkg, "type": provider})
            self.assertEqual(response.status_code, 200, response.text)
            sources = self.client.get("/api/config").json()["app_sources"]
            self.assertEqual(sources.get(self.pkg, {}).get("type", "auto"), provider)

    def test_download_routes_use_only_the_published_file(self):
        path = self.config.PATCHED_DIR / self.pkg / "1" / "test.apk"
        path.parent.mkdir(parents=True)
        path.write_bytes(b"fixture")
        url = f"/files/{self.pkg}/1/test.apk"
        with (
            patch.object(self.config, "get_last_patch_result", return_value={"download_url": url}) as get,
            patch("web.backend.main.PROJECT_ROOT", self.root),
        ):
            self.assertIn(url, self.client.get("/obtainium/" + self.pkg + "?format=html").text)
            self.assertEqual(self.client.get("/api/download/" + self.pkg).content, b"fixture")
            get.return_value = {"download_url": f"/files/{self.pkg}/../secret.apk"}
            self.assertEqual(self.client.get("/api/download/" + self.pkg).status_code, 404)

    def test_obtainium_history_and_explicit_abi(self):
        from bs4 import BeautifulSoup
        base = self.config.PATCHED_DIR / self.pkg

        def build(version, abi, secondary=False):
            folder = base / version
            if secondary:
                folder = folder / "variants"
            folder.mkdir(parents=True, exist_ok=True)
            name = f"{self.pkg}_{version}_v1.9.0_patched_{abi}.apk"
            (folder / name).write_bytes(abi.encode())
            return f"/files/{self.pkg}/{version}/{name}"

        old = build("2026.9", "universal")
        arm64 = build("2026.19", "arm64-v8a")
        arm32 = build("2026.19", "armeabi-v7a", True)
        (base / "2026.19/variants/unrelated.apk").write_bytes(b"ignore")
        url = f"/obtainium/{self.pkg}?format=html"
        with (
            patch.object(self.config, "get_last_patch_result", return_value={"download_url": old}),
            patch("web.backend.main.PROJECT_ROOT", self.root),
        ):
            for arch, expected in [("", arm64), ("armeabi-v7a", arm32), ("arm64-v8a", arm64), ("universal", old)]:
                page = self.client.get(url + "&arch=" + arch)
                self.assertEqual(page.status_code, 200)
                doc = BeautifulSoup(page.text, "html.parser")
                self.assertEqual([a["href"] for a in doc.select("a[href]")], [expected])
                self.assertEqual({f["action"] for f in doc.select("form[action]")}, {arm32, arm64, old} - {expected})
                self.assertNotIn("unrelated", page.text)
            self.assertEqual(self.client.head(arm32).status_code, 200)
            self.assertEqual(self.client.get(arm32).content, b"armeabi-v7a")
            self.assertEqual(self.client.get(arm64).content, b"arm64-v8a")
            self.assertEqual(self.client.get(url + "&arch=unknown").status_code, 400)
            self.assertEqual(self.client.get(f"/files/{self.pkg}/2026.19/unrelated.apk").status_code, 404)
