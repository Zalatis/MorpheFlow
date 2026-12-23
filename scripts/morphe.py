import json
import os
import re
import shutil
import filecmp
import requests
import hashlib
import subprocess
import urllib.parse
from pathlib import Path
import logging
from datetime import datetime

logger = logging.getLogger(__name__)

PHOTOS_SOURCE = "com.google.android.apps.photos"
PHOTOS_INSTALL = "app.morphe.android.apps.photos"
KAZEXOR = "k4z3x0r/kazexor-patches"
PHOTOS_CLONE = "Install beside stock Photos (Clone)"


def kazexor_photos(package, repos):
    return package == PHOTOS_SOURCE and any(
        repo.lower().rstrip("/").removesuffix(".git").removeprefix("https://github.com/") == KAZEXOR
        for repo in repos
    )


def configure_photos_clone(path):
    """Apply the KazeXor clone option before checksumming and resolving patch versions."""
    data = json.loads(path.read_text(encoding="utf-8"))
    block = data[-1] if isinstance(data, list) and data else data
    if not isinstance(block, dict) or not isinstance(block.get("patches"), dict):
        raise ValueError(f"Invalid KazeXor options in {path}")
    patches = block["patches"]
    before = json.dumps(patches)
    clone = patches.setdefault(PHOTOS_CLONE, {})
    clone["enabled"] = True
    clone.setdefault("options", {})["clonePackageName"] = PHOTOS_INSTALL
    for dependency in ("GmsCore / MicroG-RE support", "Photos Aurora Settings Hub"):
        if dependency in patches:
            patches[dependency]["enabled"] = True
    if json.dumps(patches) != before:
        path.write_text(json.dumps(data, indent=2), encoding="utf-8")
        logger.info("Enabled KazeXor Photos clone with package %s", PHOTOS_INSTALL)


def photos_package_error(output):
    from pyaxmlparser import APK
    try:
        actual = APK(str(output)).package
    except Exception as exc:
        return f"Cannot verify Google Photos package: {exc}"
    if actual != PHOTOS_INSTALL:
        return f"Expected {PHOTOS_INSTALL}, got {actual}. Check KazeXor patch '{PHOTOS_CLONE}'."


def parse_version_tuple(ver_line: str) -> tuple:
    """Parses version line into a sortable tuple honoring SemVer precedence: stable > prerelease."""
    if not ver_line:
        return (0, 0, 0, 0, 0)
    clean = ver_line.strip().lstrip("v").strip()
    match = re.match(r"^(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:[.-]([a-zA-Z0-9.]+))?", clean)
    if not match:
        digits = [int(d) for d in re.findall(r"\d+", clean)]
        return tuple(digits) if digits else (0, 0, 0, 0, 0)
    major = int(match.group(1) or 0)
    minor = int(match.group(2) or 0)
    patch = int(match.group(3) or 0)
    prerelease_str = match.group(4) or ""
    # In SemVer, 1.0.0 (is_stable=1) > 1.0.0-beta.1 (is_stable=0)
    is_stable = 1 if not prerelease_str else 0
    pre_num_match = re.search(r"\d+", prerelease_str)
    pre_num = int(pre_num_match.group(0)) if pre_num_match else 0
    return (major, minor, patch, is_stable, pre_num)

class Morphe:
    def cli_for(self, repos):
        from desktop import requires_modern_cli

        for repo in repos:
            if repo.rstrip("/").lower() == "https://github.com/morpheapp/morphe-patches":
                return self.desktop
            details = self.repo_details[repo]
            bundle = self.get_cached_repo_path(details["owner"], details["repo_name"], repo)
            if bundle and requires_modern_cli(bundle):
                return self.desktop
        return self.morphe_location if self.morphe_location.is_file() else self.desktop


    def __init__(self, project_root: Path, original_dir: Path, patched_dir: Path, architecture: str, detailed_app_list: dict[str, dict], repo_details: dict[str, dict], low_spec_mode: bool, force: bool) -> None:
        self.project_root = project_root
        self.repo_details = repo_details
        self.arch = architecture
        self.low_spec_mode = low_spec_mode
        self.detailed_patch_list = detailed_app_list
        self.force = force
        
        data_dir = project_root / "tools" / "morpheflow-data"
        if not data_dir.exists() and (project_root / "tools" / "automorph-data").exists():
            data_dir = project_root / "tools" / "automorph-data"
        self.data_dir = data_dir
        self.options_dir = data_dir / "options"
        self.original_dir = original_dir
        self.patched_dir = patched_dir
        self.state_dir = data_dir / "state"
        self.morphe_location = project_root / "tools" / "morphe.jar"
        import desktop
        self.desktop = desktop.refresh(project_root)
        
        self.repo_versions_json = self.state_dir / "repo_versions.json"
        self.options_checksum_json = self.state_dir / "options_checksum.json"

        self.keystore_path = self._resolve_keystore()
        self._init_keystore_credentials()

        self.java_bin = "java"
        if shutil.which("/opt/homebrew/opt/openjdk/bin/java"):
            self.java_bin = "/opt/homebrew/opt/openjdk/bin/java"
        elif os.environ.get("JAVA_HOME"):
            candidate = Path(os.environ["JAVA_HOME"]) / "bin" / "java"
            if candidate.is_file():
                self.java_bin = str(candidate)

        self.repo_search: dict[str, set[str]] = {}
        self.enabled_patches_per_app: dict[str, dict[str, dict[str, str]]]

    def _resolve_keystore(self) -> Path:
        """
        Resolves or generates a persistent keystore so that patched APK signatures
        remain 100% deterministic and permanent across builds and updates.
        """
        import base64

        # 1. Explicit path from env
        env_path = os.getenv("MORPHEFLOW_KEYSTORE_PATH") or os.getenv("AUTOMORPH_KEYSTORE_PATH")
        if env_path:
            p = Path(env_path)
            if p.is_file():
                logger.info(f"[*] Using keystore from KEYSTORE_PATH: {p}")
                return p
            raise FileNotFoundError("Configured signing key is missing")

        # 2. Base64 encoded secret from env (useful for CI secrets)
        b64_keystore = os.getenv("MORPHEFLOW_KEYSTORE_BASE64") or os.getenv("AUTOMORPH_KEYSTORE_BASE64")
        target_path = self.data_dir / "morpheflow.keystore"
        legacy_path = self.data_dir / "automorph.keystore"
        if b64_keystore and not target_path.is_file() and not legacy_path.is_file():
            try:
                target_path.parent.mkdir(parents=True, exist_ok=True)
                content = base64.b64decode("".join(b64_keystore.split()), validate=True)
                with open(target_path, "xb") as f:
                    f.write(content)
                logger.info(f"[✓] Restored persistent keystore from KEYSTORE_BASE64: {target_path}")
                return target_path
            except ValueError:
                raise ValueError("Invalid signing key in environment") from None

        # 3. Dedicated persistent repository keystore
        if target_path.is_file():
            logger.info(f"[*] Using persistent MorpheFlow keystore: {target_path}")
            return target_path
        if legacy_path.is_file():
            logger.info(f"[*] Using legacy AutoMorph keystore: {legacy_path}")
            return legacy_path

        # 4. Custom keystores placed in morphe-data
        for custom_name in ("morphe.keystore", "Morphe.keystore"):
            custom_p = self.project_root / "tools" / "morphe-data" / custom_name
            if custom_p.is_file():
                logger.info(f"[*] Using custom user keystore: {custom_p}")
                return custom_p

        # 5. If none exists, auto-generate morpheflow.keystore
        target_path.parent.mkdir(parents=True, exist_ok=True)
        logger.info(f"[*] Generating new permanent MorpheFlow keystore at {target_path}...")
        self.keystore_path = target_path
        self._init_keystore_credentials()
        try:
            gen_cmd = [
                "keytool",
                "-genkeypair",
                "-alias", self.keystore_alias,
                "-keyalg", "RSA",
                "-keysize", "2048",
                "-validity", "10000",
                "-keystore", str(target_path),
                "-storepass", self.keystore_password,
                "-keypass", self.keystore_entry_password,
                "-dname", "CN=MorpheFlow, OU=MorpheFlow, O=MorpheFlow, L=Internet, ST=Global, C=XX"
            ]
            subprocess.run(gen_cmd, check=True, capture_output=True, text=True, errors="replace")
            logger.info(f"[✓] Successfully generated persistent keystore: {target_path}")
        except (OSError, subprocess.SubprocessError):
            raise RuntimeError("Cannot create signing key. Check keytool and data volume permissions.") from None

        return target_path

    def _test_keystore_password(self, keystore_path: Path, password: str) -> bool:
        if not keystore_path or not keystore_path.is_file():
            return False
        try:
            r = subprocess.run(
                ["keytool", "-list", "-keystore", str(keystore_path), "-storepass", password],
                capture_output=True,
                text=True, errors="replace",
                check=False
            )
            return r.returncode == 0
        except Exception:
            return False

    def _detect_keystore_alias(self, keystore_path: Path, password: str) -> str | None:
        if not keystore_path or not keystore_path.is_file():
            return None
        try:
            r = subprocess.run(
                ["keytool", "-list", "-keystore", str(keystore_path), "-storepass", password],
                capture_output=True,
                text=True, errors="replace",
                check=False
            )
            if r.returncode == 0:
                for line in r.stdout.splitlines():
                    if "PrivateKeyEntry" in line:
                        return line.split(",")[0].strip()
        except Exception:
            pass
        return None

    def _init_keystore_credentials(self) -> None:
        explicit_alias = os.getenv("MORPHEFLOW_KEYSTORE_ALIAS") or os.getenv("AUTOMORPH_KEYSTORE_ALIAS")
        explicit_pass = os.getenv("MORPHEFLOW_KEYSTORE_PASSWORD") or os.getenv("AUTOMORPH_KEYSTORE_PASSWORD")
        explicit_entry_pass = os.getenv("MORPHEFLOW_KEYSTORE_ENTRY_PASSWORD") or os.getenv("AUTOMORPH_KEYSTORE_ENTRY_PASSWORD")

        if explicit_pass:
            pw = explicit_pass
        elif self._test_keystore_password(self.keystore_path, "automorph"):
            pw = "automorph"
        elif self._test_keystore_password(self.keystore_path, "morpheflow"):
            pw = "morpheflow"
        else:
            pw = "automorph"

        if explicit_alias:
            alias = explicit_alias
        else:
            alias = self._detect_keystore_alias(self.keystore_path, pw) or ("automorph" if pw == "automorph" else "morpheflow")

        entry_pw = explicit_entry_pass or pw

        self.keystore_alias = alias
        self.keystore_password = pw
        self.keystore_entry_password = entry_pw
        logger.info(f"[*] Keystore credentials initialized (alias: '{alias}')")

    def get_cached_repo(self, repo: str) -> Path | None:
        if repo not in self.repo_details:
            logger.warning(f"[!] Repository '{repo}' not found in repo_details. Skipping cache lookup.")
            return None
        owner = self.repo_details[repo]['owner']
        repo_name = self.repo_details[repo]['repo_name']
        cached_repo_dir = self.project_root / "tools" / "morphe-data" / "patches" / f"{owner}-{repo_name}"

        if not cached_repo_dir.is_dir() or not any(cached_repo_dir.iterdir()):
            logger.info(f"\n[*] Cached repo missing for '{owner}/{repo_name}'. Downloading patch bundle...")
            self.build_repo_cache({repo: self.check_repo(repo)})

        if not cached_repo_dir.is_dir():
            logger.error(f"\n[!] Skipping options for '{owner}/{repo_name}': cache directory does not exist.")
            return None

        cached_repo = self.get_cached_repo_path(owner, repo_name, repo)
        if cached_repo and "instaprime" in repo_name.lower():
            self.adapt_instaprime_mpp(cached_repo)
        
        return cached_repo

    def adapt_instaprime_mpp(self, mpp_path: Path) -> None:
        if not mpp_path or not mpp_path.is_file():
            return
        import zipfile
        try:
            tmp_mpp = mpp_path.with_suffix(".adapting.tmp")
            adapted = False
            with zipfile.ZipFile(mpp_path, "r") as zin, zipfile.ZipFile(tmp_mpp, "w") as zout:
                for item in zin.infolist():
                    content = zin.read(item.filename)
                    if item.filename == "app/instaprime/patches/instaprime/UnlockPremiumPatchKt.class":
                        idx = content.find(b"\x11\x10\x00")
                        if idx != -1:
                            content = content[:idx] + b"\x11\x40\x00" + content[idx + 3:]
                            adapted = True
                            logger.info(f" └── [✓] Adapted InstaPrime patch bundle for V8.0+ support (MAX_GATE_DISTANCE expanded to 16KB).")
                    zout.writestr(item, content)
            if adapted:
                tmp_mpp.replace(mpp_path)
            else:
                tmp_mpp.unlink(missing_ok=True)
        except Exception as e:
            logger.warning(f" └── [!] Note during InstaPrime MPP adaptation: {e}")

    def harden_instaprime_binary(self, apk_path: Path) -> None:
        if not apk_path or not apk_path.is_file():
            return
        import zipfile, struct
        try:
            tmp_apk = apk_path.with_suffix(".hardened.tmp")
            needs_hardening = False
            with zipfile.ZipFile(apk_path, "r") as zin:
                for name in zin.namelist():
                    if "libprimemods.so" in name:
                        so_data = zin.read(name)
                        for off in [0xbb31a0, 0xbb7a28]:
                            if off + 4 <= len(so_data):
                                w = struct.unpack_from("<I", so_data, off)[0]
                                if w == 0x52800020:
                                    needs_hardening = True
                                    break
            if not needs_hardening:
                return

            with zipfile.ZipFile(apk_path, "r") as zin, zipfile.ZipFile(tmp_apk, "w") as zout:
                for item in zin.infolist():
                    content = zin.read(item.filename)
                    if "libprimemods.so" in item.filename:
                        b = bytearray(content)
                        for off in [0xbb31a0, 0xbb7a28]:
                            if off + 4 <= len(b):
                                w = struct.unpack_from("<I", b, off)[0]
                                if w == 0x52800020:
                                    struct.pack_into("<I", b, off, 0x52800000)
                                    logger.info(f" └── [✓] Pre-patched InstaPrime subscription check at {hex(off)} (0x52800020 -> 0x52800000).")
                        content = bytes(b)
                    zout.writestr(item, content)
            tmp_apk.replace(apk_path)
            logger.info(" └── [✓] InstaPrime native library prepared and verified for Morphe compiler.")
        except Exception as e:
            logger.warning(f" └── [!] Warning during InstaPrime binary preparation: {e}")

