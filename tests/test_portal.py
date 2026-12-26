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

    def test_photos_runtime_survives_store_and_drawer_edits(self):
        self.pkg = "com.google.android.apps.photos"
        repo = "https://github.com/k4z3x0r/kazexor-patches"
        name = "GmsCore / MicroG-RE support"
        clone = "Install beside stock Photos (Clone)"
        target = {"clonePackageName": "app.morphe.android.apps.photos"}
        runtime = {"repo": repo, "name": name, "options": {"microgVariant": "microg_re"}}
        self.provision(connected_repos=[repo], patches=[
            runtime, {"repo": repo, "name": clone, "options": target}
        ])
        runtime["options"]["microgVariant"] = "morphe_gms"
        self.provision(editing=True, connected_repos=[repo], patches=[runtime])
        del runtime["options"]
        self.provision(editing=True, connected_repos=[repo], patches=[runtime])
        saved = self.client.get("/api/options/" + self.pkg).json()["files"]["k4z3x0r"]["patches"]
        self.assertEqual(saved[name], {"enabled": True, "options": {"microgVariant": "morphe_gms"}})
        self.assertEqual(saved[clone]["options"], target)

    def test_store_selection_survives_first_add_reload_and_edit(self):
        self.pkg = "com.spocky.projengmenu"
        repo = "https://github.com/hyzor/hyzor-morphe-patches"
        patches = [
            {"repo": repo, "name": "Disable tracking", "enabled": True, "options": {"custom": 1}},
            {"repo": repo, "name": "Second patch", "enabled": False},
        ]
        app = self.provision(editing=False, connected_repos=[repo, repo.replace("hyzor", "Hyzor")], patches=patches)
        self.assertEqual(app["repos"], [repo])
        self.assertEqual(app["options"], {"hyzor": {"patches": {
            "Disable tracking": {"enabled": True}, "Second patch": {"enabled": False},
        }}})
        patches[0] = {"repo": repo, "name": "Disable tracking", "enabled": False}
        app = self.provision(editing=True, connected_repos=[repo], patches=patches)
        self.assertFalse(app["options"]["hyzor"]["patches"]["Disable tracking"]["enabled"])
        saved = self.client.get("/api/options/" + self.pkg).json()["files"]["hyzor"]
        self.assertEqual(saved["patches"]["Disable tracking"]["options"], {"custom": 1})
        self.assertEqual(self.provision(editing=True, connected_repos=[])["options"], {})

    def test_store_rejects_enabled_patch_from_disconnected_source(self):
        response = self.client.post("/api/catalog/provision", json={
            "package": self.pkg, "connected_repos": [self.portal.OFFICIAL_REPO],
            "patches": [{"name": "Example", "repo": "https://github.com/Test/Community"}],
        })
        self.assertEqual(response.status_code, 400)
        self.assertFalse(self.config.get_apps_list())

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
            from bs4 import BeautifulSoup
            doc = BeautifulSoup(self.client.get("/obtainium/" + self.pkg + "?format=html").text, "html.parser")
            self.assertEqual(self.client.get(doc.select_one("a[download][href]")["href"]).content, b"fixture")
            self.assertEqual(self.client.get("/api/download/" + self.pkg).content, b"fixture")
            get.return_value = {"download_url": f"/files/{self.pkg}/../secret.apk"}
            self.assertEqual(self.client.get("/api/download/" + self.pkg).status_code, 404)

    def test_obtainium_install_id_follows_published_apk_and_refreshes_on_rebuild(self):
        from zipfile import ZipFile
        from xml.etree.ElementTree import fromstring

        self.provision()
        folder = self.config.PATCHED_DIR / self.pkg
        old = folder / "1" / f"{self.pkg}_1_patched_universal.apk"
        old.parent.mkdir(parents=True)
        old.write_bytes(b"old")
        latest = folder / "2" / f"{self.pkg}_2_patched_arm64-v8a.apk"
        latest.parent.mkdir(parents=True)
        result = {"download_url": f"/files/{self.pkg}/2/{latest.name}"}

        with (patch.object(self.config, "get_last_patch_result", return_value=result),
              patch("pyaxmlparser.axmlprinter.AXMLPrinter") as parser):
            parser.side_effect = lambda data: type("Parsed", (), {"get_xml_obj": lambda self: fromstring(data)})()
            for install_id in ("app.morphe.android.apps.youtube.music", "org.example.other"):
                with ZipFile(latest, "w") as archive:
                    archive.writestr("AndroidManifest.xml", f'<manifest package="{install_id}"/>')
                app = self.client.get("/api/config").json()["packages"][0]
                self.assertEqual(app["package"], self.pkg)
                self.assertEqual(app["obtainium_id"], install_id)
            latest.write_bytes(b"invalid")
            self.assertEqual(self.portal.obtainium_install_id(self.pkg, result), self.pkg)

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
            patch.object(self.config, "get_last_patch_result", return_value={"download_url": arm64}),
            patch("web.backend.main.PROJECT_ROOT", self.root),
        ):
            for arch, expected in [("", arm64), ("armeabi-v7a", arm32), ("arm64-v8a", arm64), ("universal", old)]:
                page = self.client.get(url + "&arch=" + arch)
                self.assertEqual(page.status_code, 200)
                doc = BeautifulSoup(page.text, "html.parser")
                links = doc.select("a[download][href]")
                self.assertEqual(len(links), 1)
                from urllib.parse import urlsplit
                self.assertEqual(urlsplit(links[0]["href"]).path, expected)
                self.assertTrue(links[0]["href"].endswith(expected.rsplit("/", 1)[-1]))
                self.assertEqual(self.client.get(links[0]["href"]).content, self.client.get(expected).content)
                self.assertEqual(self.client.head(links[0]["href"]).status_code, 200)
                self.assertEqual({f["action"] for f in doc.select("form[action]")}, {arm32, arm64, old} - {expected})
                self.assertNotIn("unrelated", page.text)
            self.assertEqual(self.client.head(arm32).status_code, 200)
            self.assertEqual(self.client.get(arm32).content, b"armeabi-v7a")
            self.assertEqual(self.client.get(arm64).content, b"arm64-v8a")
            self.assertEqual(self.client.get(url + "&arch=unknown").status_code, 400)
            self.assertEqual(self.client.get(f"/files/{self.pkg}/2026.19/unrelated.apk").status_code, 404)

    def test_obtainium_automatic_abi_groups_and_updates_each_variant(self):
        import json
        import os
        import re
        from bs4 import BeautifulSoup
        from datetime import datetime, timezone
        from urllib.parse import urlsplit

        pkg = self.pkg
        day = datetime(2026, 12, 22, 12, tzinfo=timezone.utc).timestamp()
        folder = self.config.PATCHED_DIR / pkg / "2026.19"
        variants = folder / "variants"
        variants.mkdir(parents=True)
        def publish(parent, suffix, content, timestamp):
            path = parent / f"{pkg}_2026.19_{suffix}.apk"
            path.write_bytes(content)
            os.utime(path, (timestamp, timestamp))
            return path
        arm64 = publish(folder, "v2_patched_arm64-v8a", b"arm64", day)
        arm32 = publish(variants, "v9_patched_armeabi-v7a", b"arm32 old", day)
        result = {"download_url": f"/files/{pkg}/2026.19/{arm64.name}"}
        url = f"/obtainium/{pkg}?format=html"

        with (patch.object(self.config, "get_last_patch_result", return_value=result),
              patch("web.backend.main.PROJECT_ROOT", self.root)):
            def document(feed):
                response = self.client.get(feed)
                self.assertEqual(response.status_code, 200)
                return BeautifulSoup(response.content, "html.parser")
            auto = document(url)
            self.assertEqual(len(auto.select("li.release")), 1)
            labels = [tag.get_text() for tag in auto.select(".variants li strong")]
            self.assertEqual(labels, ["arm64-v8a · v2026.12.22.1 · Latest",
                                      "armeabi-v7a · v2026.12.22.2 · Latest"])
            app, _ = json.JSONDecoder().raw_decode(auto.script.string.split("const app=")[1])
            step = json.loads(app["additionalSettings"])["intermediateLink"][0]
            self.assertTrue(step["autoLinkFilterByArch"])
            self.assertTrue(step["skipSort"])
            candidates = [a["href"] for a in auto.select("a[href]")
                          if re.search(step["customLinkFilterRegex"], a["href"])]
            self.assertEqual(len(candidates), 2)
            feeds = {abi: next(link for link in candidates if link.endswith("arch=" + abi))
                     for abi in ("arm64-v8a", "armeabi-v7a")}
            def apk_link(abi):
                doc = document(feeds[abi])
                anchors = doc.select("a[download]")
                self.assertEqual(len(anchors), 1)
                app, _ = json.JSONDecoder().raw_decode(doc.script.string.split("const app=")[1])
                self.assertNotIn("intermediateLink", json.loads(app["additionalSettings"]))
                return anchors[0]["href"]
            old64, old32 = apk_link("arm64-v8a"), apk_link("armeabi-v7a")
            self.assertEqual(self.client.get(old64).content, b"arm64")
            self.assertEqual(self.client.get(old32).content, b"arm32 old")
            self.assertIn("/v2026.12.22.2/", old32)
            # An independently rebuilt 32-bit variant with different naming
            # must advance its calendar version without changing the 64-bit feed.
            new32 = publish(variants, "v1_patched_armeabi-v7a", b"arm32 new", day + 60)
            updated32 = apk_link("armeabi-v7a")
            self.assertEqual(urlsplit(updated32).path, f"/files/{pkg}/2026.19/{new32.name}")
            self.assertIn("/v2026.12.22.3/", updated32)
            self.assertEqual(self.client.get(updated32).content, b"arm32 new")
            self.assertEqual(apk_link("arm64-v8a"), old64)
            # A newer universal build of the same upstream version is a
            # compatible update for both architectures.
            universal = publish(folder, "v3_patched_universal", b"universal", day + 120)
            result["download_url"] = f"/files/{pkg}/2026.19/{universal.name}"
            self.assertEqual(self.client.get(apk_link("armeabi-v7a")).content, b"universal")
            self.assertEqual(self.client.get(apk_link("arm64-v8a")).content, b"universal")

    def test_obtainium_prefers_published_build_over_higher_archived_version(self):
        from bs4 import BeautifulSoup
        pkg = "com.google.android.youtube"
        urls = []
        for version in ("21.35.448", "21.50.522"):
            folder = self.config.PATCHED_DIR / pkg / version
            folder.mkdir(parents=True)
            name = f"{pkg}_{version}_v2.6.0_patched_universal.apk"
            (folder / name).write_bytes(b"apk")
            urls.append(f"/files/{pkg}/{version}/{name}")

        with patch.object(self.config, "get_last_patch_result", return_value={"download_url": urls[0]}):
            for arch in ("", "universal", "arm64-v8a"):
                response = self.client.get(f"/obtainium/{pkg}?format=html&arch={arch}")
                doc = BeautifulSoup(response.text, "html.parser")
                links = doc.select("a[download][href]")
                self.assertEqual(len(links), 1)
                from urllib.parse import urlsplit
                self.assertEqual(urlsplit(links[0]["href"]).path, urls[0])
                self.assertEqual([f["action"] for f in doc.select("form[action]")], [urls[1]])

    def test_obtainium_tracks_contents_independent_of_version_naming_or_arch(self):
        import hashlib
        import os
        from datetime import datetime, timezone
        from bs4 import BeautifulSoup
        from zipfile import ZipFile

        day = datetime(2026, 12, 20, 12, tzinfo=timezone.utc).timestamp()
        result = {}
        def publish(version, name, abi, content):
            folder = self.config.PATCHED_DIR / self.pkg / version
            folder.mkdir(parents=True, exist_ok=True)
            file = folder / name
            with ZipFile(file, "w") as archive:
                archive.writestr("AndroidManifest.xml", "<manifest/>")
                archive.writestr(f"lib/{abi}/test.so", content)
            os.utime(file, (day, day))
            result["download_url"] = f"/files/{self.pkg}/{version}/{name}"
            return file

        def link(arch=""):
            page = self.client.get(f"/obtainium/{self.pkg}?format=html&arch={arch}")
            self.assertEqual(page.status_code, 200)
            links = BeautifulSoup(page.content, "html.parser").select("a[download][href]")
            self.assertEqual(len(links), 1)
            return links[0]["href"]

        with (patch.object(self.config, "get_last_patch_result", return_value=result),
              patch("web.backend.main.PROJECT_ROOT", self.root)):
            first = publish("2026-beta", "custom build.apk", "arm64-v8a", b"v2.6.0")
            old = link("arm64-v8a")
            self.assertIn("mf-" + hashlib.sha256(first.read_bytes()).hexdigest(), old)
            self.assertIn("/v2026.12.20.1/", old)
            old_digest_link = old.replace("/v2026.12.20.1/", "/")
            self.assertEqual(self.client.get(old_digest_link).content, first.read_bytes())
            self.assertEqual(self.client.get(old.replace("/v2026.12.20.1/", "/v2026.12.20.9/")).status_code, 404)
            self.assertEqual(link(), old)
            self.assertTrue(old.startswith(f"/files/{self.pkg}/2026-beta/custom%20build.apk?build=mf-"))
            self.assertTrue(old.endswith("/custom%20build.apk"))
            self.assertEqual(self.client.get(old).content, first.read_bytes())
            self.assertEqual(self.client.head(old).status_code, 200)
            self.assertEqual(self.client.get(old.replace("/custom%20build.apk", "/wrong.apk", 1)).status_code, 404)
            self.assertEqual(self.client.get(f"/obtainium/{self.pkg}?arch=armeabi-v7a").status_code, 404)
            second = publish("2026-beta", "custom build.apk", "arm64-v8a", b"v2.7.0")
            updated = link()
            self.assertNotEqual(updated, old)
            self.assertIn("/v2026.12.20.2/", updated)
            self.assertEqual(self.client.get(old_digest_link).status_code, 404)
            self.assertEqual(self.client.get(old).status_code, 404)
            self.assertEqual(self.client.head(old).status_code, 404)
            self.assertEqual(self.client.get(updated).content, second.read_bytes())
            self.assertEqual(self.client.get(updated + ".bak").status_code, 404)
            third = publish("r1", "release-32.apk", "armeabi-v7a", b"v2.7.0")
            different_abi = link("armeabi-v7a")
            self.assertNotEqual(different_abi, updated)
            self.assertIn("/v2026.12.20.3/", different_abi)
            self.assertEqual(self.client.get(different_abi).content, third.read_bytes())

    def test_obtainium_calendar_versions_are_stable_daily_and_per_package(self):
        from concurrent.futures import ThreadPoolExecutor
        from datetime import datetime, timezone

        day = int(datetime(2026, 12, 20, 12, tzinfo=timezone.utc).timestamp() * 1_000_000_000)
        tomorrow = day + 86_400_000_000_000
        def allocate(digest, timestamp=day, pkg=self.pkg):
            return self.portal.obtainium_build_version(pkg, "mf-" + digest * 64, timestamp)

        self.assertEqual(allocate("a"), "v2026.12.20.1")
        self.assertEqual(allocate("b"), "v2026.12.20.2")
        self.assertEqual(allocate("a", tomorrow), "v2026.12.20.1")
        self.assertEqual(allocate("c", tomorrow), "v2026.12.21.1")
        self.assertEqual(allocate("a", pkg="org.other.app"), "v2026.12.20.1")
        with ThreadPoolExecutor(max_workers=4) as pool:
            versions = list(pool.map(allocate, ["d", "e", "f", "0"]))
        self.assertEqual(set(versions), {f"v2026.12.20.{i}" for i in range(3, 7)})
        self.assertEqual(allocate("d"), versions[0])

    def test_share_lifecycle_and_public_import(self):
        import json
        from bs4 import BeautifulSoup
        self.provision()
        api = "/api/obtainium-packages"
        name = "Famille_1"
        app = {"package": self.pkg, "name": "</script> & Test", "additionalSettings": "{}"}
        microg = {"package": "app.revanced.android.gms", "name": "MicroG-RE", "additionalSettings": "{}"}
        payload = {"slug": name, "mode": "edge", "apps": [app, microg]}
        self.assertTrue(self.client.get(api + "/famille_1/available").json()["available"])
        self.assertEqual(self.client.post(api, json=payload).status_code, 201)
        self.assertFalse(self.client.get(api + "/famille_1/available").json()["available"])
        self.assertEqual(self.client.post(api, json={**payload, "slug": name.lower()}).status_code, 409)
        self.assertEqual(len(self.client.get(api).json()), 1)
        public = "/packages/" + name
        page = self.client.get(public)
        self.assertEqual(page.status_code, 200)
        self.assertIn("no-store", page.headers["cache-control"])
        self.assertEqual(self.client.head(public).status_code, 200)
        self.assertEqual(self.client.post(public).status_code, 405)
        self.assertNotIn(app["name"], page.text)
        script = BeautifulSoup(page.content, "html.parser").script.string
        entries, _ = json.JSONDecoder().raw_decode(script.split("const apps = ")[1])
        self.assertEqual(entries[0]["url"], "/obtainium/" + self.pkg + "?format=html")
        self.assertEqual(entries[1]["id"], "app.morphe.android.gms")
        self.assertEqual(entries[1]["url"], "https://github.com/MorpheApp/MicroG-RE")
        self.assertEqual(json.loads(entries[0]["additionalSettings"])["installedVersionMatch"], "off")
        self.assertFalse(json.loads(entries[0]["additionalSettings"])["versionDetection"])
        self.assertEqual(json.loads(entries[0]["additionalSettings"])["intermediateLink"],
                         self.portal.obtainium_settings(True)["intermediateLink"])
        self.assertEqual(json.loads(entries[1]["additionalSettings"]), {})
        app["additionalSettings"] = json.dumps(self.portal.obtainium_settings(True))
        self.assertEqual(self.client.put(api + "/" + name, json=payload).status_code, 200)
        self.assertEqual(self.client.post(api, json={**payload, "slug": "taken"}).status_code, 201)
        self.assertEqual(self.client.put(api + "/" + name, json={**payload, "slug": "taken"}).status_code, 409)
        update = {**payload, "slug": "new", "apps": [microg]}
        self.assertEqual(self.client.put(api + "/" + name, json=update).status_code, 200)
        self.assertEqual(self.client.get(public).status_code, 404)
        self.assertNotIn(self.pkg, self.client.get("/packages/new").text)
        self.assertEqual(self.client.delete(api + "/new").status_code, 200)
        self.assertEqual(self.client.get("/packages/new").status_code, 404)
        self.assertEqual(self.client.delete(api + "/new").status_code, 404)

    def test_existing_microg_shares_use_new_id_without_recreation(self):
        import json
        from web.backend.shares import database
        api = "/api/obtainium-packages"
        old = {"package": "app.revanced.android.gms", "name": "MicroG-RE", "additionalSettings": "{}"}
        current = {**old, "package": "app.morphe.android.gms"}
        share = {"mode": "github", "repo": "example/releases", "apps": [old]}
        with database() as db:
            db.execute("INSERT INTO shares VALUES (?, ?)", ("old", json.dumps(share)))
        self.assertEqual(self.client.get(api).json()[0]["apps"], [current])
        page = self.client.get("/packages/old").text
        self.assertIn(current["package"], page)
        self.assertNotIn(old["package"], page)
        self.assertIn("https://github.com/MorpheApp/MicroG-RE", page)
        payload = {**share, "slug": "old", "apps": [current]}
        self.assertEqual(self.client.put(api + "/old", json=payload).status_code, 200)
        payload["apps"].append(old)
        self.assertEqual(self.client.put(api + "/old", json=payload).status_code, 400)

    def test_shares_reject_invalid_names_apps_and_cross_origin_requests(self):
        api = "/api/obtainium-packages"
        payload = {"slug": "one", "mode": "edge", "apps": [
            {"package": "app.revanced.android.gms", "name": "MicroG-RE", "additionalSettings": "{}"}
        ]}
        for slug in ("", "a/b", "abc?", "..", "a" * 65, "bad name"):
            self.assertEqual(self.client.post(api, json={**payload, "slug": slug}).status_code, 400)
        for apps in ([], payload["apps"] * 2, [{**payload["apps"][0], "package": "unknown.app"}]):
            self.assertEqual(self.client.post(api, json={**payload, "apps": apps}).status_code, 400)
        self.assertEqual(self.client.post(api, json=payload, headers={"Origin": "https://other.invalid"}).status_code, 403)
        self.assertEqual(self.client.get(api).json(), [])

    def test_self_hosted_keystore_status_is_read_only(self):
        import os
        url = "/api/settings/keystore?_t=1797607348672"
        key = self.data / "morpheflow.keystore"
        with patch.dict(os.environ, {}, clear=True):
            self.assertEqual(self.client.get(url).json()["status"], "pending")
            self.assertFalse(key.exists())
            os.environ["AUTOMORPH_KEYSTORE_BASE64"] = "private-value"
            self.assertEqual(self.client.get(url).json()["type"], "environment")
            self.assertFalse(key.exists())
            key.write_bytes(b"fixture")
            self.assertEqual(self.client.get(url).json(), {
                "type": "persistent", "status": "present", "read_only": True, "has_custom": False,
            })
            os.environ["MORPHEFLOW_KEYSTORE_PATH"] = str(self.root / "private-name")
            response = self.client.get(url)
            self.assertEqual(response.json()["status"], "missing")
            self.assertNotIn("private", response.text)
            self.assertEqual(key.read_bytes(), b"fixture")
