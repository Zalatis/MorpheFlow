"""Offline regression tests for the self-hosted pipeline."""

import hashlib
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
import apkpure_fetcher as sources
import architecture
import desktop
import downloader
import main
from morphe import Morphe


def apk(path, abis):
    with ZipFile(path, "w") as archive:
        archive.writestr("AndroidManifest.xml", "fixture")
        for abi in abis:
            archive.writestr(f"lib/{abi}/test.so", "fixture")


class PipelineTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.pkg = "org.example.app"

    def test_kazexor_photos_options_before_patch_selection(self):
        pkg = "com.google.android.apps.photos"
        repo = "https://github.com/k4z3x0r/kazexor-patches"
        clone = "Install beside stock Photos (Clone)"
        gms = "GmsCore / MicroG-RE support"
        m = Morphe.__new__(Morphe)
        m.options_dir = self.root
        m.options_checksum_json = self.root / "checksum.json"
        m.repo_details = {repo: {"owner": "k4z3x0r"}}
        m.detailed_patch_list = {app: {"repos": [repo]} for app in (pkg, self.pkg)}
        files = []
        for app in m.detailed_patch_list:
            path = self.root / app / "k4z3x0r_options.json"
            path.parent.mkdir()
            path.write_text(json.dumps([{"patches": {
                clone: {"enabled": False, "options": {"clonePackageName": "old.id"}},
                gms: {"enabled": False, "options": {"microgVariant": "morphe_gms"}},
                "Optional": {"enabled": False},
            }}]))
            files.append(path)
        m.make_options = MagicMock(return_value=files)
        enabled, _ = m.options_main()
        self.assertEqual(set(enabled[pkg]), {clone, gms})
        self.assertNotIn(self.pkg, enabled)
        patches = json.loads(files[0].read_text())[0]["patches"]
        self.assertEqual(patches[clone]["options"]["clonePackageName"], "app.morphe.android.apps.photos")
        self.assertEqual(patches[gms]["options"]["microgVariant"], "morphe_gms")
        self.assertEqual(json.loads(m.options_checksum_json.read_text()), m.generate_checksum(files))

    def test_photos_manifest_guard(self):
        from morphe import kazexor_photos, photos_package_error
        pkg = "com.google.android.apps.photos"
        self.assertFalse(kazexor_photos(pkg, ["https://github.com/k4z3x0r/other"]))
        self.assertTrue(kazexor_photos(pkg, ["https://github.com/K4Z3X0R/kazexor-patches.git"]))
        with patch("pyaxmlparser.APK") as read:
            read.return_value.package = pkg
            self.assertIn(pkg, photos_package_error("output.apk"))
            read.return_value.package = "app.morphe.android.apps.photos"
            self.assertIsNone(photos_package_error("output.apk"))
            read.side_effect = ValueError("invalid manifest")
            self.assertIn("Cannot verify", photos_package_error("output.apk"))

    def test_update_verifies_digest_and_keeps_last_good_release(self):
        meta = MagicMock()
        jar = MagicMock()
        jar.__enter__.return_value.iter_content.return_value = [b"jar"]

        def release(v, data):
            return {
                "tag_name": "v" + v,
                "assets": [
                    {
                        "name": f"morphe-desktop-{v}-all.jar",
                        "digest": "sha256:" + hashlib.sha256(data).hexdigest(),
                    }
                ],
            }

        meta.json.side_effect = [
            release("2.8.0", b"jar"),
            release("2.9.0", b"bad"),
            release("2.10.0", b"jar"),
            release("2.7.0", b"jar"),
        ]
        with (
            patch.dict(os.environ, MORPHE_AUTO_UPDATE="true"),
            patch("desktop.requests.get", side_effect=[meta, jar, meta, jar, meta, jar, meta]),
            patch("desktop.subprocess.run") as java,
        ):
            previous = desktop.refresh(self.root)
            self.assertEqual(previous.read_bytes(), b"jar")
            self.assertEqual(desktop.refresh(self.root), previous)
            java.side_effect = subprocess.TimeoutExpired("java", 1)
            self.assertEqual(desktop.refresh(self.root), previous)
            self.assertEqual(desktop.refresh(self.root), previous)
            self.assertEqual(java.call_count, 2)
            self.assertFalse(list(previous.parent.glob("*.part")))

    def test_unrestricted_patches_cannot_override_a_pinned_base(self):
        m = Morphe.__new__(Morphe)
        m.data_dir = self.root
        m.detailed_patch_list = {self.pkg: {}}
        any_patch = {"repo": ("Universal", (0, 0, 0), "0.0.0")}
        enabled = {
            "a": any_patch,
            "b": {"repo": ("Pinned", (21, 10), "21.10")},
            "c": {"repo": ("Backup", (21, 9), "21.9")},
        }
        req = m.find_package_req({self.pkg: enabled})
        with patch.object(sources, "get_latest_version") as probe:
            plan = main.check_patched_version(req, self.root / "patched", "universal", None, True)
            probe.assert_not_called()
        self.assertEqual(plan[self.pkg]["target_versions"], [("21.10", False), ("21.9", False)])
        self.assertEqual(m.recommended_versions[self.pkg], "21.10")
        req = m.find_package_req({self.pkg: {"a": any_patch}})
        with patch.object(sources, "get_latest_version", return_value={"version": "22.1"}) as probe:
            plan = main.check_patched_version(req, self.root / "patched", "universal", None, True)
            probe.assert_called_once()
            self.assertEqual(plan[self.pkg]["target_versions"], [("22.1", True)])

    def test_patch_bundle_update_rebuilds_only_affected_apps_and_retries_until_success(self):
        m = Morphe.__new__(Morphe)
        m.project_root = self.root
        m.state_dir = self.root / "state"
        m.state_dir.mkdir()
        m.arch = "universal"
        other = "org.other.app"
        shared = "org.shared.app"
        m.detailed_patch_list = {pkg: {} for pkg in (self.pkg, other, shared)}
        m.repo_details = {}
        for repo in ("a", "b"):
            folder = self.root / "tools/morphe-data/patches" / f"{repo}-patches"
            folder.mkdir(parents=True)
            bundle = folder / "v1__bundle.mpp"
            bundle.write_bytes(repo.encode())
            m.repo_details[repo] = {"owner": repo, "repo_name": "patches"}
        enabled = {
            self.pkg: {"one": {"a": ("Patch A", (1, 0), "1.0")},
                       "two": {"b": ("Patch B", (1, 0), "1.0")}},
            other: {"two": {"b": ("Patch B", (1, 0), "1.0")}},
            shared: {"one": {"a": ("Patch A", (1, 0), "1.0")}},
        }
        m.patch_inputs_by_app = m.get_patch_inputs(enabled)
        patched = self.root / "patched"
        paths = {}
        for pkg in enabled:
            folder = patched / pkg / "1.0"
            folder.mkdir(parents=True)
            output = folder / "old.apk"
            output.write_bytes(b"old")
            report = folder / "result.json"
            report.write_text("{}")
            paths[pkg] = (output, report)
            m.write_patched_json(pkg, "1.0", set(m.patch_inputs_by_app[pkg]), 1, 0,
                                 folder / "options.json", output, report, "v1")
        registry_path = m.state_dir / "patched.json"
        def plan():
            return main.check_patched_version({p: ["1.0"] for p in enabled},
                patched, "universal", None, False, patch_inputs=m.patch_inputs_by_app,
                patched_registry=json.loads(registry_path.read_text()))
        self.assertEqual(plan(), {})
        # Non-primary repository changes should also invalidate a multi-repo app.
        repo = m.get_cached_repo_path("b", "patches", "b")
        repo.write_bytes(b"b updated")
        m.patch_inputs_by_app = m.get_patch_inputs(enabled)
        pending = plan()
        self.assertEqual(set(pending), {self.pkg, other})
        self.assertTrue(pending[self.pkg]["rebuild"])
        self.assertEqual(pending[self.pkg]["target_versions"], [("1.0", False)])
        self.assertEqual(plan(), pending)  # Failed/interrupted builds cannot advance the baseline.
        output, report = paths[self.pkg]
        replacement = output.with_name("new.apk")
        replacement.write_bytes(b"rebuilt")
        m.write_patched_json(self.pkg, "1.0", {"a", "b"}, 1, 0,
                             output.with_name("options.json"), replacement, report, "v1")
        self.assertEqual(set(plan()), {other})
        m.update_pending_variant_rebuilds(self.pkg, "1.0", {"armeabi-v7a"})
        self.assertEqual(set(plan()), {self.pkg, other})
        m.update_pending_variant_rebuilds(self.pkg, "1.0", set())
        self.assertEqual(set(plan()), {other})
        # The previous registry entry may predate the fingerprint feature.
        registry = json.loads(registry_path.read_text())
        registry[shared]["1.0"].pop("patch_inputs")
        registry_path.write_text(json.dumps(registry))
        self.assertEqual(set(plan()), {other, shared})
        self.assertTrue(paths[other][0].is_file())

    def test_failed_patch_bundle_download_keeps_old_bundle_and_retries_release(self):
        m = Morphe.__new__(Morphe)
        m.project_root = self.root
        m.repo_versions_json = self.root / "repo_versions.json"
        m.repo_versions_json.write_text(json.dumps({"repo": ["1"]}))
        m.detailed_patch_list = {self.pkg: {"repos": ["repo"]}}
        folder = self.root / "tools/morphe-data/patches/owner-patches"
        folder.mkdir(parents=True)
        old = folder / "v1__bundle.mpp"
        old.write_bytes(b"old")
        m.repo_details = {"repo": {"owner": "owner", "repo_name": "patches", "repo_type": "github",
                                  "api_url": "https://api.github.com/example", "headers": {},
                                  "tag_name": "v2", "release_payload": {"tag_name": "v2", "assets": [
                                      {"name": "bundle.mpp", "browser_download_url": "https://github.com/example/download"}
                                  ]}}}
        with patch.object(m, "find_repo_version", return_value={"repo": ["2"]}), \
                patch("morphe.requests.get", side_effect=__import__("requests").ConnectionError):
            m.scan_updates()
        self.assertEqual(old.read_bytes(), b"old")
        self.assertEqual(json.loads(m.repo_versions_json.read_text()), {"repo": ["1"]})
        self.assertEqual(m.check_repo_update({"repo": ["2"]}), {"repo": {self.pkg}})
        download = MagicMock()
        download.__enter__.return_value.iter_content.return_value = [b"new"]
        with patch.object(m, "find_repo_version", return_value={"repo": ["2"]}), \
                patch("morphe.requests.get", return_value=download):
            m.scan_updates()
        self.assertEqual(json.loads(m.repo_versions_json.read_text()), {"repo": ["2"]})
        self.assertFalse(old.exists())
        self.assertEqual((folder / "v2__bundle.mpp").read_bytes(), b"new")

    def test_community_cli_follows_bundle_manifest(self):
        m = Morphe.__new__(Morphe)
        m.project_root = self.root
        m.morphe_location = self.root / "legacy.jar"
        m.morphe_location.touch()
        m.desktop = self.root / "modern.jar"
        m.repo_details = {}
        for owner, version in (("hyzor", "2.9.0"), ("legacy", "1.14.1")):
            folder = self.root / "tools/morphe-data/patches" / f"{owner}-patches"
            folder.mkdir(parents=True)
            with ZipFile(folder / "bundle.mpp", "w") as archive:
                archive.writestr("META-INF/MANIFEST.MF", f"Patcher-Version: {version}\r\n")
            m.repo_details[owner] = {"owner": owner, "repo_name": "patches"}
        self.assertEqual(m.cli_for(["legacy"]), m.morphe_location)
        self.assertEqual(m.cli_for(["hyzor"]), m.desktop)
        self.assertEqual(m.cli_for(["legacy", "hyzor"]), m.desktop)

    def test_failed_listing_reports_java_cause_and_prevents_partial_build(self):
        m = Morphe.__new__(Morphe)
        m.java_bin = "java"
        m.low_spec_mode = True
        m.get_cached_repo = lambda repo: self.root / repo
        m.cli_for = lambda repos: self.root / "desktop.jar"
        enabled = {self.pkg: {"one": {"bad": "Missing"}, "two": {"good": "Shared"}},
                   "other.app": {"two": {"good": "Shared"}}}

        def run(cmd, **kwargs):
            if str(self.root / "bad") in cmd:
                return subprocess.CompletedProcess(cmd, 1, "", "Exception\nCaused by: MissingClass\n ... 34 more")
            return subprocess.CompletedProcess(cmd, 0, "Index: 1\nName: Shared\n")

        with patch("subprocess.run", side_effect=run), self.assertLogs("morphe", "ERROR") as logs:
            versions = m.get_patch_versions({"bad", "good"}, enabled)
        self.assertIn("Caused by: MissingClass", logs.output[0])
        self.assertEqual(m.listing_failures, {self.pkg: ["bad"]})
        self.assertEqual(set(versions), {"other.app"})
        with self.assertLogs("main", "ERROR") as summary:
            main.check_patched_version({}, self.root, "universal", None, True, listing_failed=True)
        self.assertIn("Patch discovery failed", summary.output[0])

    def test_cli_versions_belong_to_their_own_package(self):
        m = Morphe.__new__(Morphe)
        m.java_bin = "java"
        m.low_spec_mode = True
        m.get_cached_repo = lambda repo: self.root / "bundle.mpp"
        m.cli_for = lambda repos: self.root / "desktop.jar"
        output = ("Index: 1\nName: Shared\nPackage name: org.first\nCompatible versions:\n  9.35.54\n"
                  f"Package name: {self.pkg}\nCompatible versions:\n  21.35.448\n")
        with patch("subprocess.run", return_value=subprocess.CompletedProcess([], 0, output)):
            versions = m.get_patch_versions({"repo"}, {self.pkg: {"a": {"repo": "Shared"}}})
        self.assertEqual(versions[self.pkg]["a"]["repo"][2], "21.35.448")

    def test_merge_catalog_provisioned_options_without_hashes(self):
        m = Morphe.__new__(Morphe)
        m.options_dir = self.root / "options"
        m.repo_details = {"repo1": {"owner": "One"}, "repo2": {"owner": "Two"}}
        app_dir = m.options_dir / self.pkg
        app_dir.mkdir(parents=True)
        for owner in ("One", "Two"):
            (app_dir / f"{owner}_options.json").write_text(json.dumps({
                "meta": {"repo": f"https://github.com/{owner}/patches"},
                "patches": {owner: {"enabled": True}, "Disabled": {"enabled": False}},
            }))
        merged = json.loads(m.merge_target_repos(self.pkg, {"repo1", "repo2"}, "1").read_text())
        self.assertEqual(len(merged), 2)
        self.assertEqual({entry["meta"]["source"] for entry in merged},
                         {"https://github.com/One/patches", "https://github.com/Two/patches"})
        self.assertTrue(all(not entry["patches"]["Disabled"]["enabled"] for entry in merged))

    def test_google_play_rate_limit_skips_further_delivery_requests(self):
        client = downloader.Downloader(self.root, "universal", self.root)
        error = subprocess.CalledProcessError(5, ["goopdl"], stderr="HTTP 429")
        with (
            patch.object(sources, "_provider_until", {}),
            patch.object(sources.time, "monotonic", return_value=10) as clock,
            patch.object(downloader, "languages", return_value="fr,en"),
            patch("subprocess.run", side_effect=error) as run,
            patch.object(sources, "query_apkpure_api", return_value={
                "matched_version": {"version_code": "123", "download_link": "https://example.org/a"}
            }),
        ):
            self.assertEqual(client.goopdl(self.pkg, "arm64", "123", self.root, self.root),
                             (False, "rate limited"))
            self.assertEqual(client.gplay_dl(self.pkg, "arm64-v8a", ["123"], "1", self.root, self.root),
                             (False, "rate limited"))
            run.assert_called_once()
            self.assertEqual(next(downloader.candidates(self.pkg, "1", "universal", None, {}))[0], "apkpure")
            clock.return_value = 311
            self.assertEqual(next(downloader.candidates(self.pkg, "1", "universal", None, {}))[0], "gplay")

    def test_apkcombo_forbidden_probe_is_not_repeated_for_download(self):
        from urllib.error import HTTPError
        with (
            patch.object(sources, "_provider_until", {}),
            patch.object(sources, "get_apkcombo_slug", side_effect=HTTPError("url", 403, "Forbidden", {}, None)) as slug,
        ):
            self.assertIsNone(sources._probe_apkcombo_latest(self.pkg, "universal", False, 5))
            links = downloader.candidates(self.pkg, "1", "universal", None, {"type": "apkcombo"})
            self.assertEqual(next(links)[0], "gplay")
            slug.assert_called_once()

    def test_play_is_lazy_and_preserves_explicit_provider(self):
        with patch.object(
            sources,
            "query_apkpure_api",
            return_value={
                "matched_version": {"version_code": "123", "download_link": "https://example.org/base"}
            },
        ) as pure:
            links = downloader.candidates(self.pkg, "1", "universal", None, {})
            self.assertEqual(next(links), ("gplay", None, []))
            pure.assert_not_called()
            self.assertEqual(next(links), ("gplay", None, ["123"]))
            self.assertEqual(next(links)[0], "apkpure")
            links = downloader.candidates(self.pkg, "1", "universal", None, {"type": "apkpure"})
            self.assertEqual(next(links)[0], "apkpure")

    def test_latest_play_short_circuits_mirrors(self):
        with (
            patch.object(sources, "_probe_google_play_latest", return_value={"version": "2"}),
            patch.object(sources, "_probe_uptodown_latest") as mirror,
        ):
            result = sources.get_latest_version(self.pkg, "universal", self.root / "sources")
            self.assertEqual(result["winning_source"], "google_play")
            mirror.assert_not_called()

    def test_apkpure_filters_unrelated_entries_and_prefers_link(self):
        good = dict(
            package_name=self.pkg, version_name="2", version_code="20", download_link="https://example.org/a"
        )
        response = MagicMock(content=b"fixture", headers={})
        with (
            patch.object(sources.requests, "get", return_value=response),
            patch.object(
                sources,
                "extract_versions",
                side_effect=[[dict(good, package_name="wrong"), dict(good, download_link=None)], [good]],
            ),
        ):
            match = sources.query_apkpure_api(self.pkg, "arm64-v8a", "2")
            self.assertEqual(match["matched_version"], good)

    def test_apkpure_retains_distinct_downloads_with_same_version_code(self):
        def entry(link, digest, version="1.2"):
            return dict(package_name=self.pkg, version_name=version, version_code="12",
                        sha1=digest, download_link="https://example.org/" + link)

        entries = [entry("32", "a"), entry("duplicate", "a"), entry("64", "b"), entry("other", "c", "2")]
        response = MagicMock(content=b"fixture", headers={})
        with (
            patch.object(sources.requests, "get", return_value=response),
            patch.object(sources, "extract_versions", return_value=entries),
        ):
            candidates = downloader.candidates(self.pkg, "1.2", "arm64-v8a", None, {})
            self.assertEqual(next(candidates), ("gplay", None, []))
            self.assertEqual(next(candidates), ("gplay", None, ["12"]))
            self.assertEqual(next(candidates), ("apkpure", "https://example.org/32", []))
            self.assertEqual(next(candidates), ("apkpure", "https://example.org/64", []))
            result = sources.query_apkpure_api(self.pkg, "arm64-v8a", "1.2")
            self.assertEqual(result["variants"], [entries[0], entries[2]])

    def test_universal_probe_keeps_verified_arm_variants_for_fallback(self):
        dl = downloader.Downloader(self.root / "original", "universal", self.root)
        results = []

        def download(pkg, details, staged, *args):
            result, _ = staged.download_package_main(pkg, "1")
            results.append((staged.architecture, bool(result)))
            return False, None, [], None, None, None

        def deliver(pkg, url, source, folder, version):
            apk(folder / (pkg + ".apk"), [url])
            return True, "success"

        with (
            patch.object(downloader, "candidates", return_value=[("apkpure", a, []) for a in architecture.ARM]),
            patch.object(dl, "link_dl", side_effect=deliver) as transfer,
            patch.object(dl, "apk_version", return_value=(True, None)),
        ):
            architecture.build_variants(download, {}, self.pkg, {"target_versions": [("1", False)]},
                dl, MagicMock(arch="universal"), {}, self.root / "patched", False, True)
            self.assertEqual(results, [("universal", False), ("arm64-v8a", True), ("armeabi-v7a", True)])
            self.assertEqual(transfer.call_count, 2)
            self.assertFalse(list(self.root.glob(".mf-variants-*")))

    def test_rejected_base_is_not_reserved_for_another_architecture(self):
        dl = downloader.Downloader(self.root, "universal", self.root)
        dl.variant_cache = self.root / "variants"
        apk(self.root / "wrong.apk", ["arm64-v8a"])
        with patch.object(dl, "apk_version", return_value=(False, "incorrect_package")):
            dl._reserve_arm_variant(self.root, self.pkg, "1")
        self.assertFalse(dl.variant_cache.exists())

    def test_apkcombo_skips_malformed_variant(self):
        html = "".join(
            f'<a class="variant" href="{link}"><span class="vername">1.2</span>'
            '<span class="vercode">123</span></a>'
            for link in ["/d?u=!", "/r2?u=https%3A%2F%2Fexample.org%2Fa.apk"]
        )
        with patch.object(sources, "fetch_html", return_value=html):
            info = sources.get_apkcombo_variant_info(
                "https://apkcombo.com/test", self.pkg, "1.2", "arm64-v8a"
            )
            self.assertEqual(info["download_url"], "https://example.org/a.apk")

    def test_uptodown_metadata(self):
        html = '<div data-package-name="org.example.app"></div>'
        self.assertEqual(
            sources.extract_uptodown_package_name(sources.BeautifulSoup(html, "html.parser")), self.pkg
        )

    def test_uptodown_resolves_old_version_using_canonical_host(self):
        page = MagicMock(
            status_code=200,
            text='<div class="version">3.0</div>'
            '<button id="detail-download-button" data-app-id="12" data-file-id="9"></button>',
        )
        versions = MagicMock(
            status_code=200, text='<div data-version-id="7"><span class="version-name">1.2</span></div>'
        )
        with (
            patch.object(
                sources, "get_uptodown_app_url", return_value="https://test.en.uptodown.com/android"
            ),
            patch.object(sources.requests, "Session") as session,
            patch.object(
                sources.UptodownClient, "get_download_url", return_value="https://example.org/a.apk"
            ) as get,
        ):
            session.return_value.get.side_effect = [page, versions]
            link, error = sources.query_uptodown(self.pkg, "1.2", "arm64-v8a")
            self.assertIsNone(error)
            self.assertEqual(link, "https://example.org/a.apk")
            get.assert_called_once_with("12", "7")

    def test_play_split_locales_and_unavailable_mirror(self):
        response = MagicMock(returncode=0, stdout="config.fr config.zh-rTW config.arm64_v8a")
        with patch.object(downloader.subprocess, "run", return_value=response):
            tags = downloader.languages(["download", self.pkg, "--arch", "arm64"]).split(",")
            self.assertIn("fr", tags)
            self.assertIn("zh-TW", tags)
            self.assertNotIn("arm64", tags)
        with (
            patch.object(sources, "query_apkpure_api", side_effect=RuntimeError),
            patch.object(sources, "get_apkcombo_slug", side_effect=RuntimeError),
            patch.object(sources, "query_uptodown", return_value=("https://example.org/test", None)),
        ):
            links = downloader.candidates(self.pkg, "1", "universal", None, {})
            self.assertEqual(next(links)[0], "gplay")
            self.assertEqual(next(links)[0], "uptodown")

    def test_missing_compatibility_is_not_a_key_error(self):
        m = Morphe.__new__(Morphe)
        with self.assertRaisesRegex(ValueError, "No compatible"):
            m.check_options_to_use(self.pkg, "1.2", False, {}, 1)

    def test_interrupted_uptodown_transfer_restarts_with_fresh_link(self):
        def partial():
            yield b"partial"
            raise downloader.requests.ConnectionError("transfer interrupted")

        path = self.root / "fixture.apk"
        apk(path, architecture.ARM)
        dl = downloader.Downloader(self.root, "universal", self.root)
        broken, good = MagicMock(), MagicMock()
        for response, chunks in ((broken, partial()), (good, [path.read_bytes()])):
            stream = response.__enter__.return_value
            stream.is_redirect = False
            stream.iter_content.return_value = chunks
        with (
            patch.object(downloader.requests, "get", side_effect=[broken, good]) as get,
            patch.object(sources, "query_uptodown", return_value=("https://example.org/new", None)),
            patch.object(downloader.time, "sleep"),
        ):
            ok, _ = dl.link_dl(self.pkg, "https://example.org/old", "uptodown", self.root, "1")
            self.assertTrue(ok)
            self.assertEqual(get.call_count, 2)
            self.assertEqual(get.call_args.args[0], "https://example.org/new")
            self.assertEqual((self.root / (self.pkg + ".apk")).read_bytes(), path.read_bytes())

    def test_no_apkmirror_code_lookup_when_play_is_paused(self):
        with (
            patch.object(sources, "_provider_until", {"google_play": float("inf")}),
            patch.object(sources, "get_apkmirror_version_code") as lookup,
            patch.object(sources, "query_apkpure_api", return_value={}),
            patch.object(sources, "get_apkcombo_slug", side_effect=RuntimeError),
            patch.object(sources, "query_uptodown", return_value=(None, None)),
            patch.object(sources, "query_aptoide", return_value=(None, None, None)),
        ):
            self.assertEqual(list(downloader.candidates(self.pkg, "1", "universal", None, {})), [])
            lookup.assert_not_called()

    def test_arm_build_reuses_compatible_universal_cache(self):
        dl = downloader.Downloader(self.root / "original", "universal", self.root)
        cached = dl.org_path / self.pkg / "1/universal/base.apk"
        cached.parent.mkdir(parents=True)
        apk(cached, architecture.ARM)
        seen = []

        def upstream(pkg, details, staged, *args):
            seen.append((staged.org_path / pkg / "1/base.apk").is_file())
            return False, None, [], None, None, None

        architecture.build_variants(upstream, {self.pkg: "arm64-v8a"}, self.pkg,
            {"target_versions": [("1", False)]}, dl, MagicMock(), {}, self.root / "patched", False, True)
        self.assertEqual(seen, [True])

    def test_html_is_not_an_apk(self):
        response = MagicMock()
        response.__enter__.return_value.is_redirect = False
        response.__enter__.return_value.iter_content.return_value = [b"<html>not an APK</html>"]
        dl = downloader.Downloader(self.root, "universal", self.root)
        with patch.object(downloader.requests, "get", return_value=response):
            self.assertFalse(dl.link_dl(self.pkg, "https://example.org", "aptoide", self.root, "1")[0])
        self.assertFalse(list(self.root.iterdir()))

    def test_xapk_requires_both_arm_variants_for_universal(self):
        buf = io.BytesIO()
        apk(buf, [architecture.ARM[0]])
        path = self.root / "test.xapk"
        with ZipFile(path, "w") as archive:
            archive.writestr("split.apk", buf.getvalue())
        self.assertFalse(architecture.compatible(path, "universal"))
        self.assertTrue(architecture.compatible(path, architecture.ARM[0]))

    def test_fallback_registers_only_primary_and_publishes_both(self):
        calls = []

        class Worker:
            arch = "universal"
            write_patched_json = MagicMock()

            def check_options_to_use(self, *args):
                return {"test"}, None

            def patch(self, pkg, ver, repos, options, run, attempt, strip):
                assert strip
                dest = self.patched_dir / pkg / ver
                dest.mkdir(parents=True)
                output = dest / "test.apk"
                apk(output, [self.arch])
                report = dest / "result.json"
                report.write_text("{}")
                self.pending_result = architecture.PatchResult(
                    pkg, ver, repos, run, attempt, options, output, report, None
                )
                return True, output, None

        class Download:
            def download_package_main(self, pkg, ver):
                calls.append(self.architecture)
                return self.architecture != "universal", None

        dl = Download()
        dl.org_path = self.root / "original"
        worker = Worker()
        result = architecture.build_variants(
            main.patch_piepline,
            {},
            self.pkg,
            {"target_versions": [("1", False)]},
            dl,
            worker,
            {},
            self.root / "patched",
            False,
            True,
        )
        self.assertEqual(calls, list(architecture.TARGETS))
        self.assertTrue(result[0])
        self.assertTrue(result[1].is_file())
        worker.write_patched_json.assert_called_once()
        self.assertEqual(len(list(self.root.rglob("*.apk"))), 2)

    def test_signing_key_created_once(self):
        m = Morphe.__new__(Morphe)
        m.data_dir = m.project_root = self.root

        def generate(cmd, **kwargs):
            if "-genkeypair" in cmd:
                Path(cmd[cmd.index("-keystore") + 1]).write_bytes(b"fixture")
                return
            raise FileNotFoundError()

        with patch.dict(os.environ, {}, clear=True), patch("subprocess.run", side_effect=generate):
            path = m._resolve_keystore()
            self.assertTrue(path.is_file())
            self.assertEqual(path, m._resolve_keystore())


if __name__ == "__main__":
    unittest.main()