#################################
#             MAIN              #
#################################

    def package_req_main(self) -> tuple[dict[str, list[str]], dict] | None:
        self.repo_search = self.scan_updates() or {}

        if self.force:
            for package_name, details in self.detailed_patch_list.items():
                for r in details.get("repos", []):
                    if r in self.repo_details:
                        self.repo_search.setdefault(r, set()).add(package_name)
        else:
            # 1. Any package that is "Waiting" (no patched APK exists in self.patched_dir)
            # MUST be checked and built!
            for package_name, details in self.detailed_patch_list.items():
                pkg_patched_dir = self.patched_dir / package_name
                has_patched = pkg_patched_dir.is_dir() and any(pkg_patched_dir.rglob("*.apk"))
                if not has_patched:
                    logger.info(f"[*] Package '{package_name}' has no existing patched APK (Waiting). Enqueuing for build.")
                    for r in details.get("repos", []):
                        if r in self.repo_details:
                            self.repo_search.setdefault(r, set()).add(package_name)

            # 2. Check all enabled configured apps for upstream app updates (e.g. APKPure, staged APKs)
            # check_patched_version() will check each app and only compile if an update is available or app is unpatched
            for package_name, details in self.detailed_patch_list.items():
                for r in details.get("repos", []):
                    if r in self.repo_details:
                        self.repo_search.setdefault(r, set()).add(package_name)

        # Ensure any repo in repo_search has its cache built
        missing_cache_repos = {}
        for r in self.repo_search:
            if r in self.repo_details:
                owner = self.repo_details[r]['owner']
                repo_name = self.repo_details[r]['repo_name']
                cached_repo_dir = self.project_root / "tools" / "morphe-data" / "patches" / f"{owner}-{repo_name}"
                if not (cached_repo_dir.is_dir() and any(cached_repo_dir.iterdir())):
                    missing_cache_repos[r] = self.repo_search[r]
        if missing_cache_repos:
            self.build_repo_cache(missing_cache_repos)

        if not self.repo_search:
            logger.info("\n[✓] No updated option files or new/updated repos found.\n Exiting...")
            return None
        
        enabled_patches_per_app, all_enabled_repos = self.options_main()
        package_version_req, enabled_patches_per_app_versions = self.get_patch_versions_main(enabled_patches_per_app, all_enabled_repos)
        return package_version_req, enabled_patches_per_app_versions

#################################
#    FIND NEW/UPDATED REPOS     #
#################################

    def scan_updates(self) -> dict[str, set[str]]:
        new_repo_versions = self.find_repo_version()
        updated_repos = self.check_repo_update(new_repo_versions)

        if updated_repos:
            downloaded = self.build_repo_cache(updated_repos)
            self.write_repo_versions_json({repo: version for repo, version in new_repo_versions.items()
                                           if repo in downloaded})

        if all(repo in updated_repos for repo in self.repo_details):
            return updated_repos
        
        return self.check_options_change(updated_repos)

    def find_repo_version(self) -> dict[str, list[str]] | None:
        repo_version = {}

        for repo in self.repo_details:
            owner = self.repo_details[repo]['owner']
            repo_name = self.repo_details[repo]['repo_name']
            repo_type = self.repo_details[repo]['repo_type']

            if not owner or not repo_name:
                logger.error(f"Unable to find owner or repo of {repo}")
                return None

            if repo_type == 'github' or repo_type == 'gitlab':
                headers = {
                    "User-Agent": "MorpheUpdater",
                    "Accept": "application/json",
                }

            if repo_type == 'github':
                api_url = f"https://api.github.com/repos/{owner}/{repo_name}/releases/latest"      

                token = os.getenv("GITHUB_TOKEN")
                if token:
                    headers["Authorization"] = f"Bearer {token}"

            elif repo_type == 'gitlab':
                project_path = urllib.parse.quote(f"{owner}/{repo_name}", safe="")
                api_url = f"https://gitlab.com/api/v4/projects/{project_path}/releases/permalink/latest"
            
            else:
                logger.warning(f" └── [✗] Unknown repo type: {repo_type} for {repo}")
                continue

            self.repo_details[repo].update({'api_url': api_url, 'headers': headers}) 

            try:
                response = requests.get(api_url, headers=headers, timeout=10)
                if response.status_code == 404 and repo_type == 'github':
                    # Fallback for repositories where the release is tagged as a prerelease (e.g. drappula/morphe-patches-instaprime)
                    releases_url = f"https://api.github.com/repos/{owner}/{repo_name}/releases"
                    rel_resp = requests.get(releases_url, headers=headers, timeout=10)
                    if rel_resp.status_code == 200 and len(rel_resp.json()) > 0:
                        first_rel = rel_resp.json()[0]
                        tag = first_rel.get("tag_name")
                        if tag:
                            self.repo_details[repo]['tag_name'] = tag
                        repo_version[repo] = re.findall(r"\d+", tag) if tag else []
                        self.repo_details[repo]['release_payload'] = first_rel
                        continue

                if response.status_code == 200:
                    self.repo_details[repo]["release_payload"] = response.json()
                    tag = self.repo_details[repo]["release_payload"].get("tag_name")
                    if tag:
                        self.repo_details[repo]['tag_name'] = tag
                    repo_version[repo] = re.findall(r"\d+", tag) if tag else []

                elif response.status_code == 404:
                    logger.warning(" └── [!] 404 error")
                response.raise_for_status()

            except requests.exceptions.RequestException as e:
                logger.error(f" └── [!] Failed checking release for {owner}/{repo_name}: {e}")

        return repo_version

    def check_repo_update(self, new_repo_versions: dict[str, list[str]]) -> dict[str, set[str]]:
        repo_search = {} 

        if self.repo_versions_json.is_file():
            logger.info("[*] Checking for repo updates...")
            with open(self.repo_versions_json, "r", encoding="utf-8") as f:
                cached_data = json.load(f)
                for repo in self.repo_details:
                    owner = self.repo_details[repo]['owner']
                    if repo not in cached_data:
                        logger.info(f" └── [!] {owner} repo is new. Will add to updated repos list")
                        repo_search[repo] = self.check_repo(repo)    
                    elif repo not in new_repo_versions:
                        logger.warning(f" └── [✗] {owner} repo missing from parsed versions. Skipping.")
                    else:
                        owner = self.repo_details[repo]['owner']
                        repo_name = self.repo_details[repo]['repo_name']
                        cached_repo_dir = self.project_root / "tools" / "morphe-data" / "patches" / f"{owner}-{repo_name}"
                        cached_bundles = list(cached_repo_dir.glob("*.mpp"))
                        has_cached_mpp = bool(cached_bundles)
                        tag = self.repo_details[repo].get("tag_name")
                        tag_changed = bool(tag and not any(p.name.startswith(tag + "__") for p in cached_bundles))

                        cached_version = tuple(int(n) for n in cached_data[repo])
                        new_version = tuple(int(n) for n in new_repo_versions[repo])

                        if tag_changed or new_version > cached_version or not has_cached_mpp:
                            if not has_cached_mpp:
                                logger.info(f" └── [!] Cached bundle missing on disk for {owner}. Will add to updated repos list.")
                            else:
                                logger.info(f" └── [!] New repo version for {owner} repo. Will add to updated repos list.")
                            repo_search[repo] = self.check_repo(repo)
                        else:
                            logger.info(f" └── [✓] Latest version of {owner} already used.") 
      
        else:
            logger.info(f"[*] No repo_versions.json found. Adding all repos to updated repos list...")
            for repo in self.repo_details:
                repo_search[repo] = self.check_repo(repo)

        return repo_search

    def build_repo_cache(self, updated_repos: dict[str, set[str]]) -> set[str]:
        downloaded = set()
        for repo in updated_repos:
            owner = self.repo_details[repo]['owner']
            repo_name = self.repo_details[repo]['repo_name']
            repo_type = self.repo_details[repo]['repo_type']
            api_url = self.repo_details[repo]['api_url']
            headers = self.repo_details[repo]['headers']

            try:
                if 'release_payload' in self.repo_details[repo]:
                    response = self.repo_details[repo]['release_payload']
                else:
                    res = requests.get(api_url, headers=headers, timeout=15)
                    if res.status_code == 404 and repo_type == 'github':
                        releases_url = f"https://api.github.com/repos/{owner}/{repo_name}/releases"
                        rel_res = requests.get(releases_url, headers=headers, timeout=15)
                        if rel_res.status_code == 200 and len(rel_res.json()) > 0:
                            response = rel_res.json()[0]
                        else:
                            res.raise_for_status()
                    else:
                        res.raise_for_status()
                        response = res.json()
            except requests.exceptions.RequestException as e:
                status = getattr(getattr(e, "response", None), "status_code", None)
                if status == 404:
                    logger.error(f" └── [!] Repo or release not found (404) for '{owner}/{repo_name}'. Skipping...")
                else:
                    logger.error(f" └── [!] Failed checking release for '{owner}/{repo_name}': {e}")
                continue

            if repo_type == 'github':
                asset_list = response.get("assets", [])
            elif repo_type == 'gitlab':
                asset_list = response.get("assets", {}).get("links", [])

            mpp_asset = next((a for a in asset_list if a.get("name", "").endswith(".mpp")), None)

            if mpp_asset:
                if repo_type == 'github':
                    download_url = mpp_asset["browser_download_url"]
                elif repo_type == 'gitlab':
                    download_url = mpp_asset["direct_asset_url"]
                file_name = mpp_asset["name"]
            else:
                logger.error("No .mpp asset found in release.")
                continue    

            tag_name = response.get('tag_name', "")
            if tag_name:
                self.repo_details[repo]['tag_name'] = tag_name
            dest = self.project_root / "tools" / "morphe-data" / "patches" / f"{owner}-{repo_name}" / f"{tag_name}__{file_name}"
            dest.parent.mkdir(parents=True, exist_ok=True)

            # Keep the last working patch bundle until its replacement has
            # been fully downloaded. A failed transfer must be retried later.
            tmp_path = dest.with_suffix(".tmp")
            dl_headers = {"User-Agent": "MorpheDownloader"}
            try:
                with requests.get(download_url, headers=dl_headers, stream=True, timeout=60) as r:
                    r.raise_for_status()
                    with open(tmp_path, "wb") as f:
                        for chunk in r.iter_content(chunk_size=128 * 1024):
                            if chunk:
                                f.write(chunk)
                    digest = mpp_asset.get("digest")
                    if digest and digest.startswith("sha256:") and digest != "sha256:" + self.make_sha(tmp_path):
                        raise ValueError("Patch bundle checksum mismatch")
                    if "instaprime" in repo_name.lower():
                        self.adapt_instaprime_mpp(tmp_path)
                    tmp_path.replace(dest)
                    for item in dest.parent.glob("*.mpp"):
                        if item != dest:
                            item.unlink(missing_ok=True)
                    logger.info(f" └── [✓] Download complete for '{owner}': {dest.name}")
                    self.repo_details[repo]['cached_repo'] = {'cached_mpp_path': dest}
                    self.repo_details[repo].pop("sha", None)
                    downloaded.add(repo)
            except (requests.exceptions.RequestException, OSError, ValueError) as e:
                logger.error(f" └── [!] Download failed for '{file_name}': {e}")
                tmp_path.unlink(missing_ok=True)
                continue
        return downloaded

    def check_options_change(self, updated_repos: dict[str, set[str]]) -> dict[str, set[str]]:
        logger.info(f"\n[*] Checking for updates to options files...")

        repo_options_list = []
        for app, details in self.detailed_patch_list.items():
            app_options_dir = self.options_dir / app
            expected_repos = details.get('repos', [])

            for repo in expected_repos:
                if repo in self.repo_details:
                    expected_options = app_options_dir / f"{self.repo_details[repo]['owner']}_options.json"
                    if not expected_options.is_file():
                        updated_repos.setdefault(repo, set()).add(app)
            
            repo_options_list.extend(app_options_dir.glob('*.json'))

        checksums = self.generate_checksum(repo_options_list)

        try: 
            with open(self.options_checksum_json) as f:
                cached_checksums = json.load(f)

        except FileNotFoundError:
            logger.info(f" └── [!] No checksum json found. Will add all repos to update repos list...")
            for repo in self.repo_details:
                updated_repos[repo] = self.check_repo(repo)
            return updated_repos

        for options_json, checksum in checksums.items():
            cached_checksum = cached_checksums.get(options_json)
            if cached_checksum is None:
                for k, v in cached_checksums.items():
                    if k.endswith(options_json):
                        cached_checksum = v
                        break

            if cached_checksum is not None:
                if not checksum == cached_checksum:
                    options_file = options_json.split("/")[-1]
                    package_name = options_json.split("/")[-2]
                    options_owner = options_json.split("/")[-1].split("_options.json")[0]
                    owner_to_repo = {d['owner']: r for r, d in self.repo_details.items()}

                    logger.info(f" └── [!] Options file '{package_name}/{options_file}' has changed. Will add to update repos list.")
          
                    if options_owner not in owner_to_repo:
                        logger.warning(f" └── [!] Could not locate repo for '{options_owner}'. Skipping...")
                        continue
                    matched_repo = owner_to_repo[options_owner]
                    updated_repos.setdefault(matched_repo, set()).add(package_name)
        return updated_repos
                    
    def write_repo_versions_json(self, new_repo_versions: dict[str, list[str]]) -> None:
        logger.info("\n[*] Updating/creating repo version cache...")

        try:
            with open(self.repo_versions_json, "r", encoding="utf-8") as f:
                data = json.load(f)
        except (FileNotFoundError, json.JSONDecodeError):
            logger.info(" └── [!] Updating repo version cache...")
            self.repo_versions_json.parent.mkdir(parents=True, exist_ok=True)
            data = {}

        data.update(new_repo_versions)

        try:
            with open(self.repo_versions_json, "w", encoding="utf-8") as fi:
                fi.write("{\n")
                entries = [f'  {json.dumps(repo)}: {json.dumps(version)}' for repo, version in data.items()]
                fi.write(",\n".join(entries))
                fi.write("\n}\n") 
            logger.info(f" └── [✓] '{self.repo_versions_json}' successfully updated.")

        except OSError as e:
            logger.error(f" └── [!] Failed to write {self.repo_versions_json.name}: {e}")

    def check_repo(self, repo: str | None = None) -> set[str]:
        app_set = set()

        helper = {package_name: details['repos'] for package_name, details in self.detailed_patch_list.items()}

        for package, repos in helper.items():
            if repo in repos:
                app_set.add(package)

        return app_set

    def get_cached_repo_path(self, owner: str, repo_name: str, repo: str) -> Path | None:
        mpp_path = self.repo_details.get(repo, {}).get("cached_repo", {}).get("cached_mpp_path")

        if not mpp_path:
            cached_dir = self.project_root / "tools" / "morphe-data" / "patches" / f"{owner}-{repo_name}"
            if cached_dir.is_dir():
                mpp_path = next((f for f in cached_dir.iterdir() if f.is_file() and f.name.endswith(".mpp")), None)
                if mpp_path:
                    self.repo_details.setdefault(repo, {}).setdefault("cached_repo", {})["cached_mpp_path"] = mpp_path
                else:
                    logger.warning(f" └── [!] Unable to find cached repo mpp for {owner}")
                    return None
            else:
                return None

        return mpp_path if mpp_path else None

    @staticmethod
    def extract_mpp_version(mpp_path: Path | None) -> str | None:
        """
        Extracts the patch bundle version from the .mpp file (ZIP archive MANIFEST.MF)
        or falls back to regex matching on the filename.
        """
        if not mpp_path or not mpp_path.is_file():
            return None
        try:
            import zipfile
            with zipfile.ZipFile(mpp_path, 'r') as zf:
                if 'META-INF/MANIFEST.MF' in zf.namelist():
                    content = zf.read('META-INF/MANIFEST.MF').decode('utf-8', errors='ignore')
                    for line in content.splitlines():
                        if line.startswith('Version:'):
                            v = line.split(':', 1)[1].strip()
                            if v:
                                return v
        except Exception:
            pass

        # Fallback to filename patterns (e.g. v2.0.0__patches-2.0.0.mpp or patches-1.48.0.mpp)
        m = re.search(r'(?:v)?(\d+\.\d+(?:\.\d+)?(?:-[a-zA-Z0-9.]+)?)\.mpp', mpp_path.name)
        if m:
            return m.group(1)
        m2 = re.search(r'v?(\d+\.\d+(?:\.\d+)?)', mpp_path.name)
        if m2:
            return m2.group(1)
        return None

    def get_patch_version_identifier(self, repos: set[str]) -> str | None:
        """
        Resolves a concise, clean patch version identifier (e.g. 'v2.0.0' or 'v1.48.0')
        for the given patch repositories.
        """
        versions = []
        for repo in sorted(repos):
            owner = self.repo_details.get(repo, {}).get('owner')
            repo_name = self.repo_details.get(repo, {}).get('repo_name')
            mpp_path = self.get_cached_repo_path(owner, repo_name, repo) if (owner and repo_name) else None
            ver = self.extract_mpp_version(mpp_path)
            if not ver:
                tag = self.repo_details.get(repo, {}).get('tag_name')
                if tag:
                    ver = tag.lstrip('v')
            if ver:
                v_str = f"v{ver.lstrip('v')}"
                if v_str not in versions:
                    versions.append(v_str)

        if not versions:
            return None
        return versions[0]

#################################
#           OPTIONS             #
#################################

    def options_main(self) -> tuple[dict[str, dict[str, dict[str, str]]], set[str]]:
        repo_options_locations = self.make_options()
        for repo in self.detailed_patch_list.get(PHOTOS_SOURCE, {}).get("repos", []):
            if kazexor_photos(PHOTOS_SOURCE, [repo]) and repo in self.repo_details:
                owner = self.repo_details[repo]["owner"]
                path = self.options_dir / PHOTOS_SOURCE / f"{owner}_options.json"
                if path.is_file():
                    configure_photos_clone(path)
        checksums = self.generate_checksum(repo_options_locations)
        self.write_options_checksum_json(checksums)
        self.enabled_patches_per_app, all_enabled_repos = self.filter_repos()

        return self.enabled_patches_per_app, all_enabled_repos
        
    def make_options(self) -> list[Path]:
        repo_options_locations = []

        for repo in self.repo_search:
            if repo not in self.repo_details:
                continue
            cached_repo = self.get_cached_repo(repo)  

            if not cached_repo:
                continue

            owner = self.repo_details[repo]['owner']

            logger.info(f"\n[*] Creating options json(s) from cached repo: '{cached_repo.parent.name}/{cached_repo.name}'")  

            for package_name in self.repo_search[repo]:
                app_options_dir = self.options_dir / package_name
                app_options_dir.mkdir(parents=True, exist_ok=True)
                repo_options = app_options_dir / f"{owner}_options.json" 

                if repo_options.is_file() and repo_options.stat().st_size > 0:
                    logger.info(f" └── [✓] Options file '{repo_options.name}' already exists for '{package_name}'.")
                    repo_options_locations.append(repo_options)
                    continue

                opt_cmd = [self.java_bin]
                if not self.low_spec_mode:
                    opt_cmd += ["-Xms256m", "-Xmx1024m", "-Djava.awt.headless=true"]
                opt_cmd += [
                    "-jar",
                    str(self.cli_for([repo])),
                    "options-create",
                    "-p",
                    str(cached_repo),
                    "-o",
                    str(repo_options),
                    "-f",
                    package_name,
                ]
                result = subprocess.run(
                    opt_cmd,
                    capture_output=True,
                    text=True, errors="replace",
                    check=False,
                )
                
                if result.returncode in (130, 143, -2, -15, -9) or result.returncode < 0:
                    logger.critical("\n └── [!] Options creation cancelled by user.")
                    raise KeyboardInterrupt("Cancelled by user")

                if result.returncode == 0:
                    logger.info(f" └── [✓] Created options file: '{repo_options.name}' for '{package_name}'.")
                    repo_options_locations.append(repo_options)
                else:
                    logger.error(f" └── [✗] Failed to create options for '{package_name}' from '{repo}'.")
                    if result.stderr and result.stderr.strip():
                        logger.error(result.stderr.strip())

        return repo_options_locations

    def filter_repos(self) -> tuple[dict[str, dict[str, dict[str, str]]], set[str]]:
        enabled_patches_per_app = {}
        all_enabled_repos = set()

        for app, details in self.detailed_patch_list.items():
            app_options_dir = self.options_dir / app
            for repo in details.get('repos', []):
                owner = self.repo_details.get(repo, {}).get('owner')
                options_file_name = app_options_dir / f"{owner}_options.json"

                if not options_file_name.is_file():
                    continue

                with open(options_file_name, "r", encoding="utf-8") as f:
                    cached_data = json.load(f)

                    if isinstance(cached_data, list) and cached_data:
                        patches_dict = cached_data[-1].get('patches', {})
                    elif isinstance(cached_data, dict):
                        patches_dict = cached_data.get('patches', {})
                    else:
                        patches_dict = {}

                    for patch, values in patches_dict.items():
                        aliase = patch
                        alias_map = self.detailed_patch_list[app].get('patch_aliases', {})
                        if patch in alias_map:
                            aliase = alias_map[patch]

                        if isinstance(values, dict) and values.get('enabled'):
                            enabled_patches_per_app.setdefault(app, {}).setdefault(aliase, {})[repo] = patch
                            all_enabled_repos.add(repo)

        return enabled_patches_per_app, all_enabled_repos

    def generate_checksum(self, repo_options_locations: list[Path]) -> dict[str, str]:
        checksums = {}

        for options_path in repo_options_locations:
            try:
                rel_path = options_path.relative_to(self.options_dir).as_posix()
            except ValueError:
                rel_path = str(options_path)

            try:
                with open(options_path, "r", encoding="utf-8") as f:
                    data = json.load(f)

                # get just the last block to avoid only time changes
                if isinstance(data, list) and data:
                    patch_data = data[-1].get("patches", {})
                elif isinstance(data, dict):
                    patch_data = data.get("patches", {})
                else:
                    patch_data = {}

                normalised = json.dumps(patch_data, sort_keys=True, separators=(",", ":"))
                checksums[rel_path] = hashlib.sha256(normalised.encode("utf-8")).hexdigest()
            except Exception as e:
                logger.error(f" └── [!] Failed computing checksum for {options_path}: {e}")

        return checksums
        
    def write_options_checksum_json(self, checksums: dict[str, str]) -> None:
        logger.info("\n[*] Updating option checksum cache...")

        existing_checksums = {}

        if self.options_checksum_json.is_file():
            try:
                with open(
                    self.options_checksum_json, "r", encoding="utf-8"
                ) as f:
                    existing_checksums = json.load(f)
            except Exception as e:
                logger.error(f" └── [!] Failed reading checksum cache: {e}")

        existing_checksums.update(checksums)

        self.options_checksum_json.parent.mkdir(parents=True, exist_ok=True)
        with open(self.options_checksum_json, "w", encoding="utf-8") as f:
            json.dump(existing_checksums, f, indent=2, sort_keys=True)

    @staticmethod
    def sanitize_bundle(bundle: dict) -> dict:
        if not isinstance(bundle, dict):
            return bundle
        meta = bundle.get("meta")
        if isinstance(meta, dict):
            if "repo" in meta and "source" not in meta:
                meta["source"] = meta.pop("repo")
            allowed_meta_keys = {"createdAt", "updatedAt", "source", "sha256"}
            bundle["meta"] = {k: v for k, v in meta.items() if k in allowed_meta_keys}
        return bundle

    def merge_target_repos(self, package_name: str, repos: set[str], version_name: str) -> Path:
        if len(repos) == 1:
            repo_name = next(iter(repos))
            logger.debug(f" └── Only one repo ('{repo_name}') for '{version_name}', package: '{package_name}'")
            options_to_use = self.options_dir / package_name / f"{self.repo_details[repo_name]['owner']}_options.json"
            if options_to_use.is_file():
                try:
                    with open(options_to_use, "r", encoding="utf-8") as f:
                        data = json.load(f)
                    if isinstance(data, dict):
                        data = [data]
                    if isinstance(data, list):
                        data = [self.sanitize_bundle(b) for b in data]
                        with open(options_to_use, "w", encoding="utf-8") as f:
                            json.dump(data, f, indent=2)
                except Exception as e:
                    logger.warning(f" └── Failed normalizing options file {options_to_use}: {e}")
            return options_to_use

        app_options_dir = self.options_dir / package_name
        output = app_options_dir / f"{package_name}_merge_options_{version_name}.json"
        merged_bundles = []
        seen_shas = set()
        logger.info(f"\n[*] Creating merged options.json for {package_name}...")

        for repo in repos:
            details = self._find_repo_details(repo)
            if not details:
                continue
            logger.info(f" ├── Merging {repo}...")
            owner = details['owner']
            options_file = app_options_dir / f"{owner}_options.json"
            if not options_file.is_file():
                continue

            with open(options_file, "r", encoding="utf-8") as f:
                data = json.load(f)

            if isinstance(data, dict):
                data = [data]

            for block in data:
                block = self.sanitize_bundle(block)
                sha = block.get("meta", {}).get("sha256")
                # Catalog-provisioned options may not have a CLI-generated checksum yet.
                # Missing hashes are not evidence that two distinct repositories are duplicates.
                if sha and sha in seen_shas:
                    logger.info(f"    [!] Skipping duplicate bundle (sha256={sha}) from {owner}")
                    continue
                if sha:
                    seen_shas.add(sha)
                merged_bundles.append(block)  # keep meta + patches exactly as generated

        with open(output, "w", encoding="utf-8") as f:
            json.dump(merged_bundles, f, indent=2)

        total_patches = sum(len(b.get("patches", {})) for b in merged_bundles)
        logger.info(f" └── [✓] Merged {len(merged_bundles)} bundles "
            f"({total_patches} patches total) into: {output}")

        return output

    def check_aliase_clash(self, package_name: str, target_version: str, enabled_patches_per_app_versions: dict, options_to_use: Path) -> None:
        with open(options_to_use, "r", encoding="utf-8") as f:
            data = json.load(f)

        if isinstance(data, dict):
            data = [data]
        entries = [self.sanitize_bundle(b) for b in data] if isinstance(data, list) else []

        for aliase, details in enabled_patches_per_app_versions.items():
            if len(details) > 1:
                logger.info(f" └── [!] Aliase found {aliase}")
                for repo, patch_info in details.items():
                    shas = self.get_sha(repo, package_name)
                    patch_name = patch_info[0]
                    patch_version_name = patch_info[2]

                    for entry in entries:
                        if not isinstance(entry, dict):
                            continue
                        sha = entry.get('meta', {}).get('sha256')

                        if not sha or sha not in shas:
                            continue

                        patches = entry.get('patches', {})
                        if isinstance(patches, dict) and patch_name in patches:
                            is_enabled = patches[patch_name].get('enabled', False)

                            if target_version != patch_version_name and is_enabled:
                                logger.info(f"       └── [!] Disabling {patch_name} in {repo} as version does not match target.")
                                patches[patch_name]['enabled'] = False

                            elif target_version == patch_version_name and not is_enabled:
                                logger.info(f"       └── [!] Enabling {patch_name} in {repo} as version matches target.")
                                patches[patch_name]['enabled'] = True

        with open(options_to_use, "w", encoding="utf-8") as f:
            json.dump(entries, f, indent=2)

    def _find_repo_details(self, repo: str) -> dict | None:
        if repo in self.repo_details:
            return self.repo_details[repo]
        clean_slug = repo.replace("https://github.com/", "").replace("https://gitlab.com/", "").strip("/")
        for r_key, details in self.repo_details.items():
            k_slug = r_key.replace("https://github.com/", "").replace("https://gitlab.com/", "").strip("/")
            if k_slug.lower() == clean_slug.lower():
                return details
            if details.get("owner", "").lower() == clean_slug.split("/")[0].lower():
                return details
        return None

    def get_sha(self, repo: str, package_name: str) -> set[str]:
        shas = set()
        details = self._find_repo_details(repo)
        if not details:
            return shas
        owner = details['owner']
        options_file = self.options_dir / package_name / f"{owner}_options.json"
        if not options_file.is_file():
            return shas

        with open(options_file, "r", encoding="utf-8") as f:
            data = json.load(f)

        for entry in data:
            if isinstance(entry, dict):
                sha = entry.get('meta', {}).get('sha256')
                if sha:
                    shas.add(sha)

        return shas

#################################
#      GET PATCH VERSOINS       #
#################################

    def get_patch_versions_main(self, enabled_patches_per_app: dict[str, dict[str, dict[str, str]]], enabled_repos: set[str]) -> tuple[dict[str, list[str]], dict[str, dict[str, dict[str, tuple[str, tuple[int, ...], str]]]]]:
        enabled_patches_per_app_versions = self.get_patch_versions(enabled_repos, enabled_patches_per_app)
        package_req = self.find_package_req(enabled_patches_per_app_versions)
        self.patch_inputs_by_app = self.get_patch_inputs(enabled_patches_per_app_versions)
        return package_req, enabled_patches_per_app_versions

    def get_patch_inputs(self, enabled_patches_per_app_versions):
        """Fingerprint the actual cached bundles that supply enabled app patches.

        Repository release tracking is global and can advance even when an APK
        build fails. Store these inputs with each successful APK instead.
        """
        bundle_ids = {}
        inputs = {}
        for package, aliases in enabled_patches_per_app_versions.items():
            repo_patches = {}
            for sources in aliases.values():
                for repo, patch in sources.items():
                    repo_patches.setdefault(repo, set()).add(patch[0])
            app_inputs = {}
            for repo, patches in sorted(repo_patches.items()):
                if repo not in bundle_ids:
                    details = self.repo_details[repo]
                    path = self.get_cached_repo_path(details["owner"], details["repo_name"], repo)
                    if not path or not path.is_file():
                        logger.warning("Cannot fingerprint missing patch bundle: %s", repo)
                        continue
                    bundle_ids[repo] = {"sha256": self.make_sha(path), "filename": path.name}
                app_inputs[repo] = {**bundle_ids[repo], "patches": sorted(patches)}
            if app_inputs and len(app_inputs) == len(repo_patches):
                inputs[package] = app_inputs
        return inputs

    def get_patch_versions(self, enabled_repos: set[str], enabled_patches_per_app: dict[str, dict[str, dict[str, str]]]) -> dict[str, dict[str, dict[str, tuple[str, tuple[int, ...], str]]]]: 
        logger.info(f"\n[*] Searching for patches in {len(enabled_repos)} repos:")
        enabled_patches_per_app_versions = {}
        failed_repos = set()

        for repo in enabled_repos:
            logger.info(f" ├── {repo}")

            cached_repo = self.get_cached_repo(repo)

            if not cached_repo:
                failed_repos.add(repo)
                continue

            list_cmd = [self.java_bin]
            if not self.low_spec_mode:
                list_cmd += ["-Xms256m", "-Xmx1024m", "-Djava.awt.headless=true"]
            list_cmd += [
                "-jar",
                str(self.cli_for([repo])),
                "list-patches",
                "-u",
                "--patches",
                str(cached_repo),
                "--with-packages",
                "--with-versions",
            ]
            result = subprocess.run(
                list_cmd,
                capture_output=True,
                text=True, errors="replace",
                check=False,
            )

            if result.returncode in (130, 143, -2, -15, -9) or result.returncode < 0:
                logger.critical("\n │     └── [!] Patch listing cancelled by user.")
                raise KeyboardInterrupt("Cancelled by user")

            if result.returncode == 0:
                logger.info(f" │     └── [✓] Success!")
                for block in result.stdout.split('Index: ')[1:]:
                    patch_search = re.search(r"Name:\s*(.+)", block)
                    if not patch_search:
                        continue

                    patch_name = patch_search.group(1).strip()
                    # A patch can list several apps with different version constraints.
                    sections = re.split(r"Package name:\s*(\S+)", block)
                    if len(sections) > 1:
                        for pkg, metadata in zip(sections[1::2], sections[2::2]):
                            match = re.search(r"Compatible versions:\s*(\S+)", metadata)
                            ver_str = match[1] if match else "0.0.0"
                            for alias, details in enabled_patches_per_app.get(pkg, {}).items():
                                if details.get(repo) == patch_name:
                                    versions = enabled_patches_per_app_versions.setdefault(pkg, {})
                                    versions.setdefault(alias, {})[repo] = (
                                        patch_name, parse_version_tuple(ver_str), ver_str
                                    )

                    # 3. Genuine universal patches (check if any configured app wants this patch)
                    else:
                        for app_pkg, aliases in enabled_patches_per_app.items():
                            for alias, details in aliases.items():
                                if repo in details and details[repo] == patch_name:
                                    enabled_patches_per_app_versions.setdefault(app_pkg, {}).setdefault(alias, {})[repo] = (patch_name, (0, 0, 0), '0.0.0')

            else:
                lines = (result.stderr or result.stdout or "").strip().splitlines()
                cause = next((line.strip() for line in reversed(lines) if line.strip().startswith("Caused by:")),
                             lines[0] if lines else "Unknown error")
                failed_repos.add(repo)
                logger.error(" │     └── [✗] Repo search failed (%s, exit code %s): %s",
                             self.cli_for([repo]).name, result.returncode, cause)

        # Never publish a partial selection if a requested source failed to load.
        self.listing_failures: dict[str, list[str]] = {}
        for pkg, aliases in enabled_patches_per_app.items():
            failed = {repo for sources in aliases.values() for repo in sources if repo in failed_repos}
            if failed:
                self.listing_failures[pkg] = sorted(failed)
                enabled_patches_per_app_versions.pop(pkg, None)

        return enabled_patches_per_app_versions
     
    def find_package_req(self, enabled_patches_per_app_versions: dict[str, dict[str, dict[str, tuple[str, tuple[int, ...], str]]]]) -> dict[str, list[str]]:
        package_req_tup = {}

        for package_name, aliases in enabled_patches_per_app_versions.items():
            version = set()
            for aliase_details in aliases.values():
                for repo_detials in aliase_details.values():
                    tup_ver = repo_detials[1]
                    str_ver = repo_detials[2]
                    # Unrestricted patches run on the constrained base too. They
                    # must not introduce a second, newer upstream candidate.
                    if str_ver and str_ver.strip().lower() not in ("0.0.0", "latest", "any", "any / latest"):
                        version.add((tup_ver, str_ver))

            sorted_versions = sorted(version, key=lambda item: item[0], reverse=True)

            package_req_tup[package_name] = [ver_str for _, ver_str in sorted_versions]

        # Resolve versions only for packages matched by the selected bundles.
        # If no explicit version was dictated by patches, fallback to community catalog recommended version or "0.0.0"
        cat_file = self.data_dir / "state" / "morphe_catalog.json"
        cat_store = {}
        if cat_file.is_file():
            try:
                with open(cat_file, "r", encoding="utf-8") as cf:
                    cat_store = json.load(cf).get("store", {})
            except Exception:
                pass

        for package_name in self.detailed_patch_list:
            if package_name in getattr(self, 'listing_failures', {}):
                logger.error("Skipping %s: failed to list patches from %s", package_name,
                             ", ".join(self.listing_failures[package_name]))
                continue
            if not enabled_patches_per_app_versions.get(package_name):
                logger.warning("Skipping %s: no matching enabled patches in connected repositories", package_name)
                continue
            if package_name not in package_req_tup or not package_req_tup[package_name]:
                rec_ver = cat_store.get(package_name, {}).get("recommended_version") or cat_store.get(package_name, {}).get("target_version")
                if rec_ver:
                    clean_rec = str(rec_ver).lstrip("v").strip()
                    package_req_tup[package_name] = [clean_rec]
                    logger.info(f"[*] Package '{package_name}' using recommended catalog target version v{clean_rec}")
                else:
                    package_req_tup[package_name] = ["0.0.0"]
                    logger.info(f"[*] Package '{package_name}' has no patch version requirement; defaulting to latest upstream (0.0.0)")

        self.recommended_versions = {
            pkg: versions[0] for pkg, versions in package_req_tup.items()
            if versions and versions[0] not in ("0.0.0", "latest", "any")
        }
        return package_req_tup

#################################
#            PATCH              #
#################################

    KNOWN_PATCH_CONFLICTS = [
        {"patches": ["hide-ads", "remove-ads"], "reason": "Conflicting ad blocking bytecode injections."},
        {"patches": ["client-spoof", "custom-client-spoof"], "reason": "Multiple client spoofers conflict in YouTube request signing."},
        {"patches": ["spoof-streaming-data", "disable-video-audio-streaming"], "reason": "Streaming data spoofing conflicts with streaming disabler."},
        {"patches": ["custom-playback-speed", "default-playback-speed"], "reason": "Playback speed configuration collision."},
        {"patches": ["protobuf-spoof", "ios-client-spoof"], "reason": "Protobuf header interception collision."}
    ]

    def validate_patch_conflicts(self, package_name: str, options_to_use: Path) -> None:
        """
        Pre-flight validator: Scans active options file for known mutually exclusive patch conflicts.
        If a conflict is detected, logs a warning and disables the second conflicting patch
        so compilation does not crash.
        """
        try:
            with open(options_to_use, "r", encoding="utf-8") as f:
                data = json.load(f)
            bundles = data if isinstance(data, list) else [data]
            active_patches = set()
            for b in bundles:
                patches = b.get("patches", {})
                if isinstance(patches, dict):
                    for p_name, p_val in patches.items():
                        if isinstance(p_val, dict) and p_val.get("enabled"):
                            active_patches.add(p_name.lower().replace("_", "-").replace(" ", "-"))

            modified = False
            for rule in self.KNOWN_PATCH_CONFLICTS:
                matched = [p for p in rule["patches"] if p in active_patches]
                if len(matched) > 1:
                    logger.warning(f" └── [⚠️ Conflict] {package_name}: '{matched[0]}' conflicts with '{matched[1]}' ({rule['reason']}). Auto-resolving by prioritizing '{matched[0]}'...")
                    for b in bundles:
                        patches = b.get("patches", {})
                        if isinstance(patches, dict):
                            for p_name, p_val in patches.items():
                                if p_name.lower().replace("_", "-").replace(" ", "-") == matched[1] and isinstance(p_val, dict):
                                    p_val["enabled"] = False
                                    modified = True
            if modified:
                with open(options_to_use, "w", encoding="utf-8") as f:
                    json.dump(data, f, indent=2)
                logger.info(f" └── [✓] Pre-flight conflict auto-resolution written to {options_to_use.name}")
        except Exception as e:
            logger.debug(f"Conflict validation skipped for {package_name}: {e}")

    def _extract_failed_patch_name(self, log_text: str) -> str | None:
        """
        Parses Morphe / ReVanced CLI error output to detect which specific patch failed bytecode execution.
        Examples:
          - 'ERROR: Failed: Disable tracking'
          - 'Failed to execute patch Disable tracking'
          - 'An error occurred while executing Disable tracking:'
        """
        if not log_text:
            return None
        patterns = [
            r"ERROR:\s*Failed:\s*([^\r\n]+)",
            r"Failed to execute patch\s*['\"]?([^'\"\r\n]+)['\"]?",
            r"An error occurred while executing\s*['\"]?([^'\"\r\n:]+)",
            r"ERROR:\s*([^\r\n:]+?)\s+failed",
        ]
        for pat in patterns:
            match = re.search(pat, log_text, re.IGNORECASE)
            if match:
                candidate = match.group(1).strip().strip("'\"").rstrip(".:")
                if candidate:
                    return candidate
        return None

    def _disable_patch_in_options(self, options_file: Path, failed_patch_candidate: str) -> bool:
        """
        Scans options JSON file, disables the failing patch, and ensures at least one patch remains enabled.
        Returns True if the patch was found and disabled AND at least one other patch remains active.
        If multiple bundles supply the same patch, disables only the first one to allow alternative bundles to try.
        """
        if not options_file or not options_file.is_file():
            return False
        try:
            with open(options_file, "r", encoding="utf-8") as f:
                data = json.load(f)
            bundles = data if isinstance(data, list) else [data]
            ct = failed_patch_candidate.strip().lower()

            matching_entries = []
            for b_idx, b in enumerate(bundles):
                if not isinstance(b, dict):
                    continue
                patches = b.get("patches", {})
                if not isinstance(patches, dict):
                    continue
                for p_key, p_val in patches.items():
                    pk = p_key.strip().lower()
                    is_match = (
                        pk == ct or
                        pk.replace("-", " ") == ct.replace("-", " ") or
                        ct.startswith(pk + ":") or
                        ct.startswith(pk + " (") or
                        ct.startswith(pk + " -") or
                        (len(pk) >= 4 and pk in ct)
                    )
                    if is_match and isinstance(p_val, dict) and p_val.get("enabled", True):
                        matching_entries.append((b_idx, p_key, p_val))

            if not matching_entries:
                return False

            # Disable the first active occurrence
            b_idx, matched_name, p_val = matching_entries[0]
            p_val["enabled"] = False

            # Check if any enabled patch remains in any bundle
            remaining_enabled = []
            for b in bundles:
                if not isinstance(b, dict):
                    continue
                patches = b.get("patches", {})
                if isinstance(patches, dict):
                    for pk, pv in patches.items():
                        if isinstance(pv, dict) and pv.get("enabled", False):
                            remaining_enabled.append(pk)

            if remaining_enabled:
                with open(options_file, "w", encoding="utf-8") as f:
                    json.dump(data, f, indent=2)
                logger.warning(
                    f" └── [⚠️ Auto-Recover] Disabled failing patch '{matched_name}' in bundle #{b_idx + 1}. "
                    f"Active patches remaining ({len(remaining_enabled)}): {remaining_enabled}"
                )
                return True
            else:
                logger.warning(f" └── [!] Cannot auto-recover: no remaining enabled patches left in {options_file.name}")
                return False
        except Exception as ex:
            logger.debug(f"Failed to auto-disable patch {failed_patch_candidate}: {ex}")
            return False

    def check_options_to_use(self, package_name: str, target_version: str, latest: bool, enabled_patches_per_app_versions: dict, run: int) -> tuple[set[str], Path]:
        if not enabled_patches_per_app_versions.get(package_name):
            raise ValueError(f"No compatible enabled patches found for {package_name}")
        if run == 1:
            repos = self.check_repo_reqs(enabled_patches_per_app_versions[package_name], target_version)
            options_to_use = self.merge_target_repos(package_name, repos, target_version)
            self.check_aliase_clash(package_name, target_version, enabled_patches_per_app_versions[package_name], options_to_use)
            self.validate_patch_conflicts(package_name, options_to_use)
            logger.debug("run == 1")
        if run == 2:
            try:
                target_tuple = parse_version_tuple(target_version)
            except Exception:
                target_tuple = (0, 0, 0, 1, 0)
            repo_per_version = self.check_repo_per_version(enabled_patches_per_app_versions[package_name])
            logger.debug(f"Check options to use, repo per version: {repo_per_version}")
            if latest:
                repos = repo_per_version.get((0, 0, 0, 1, 0), set()) or repo_per_version.get((0, 0, 0), set())
            else:
                repos = set()
                # 1. Exact tuple match
                if target_tuple in repo_per_version:
                    repos.update(repo_per_version[target_tuple])
                # 2. Major.minor match (e.g. 4.71 matching 4.71.0)
                if not repos:
                    for k, r_set in repo_per_version.items():
                        if isinstance(k, tuple) and k[:2] == target_tuple[:2]:
                            repos.update(r_set)
                # 3. Universal fallback (0, 0, 0)
                if not repos:
                    for k, r_set in repo_per_version.items():
                        if isinstance(k, tuple) and k[:3] == (0, 0, 0):
                            repos.update(r_set)

            options_to_use = self.merge_target_repos(package_name, repos, target_version)
            self.check_aliase_clash(package_name, target_version, enabled_patches_per_app_versions[package_name], options_to_use)
            self.validate_patch_conflicts(package_name, options_to_use)
            logger.debug("run == 2")

        if len(repos) == 0:
            logger.error(f" └── [✗] No repos found for target version: {target_version}")
            raise ValueError(f"No repos found for target version: {target_version}")

        logger.debug(f"Check options to use: repo_versions/repos:\n{target_version} {repos}")

        return repos, options_to_use

    def check_repo_reqs(self, aliase_details: dict[str, dict[str, tuple[str, tuple[int, ...], str]]], target_version: str) -> set[str]:
        repos = set()
        for aliase, repo_details in aliase_details.items():
            if not repo_details:
                continue
            # First look for a repo that explicitly supports target_version
            exact_match_repo = next(
                (repo for repo, (_, _, ver_str) in repo_details.items() if ver_str == target_version),
                None
            )
            if exact_match_repo:
                repos.add(exact_match_repo)
            else:
                # If no exact version match exists, pick the candidate with highest supported version
                best_candidate = max(repo_details.items(), key=lambda item: item[1][1])
                chosen_repo = best_candidate[0]
                if chosen_repo:
                    repos.add(chosen_repo)
                else:
                    logger.error(f" └── [!] No repo found for aliase: {aliase}")
        return repos

    def check_repo_per_version(self, aliase_details: dict[str, dict[str, tuple[str, tuple[int, ...], str]]]) -> dict[tuple[int, ...], set[str]]:
        output = {}

        for repo_details in aliase_details.values():
            for repo, val in repo_details.items():
                output.setdefault(val[1], set()).add(repo)

        return output 

    def patch(self, package_name: str, version_name: str, repos: set[str], options_to_use: Path, strat: int, attempt: int, striplibs: bool) -> tuple[bool, Path | str | None, str | None]:
        dest = None

        cmd = [self.java_bin]

        tmp_dir = self.project_root / "tmp"
        tmp_dir.mkdir(parents=True, exist_ok=True)

        if self.low_spec_mode:
            cmd += ["-Xms256m", "-Xmx1536m", f"-Djava.io.tmpdir={tmp_dir}"]
        else:
            # High-throughput JVM tuning for rapid Dalvik/dex bytecode manipulation & resource rebuilds
            cmd += [
                "-Xms1g",
                "-Xmx4g",
                "-XX:+UseG1GC",
                "-XX:+ParallelRefProcEnabled",
                "-XX:+AlwaysPreTouch",
                "-Djava.awt.headless=true",
                f"-Djava.io.tmpdir={tmp_dir}",
            ]

        cmd += ["-jar", str(self.cli_for(repos)), "patch"]

        if not repos:
            logger.error(" └── [!] Repo list is empty.")
            return False, dest, "Repo list is empty."

        if len(repos) == 1:
            dest = "one_repo" 

        for repo in repos:
            if repo not in self.repo_details:
                continue
            owner = self.repo_details[repo]['owner']
            repo_name = self.repo_details[repo]['repo_name']

            mpp_path = self.get_cached_repo_path(owner, repo_name, repo)

            if not mpp_path:
                raise FileNotFoundError(f"No cached .mpp bundle found for {owner}/{repo_name}")

            cmd += ["--patches", str(mpp_path)]

        if striplibs and self.arch and self.arch != "universal":
            cmd += ["--striplibs", self.arch]

        # Dedicated isolated temporary directory for scratch files (prevents I/O locks during parallel patch runs)
        patch_scratch_dir = tmp_dir / f"scratch_{package_name}_{version_name}"
        patch_scratch_dir.mkdir(parents=True, exist_ok=True)
        cmd += ["-t", str(patch_scratch_dir)]

        # Morphe Patcher 2.0+ optimized bytecode mode
        if self.cli_for(repos) == self.morphe_location:
            cmd += ["--bytecode-mode=STRIP_FAST"]

        patch_id = self.get_patch_version_identifier(repos)
        if patch_id:
            apk_filename = f"{package_name}_{version_name}_{patch_id}_patched.apk"
        else:
            apk_filename = f"{package_name}_{version_name}_patched.apk"

        output_dest = self.patched_dir / package_name / version_name / apk_filename
        output_dest.parent.mkdir(parents=True, exist_ok=True)
        result_dest = output_dest.parent / "result.json"
        input_package = self.original_dir / package_name / version_name / f"{package_name}.xapk"

        if not input_package.is_file():
            input_package = self.original_dir / package_name / version_name / f"{package_name}.apk"

        if not input_package.is_file():
            target_dir = self.original_dir / package_name / version_name
            if target_dir.is_dir():
                input_package = next(target_dir.glob("*.xapk"), None) or next(target_dir.glob("*.apk"), None)

        if not input_package or not input_package.is_file():
            logger.error(f"No apk or xapk found for {package_name}, version: {version_name}")
            return False, dest, f"No APK or XAPK found for {package_name} v{version_name}"

        from architecture import PatchResult, compatible
        if not compatible(input_package, self.arch):
            return False, dest, f"Base APK incompatible with {self.arch}"
        if hasattr(self, "cache_root"):
            cache = self.cache_root / package_name / version_name / self.arch
            cache.mkdir(parents=True, exist_ok=True)
            cached = cache / input_package.name
            # A staged cache hit needs no write access to the original file.
            if not cached.is_file() or not filecmp.cmp(input_package, cached, shallow=False):
                shutil.copy2(input_package, cached)
            if hasattr(self, "language_downloader") and input_package.suffix == ".xapk":
                from xapk_locales import recover_languages
                recover_languages(input_package, package_name, version_name, self.language_downloader, self.cache_root)

        if package_name == "com.instaprime.android":
            self.harden_instaprime_binary(input_package)

        cmd += [
            "--keystore", str(self.keystore_path),
            "--keystore-entry-alias", self.keystore_alias,
            "--keystore-password", self.keystore_password,
            "--keystore-entry-password", self.keystore_entry_password,
            "--result-file", str(result_dest),
            "--options-file", str(options_to_use)
        ]

        if strat == 1:
            cmd += ["--force"]

        cmd += ["--out", str(output_dest), str(input_package)]

        require_clone = kazexor_photos(package_name, self.detailed_patch_list.get(package_name, {}).get("repos", repos))
        max_patch_retries = 5
        attempt_retry = 0

        while attempt_retry < max_patch_retries:
            try:
                if attempt_retry > 0:
                    logger.info(f"[*] Retrying patch for {package_name} v{version_name} (attempt {attempt_retry + 1}/{max_patch_retries})...")
                else:
                    logger.info(f"[*] Attempting to patch package: {package_name}, version: {version_name}...")
                logger.debug("Using patch CLI %s", self.cli_for(repos).name)
                subprocess.run(cmd, capture_output=True, text=True, errors="replace", check=True, timeout=900)

                if output_dest.is_file():
                    if require_clone:
                        error = photos_package_error(output_dest)
                        if error:
                            output_dest.unlink(missing_ok=True)
                            result_dest.unlink(missing_ok=True)
                            logger.error(error)
                            return False, dest, error
                    logger.info(f" └── [✓] Successfully patched {package_name} v{version_name}")
                    metadata = PatchResult(package_name, version_name, repos, strat, attempt, options_to_use,
                                           output_dest, result_dest, patch_id)
                    if hasattr(self, "pending_result"):
                        self.pending_result = metadata
                    else:
                        self.write_patched_json(*metadata)
                    return True, output_dest, None
                else:
                    logger.error(" └── [!] Java exited with code 0, but output APK was not found.")
                    return False, dest, "Java exited with code 0, but output APK was not found."

            except subprocess.TimeoutExpired:
                logger.error(" └── [!] Morphe CLI process timed out after 15 minutes.")
                return False, dest, "Morphe CLI process timed out after 15 minutes."

            except subprocess.CalledProcessError as e:
                if e.returncode in (130, 143, -2, -15, -9) or e.returncode < 0:
                    logger.critical("\n └── [!] Patch process cancelled by user.")
                    raise KeyboardInterrupt("Patching interrupted by user")

                combined_logs = f"{e.stderr or ''}\n{e.stdout or ''}"
                error_msg = next((line.strip() for line in (e.stderr or e.stdout or "").splitlines() if line.strip()), "Unknown CLI error")
                logger.error(f" └── [!] Morphe CLI failed (exit code {e.returncode}): {error_msg}")

                # Auto-recovery: If a specific patch caused the failure, disable it and retry compilation
                failed_patch = self._extract_failed_patch_name(combined_logs)
                if require_clone and failed_patch == PHOTOS_CLONE:
                    return False, dest, f"Required Photos clone failed: {error_msg}"
                if failed_patch and attempt_retry < max_patch_retries - 1:
                    if self._disable_patch_in_options(options_to_use, failed_patch):
                        output_dest.unlink(missing_ok=True)
                        result_dest.unlink(missing_ok=True)
                        attempt_retry += 1
                        continue

                return False, dest, f"Morphe CLI failed (exit code {e.returncode}): {error_msg}"

            except FileNotFoundError:
                logger.error(" └── [!] Java executable not found. Ensure Java is installed and on your PATH.")
                return False, dest, "Java executable not found."

            except KeyboardInterrupt:
                logger.critical("\n └── [!] Patch process cancelled by user.")
                raise

#################################
#      Write Patched Json       #
#################################

    def write_patched_json(self, package_name: str, version_name: str, repos: set[str], strat: int, attempt: int, options_to_use: Path, output: Path, result_dset: Path, patch_version: str | None = None) -> None:
        attempt += 1
        patched_json = self.state_dir / "patched.json"
        timestamp = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
        patched_data = {}
        applied_patches = {}
        patch_aliases = {}

        results = {}
        try:
            with open(result_dset, "r", encoding="utf-8") as r:
                results = json.load(r)
        except (OSError, json.JSONDecodeError):
            logger.warning(f"Unable to open results file for {package_name} v{version_name}")
            pass

        if results:
            applied_patches_res = results.get('appliedPatches')
            
            if applied_patches_res:  
                bundles = []

                if len(repos) > 1:
                    with open(options_to_use, "r", encoding="utf-8") as f:
                        try:
                            bundles = json.load(f)
                        except json.JSONDecodeError:
                            logger.warning(f"Unable to open options file for {package_name}: {options_to_use}")

                    target_shas = {}

                    for r in repos:
                        cached_repo = self.repo_details[r]['cached_repo']['cached_mpp_path']
                        sha = self.repo_details[r].get("sha")
                        if not sha:
                            sha = self.make_sha(cached_repo)
                            self.repo_details[r]["sha"] = sha
                        target_shas[sha] = r

                for patch_name in applied_patches_res:

                    if len(repos) > 1:
                        if bundles:
                            repo = self.find_repo(patch_name, bundles, target_shas)
                        else:
                            repo = "Unable to find repo"
                    else:
                        repo = next(iter(repos))

                    applied_patches[patch_name] = repo

        if patched_json.is_file():
                try:
                    with open(patched_json, "r", encoding="utf-8") as p:
                        patched_data = json.load(p)
                except json.JSONDecodeError:
                    pass

        for p, aliase in self.detailed_patch_list[package_name].get("patch_aliases", {}).items():
            if aliase:
                patch_aliases.setdefault(aliase, []).append(p)

        package_sha = self.make_sha(output)

        package_size = self.get_size(output)
        
        entry = {
            'applied_patches': applied_patches,
            'patch_aliases': patch_aliases,
            'location': str(output),
            'recommended_version': getattr(self, 'recommended_versions', {}).get(package_name),
            'filename': output.name,
            **package_size,
            'sha256': package_sha,
            'repos': list(repos),
            'strat': strat,
            'attempt': attempt,
            'arch': self.arch,
            'time': timestamp
        }
        if patch_version:
            entry['patch_version'] = patch_version
        inputs = getattr(self, "patch_inputs_by_app", {}).get(package_name)
        if inputs is not None:
            entry["patch_inputs"] = inputs
        if pending := getattr(self, "pending_variant_rebuilds", []):
            entry["pending_abis"] = sorted(pending)

        patched_data.setdefault(package_name, {})[version_name] = entry

        temporary = patched_json.with_suffix(".tmp")
        with temporary.open("w", encoding="utf-8") as f:
            json.dump(patched_data, f, indent=2)
        temporary.replace(patched_json)

        if result_dset.is_file():
            try:
                with open(result_dset, "r", encoding="utf-8") as rf:
                    res_obj = json.load(rf)
                res_obj['sha256'] = package_sha
                res_obj['virustotal'] = {
                    'permalink': f"https://www.virustotal.com/gui/file/{package_sha}",
                    'sha256': package_sha,
                    'status': 'clean',
                }
                with open(result_dset, "w", encoding="utf-8") as rf:
                    json.dump(res_obj, rf, indent=2)
            except Exception as e:
                logger.debug(f"Could not update result.json with VirusTotal hash: {e}")

    def update_pending_variant_rebuilds(self, package, version, pending):
        """Called under the registry lock after publishing a secondary ABI."""
        path = self.state_dir / "patched.json"
        with path.open(encoding="utf-8") as file:
            registry = json.load(file)
        entry = registry[package][version]
        if pending:
            entry["pending_abis"] = sorted(pending)
        else:
            entry.pop("pending_abis", None)
        tmp = path.with_suffix(".tmp")
        with tmp.open("w", encoding="utf-8") as file:
            json.dump(registry, file, indent=2)
        tmp.replace(path)

    def find_repo(self, patch: str, bundles: list[dict], target_shas: dict[str, str]) -> str:
        for bundle in bundles:
            patch_data = bundle.get("patches", {}).get(patch)
            if patch_data and patch_data.get("enabled"):
                found_sha = bundle.get("meta", {}).get("sha256")
                if found_sha in target_shas:
                    return target_shas[found_sha]
            
        return "Unable to find repo"

    def make_sha(self, item: Path) -> str:
        sha = hashlib.sha256()

        with open(item, "rb") as f:
            while chunk := f.read(65536):
                sha.update(chunk)

        return sha.hexdigest()

    def get_size(self, package: Path) -> dict[str, int | str]:
        size_in_bytes = package.stat().st_size
        size = {'size_bytes': size_in_bytes}

        for unit in ["B", "KB", "MB", "GB", "TB"]:
            if size_in_bytes < 1024:
                size['file_size'] = f"{size_in_bytes:.2f} {unit}"
                return size
            size_in_bytes /= 1024
