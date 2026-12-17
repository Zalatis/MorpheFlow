import subprocess
import tempfile
import time
from urllib.parse import urlparse
import apkpure_fetcher
import json
import shutil
import requests
import re
import os
from pathlib import Path
from zipfile import ZipFile, BadZipFile, ZIP_DEFLATED, is_zipfile
from pyaxmlparser import APK
import logging

logger = logging.getLogger(__name__)

# ISO 639-1 plus common Android locales for incomplete or newer Play metadata.
FALLBACK = """fr fr-FR en en-US de es it pt pt-BR zh-CN zh-TW zh-HK
aa ab ae af ak am an ar as av ay az ba be bg bh bi bm bn bo br bs ca ce ch co cr cs cu cv cy
da dv dz ee el eo et eu fa ff fi fj fo fy ga gd gl gn gu gv ha he hi ho hr ht hu hy hz
ia id ie ig ii ik in io is iu iw ja ji jv ka kg ki kj kk kl km kn ko kr ks ku kv kw ky
la lb lg li ln lo lt lu lv mg mh mi mk ml mn mr ms mt my na nb nd ne ng nl nn no nr nv ny
oc oj om or os pa pi pl ps qu rm rn ro ru rw sa sc sd se sg si sk sl sm sn so sq sr ss st su sv sw
ta te tg th ti tk tl tn to tr ts tt tw ty ug uk ur uz ve vi vo wa wo xh yi yo za zh zu
fil es-419 pt-PT sr-Latn zh-Hans zh-Hant yue kok mai mni sat ckb bho doi mai haw""".split()


def languages(args):
    opts = []
    for option in ("--arch", "--dispenser"):
        if option in args:
            i = args.index(option)
            opts.extend(args[i:i+2])
    try:
        result = subprocess.run(["goopdl", "list-splits", args[1], *opts],
                                capture_output=True, text=True, timeout=35,
                                env=dict(os.environ, NO_COLOR="1", COLUMNS="250"))
        apkpure_fetcher.play_rate_limited(result)
        output = result.stdout if result.returncode == 0 else ""
    except (OSError, subprocess.TimeoutExpired):
        output = ""
    found = re.findall(r"config\.([a-z]{2,3}(?:[-_](?:r?[A-Z]{2}|[A-Z][a-z]{3}|[0-9]{3}))?)(?![\w-])", output)
    tags = [s.replace("_", "-").replace("-r", "-") for s in found]
    return ",".join(dict.fromkeys(["fr", "en", *tags, *FALLBACK]))


def candidates(pkg, version, arch, sources_file, config):
    """Resolve on demand. A working Play delivery never contacts a mirror."""
    f = apkpure_fetcher
    selected = config.get("type") or ("github" if config.get("repo") else "auto")
    order = [selected, "google_play", "apkpure", "apkcombo", "uptodown", "aptoide", "apkmirror"]
    used_codes = set()
    used_links = set()

    def deliveries(source, code, link):
        if link in used_links:
            link = None
        if link:
            used_links.add(link)
        if link and source == selected:
            yield source, link, []
        code = str(code or "")
        if code.isdigit() and int(code) > 0 and code not in used_codes and not f.provider_paused("google_play"):
            used_codes.add(code)
            yield "gplay", None, [code]
        if link and source != selected:
            yield source, link, []

    for source in dict.fromkeys(order):
        if source == "auto" or f.provider_paused(source):
            continue
        try:
            code = link = None
            if source == "google_play":
                yield "gplay", None, []
                continue
            if source == "github":
                link, _ = f.make_github_dl_link(pkg, version, config.get("repo"),
                                                config.get("asset_pattern") or r"\.apk$", arch,
                                                sources_file, pkg_conf=config)
                source = "GitHub"
            elif source == "direct":
                link = config.get("url")
            elif source == "apkpure":
                result = f.query_apkpure_api(pkg, arch, version)
                matches = result.get("variants") or [result.get("matched_version") or {}]
                for match in matches:
                    yield from deliveries(source, match.get("version_code"), match.get("download_link"))
                continue
            elif source == "apkcombo":
                slug = f.get_apkcombo_slug(pkg)
                page = f.get_apkcombo_version_page_url(slug, pkg, version)
                match = f.get_apkcombo_variant_info(page, pkg, version, arch, slug)
                code, link = match.get("version_code"), match.get("download_url")
            elif source == "uptodown":
                link, error = f.query_uptodown(pkg, version, arch)
                if error:
                    logger.info("Uptodown: %s", error)
            elif source == "aptoide":
                code, link, _ = f.query_aptoide(pkg, version, arch)
            elif source == "apkmirror":
                # This provider only supplies version codes for Play delivery.
                if f.provider_paused("google_play"):
                    continue
                code = f.get_apkmirror_version_code(pkg, version, arch, config.get("apkmirror_url"))
            yield from deliveries(source, code, link)
        except Exception as exc:
            if source == "apkcombo" and f.apkcombo_blocked(exc):
                continue
            logger.warning("%s lookup failed (%s)", source, type(exc).__name__)


class Downloader:
    def __init__(self, org_path: Path, architecture: str, project_root: Path) -> None:
        self.project_root = project_root
        self.org_path = org_path
        self.architecture = architecture
        sources_candidate = project_root / "tools" / "morpheflow-data" / "app_sources.yaml"
        if not sources_candidate.is_file():
            sources_candidate = project_root / "tools" / "automorph-data" / "app_sources.yaml"
        if not sources_candidate.is_file():
            sources_candidate = project_root / "tools" / "app_sources.yaml"
        self.sources_file = sources_candidate

#################################
#        DOWNLOAD LOGIC         #
#################################

    def download_package_main(self, package_name: str, target_version: str) -> tuple[dict | None, str | None]: 
        logger.info(f"\n[*] {package_name} | v{target_version} ({self.architecture})")
        
        outer_dir = self.make_dir(package_name, target_version)
        split_dir = outer_dir / f"{package_name}"

        if self.check_exists(outer_dir, self.architecture, target_version, package_name, split_dir):
            patch_details = {"package_name": package_name, "version_name": target_version, "arch": self.architecture, 'patch_attempt': 0}
            logger.info(f" └── [✓] {package_name} v{target_version} already exists with correct arch.")
            return patch_details, f"{package_name} already exists"

        # Check for staged custom base APK in apps/original/<package_name>/
        pkg_root = self.org_path / package_name
        if pkg_root.is_dir():
            staged_apks = [f for f in pkg_root.glob("*.apk") if f.is_file() and f.parent == pkg_root]
            for staged in staged_apks:
                try:
                    detected_ver = APK(staged).version_name
                    dest_apk = outer_dir / f"{package_name}.apk"
                    if not dest_apk.exists():
                        shutil.copy2(staged, dest_apk)
                    logger.info(f" └── [✓] Staged custom base APK verified: {staged.name} (v{detected_ver})")
                    return {"package_name": package_name, "version_name": target_version or detected_ver, "arch": self.architecture, 'patch_attempt': 0}, "staged_base_apk_ready"
                except Exception as e:
                    logger.warning(f" └── [!] Error inspecting staged base APK {staged.name}: {e}")

        # Check for custom base_apk_url configured in tools/morpheflow-data/config.yaml, automorph-data, or defaults/config.yaml
        config_path = self.project_root / "tools" / "morpheflow-data" / "config.yaml"
        if not config_path.is_file():
            config_path = self.project_root / "tools" / "automorph-data" / "config.yaml"
        if not config_path.is_file():
            config_path = self.project_root / "defaults" / "config.yaml"
        custom_base_url = None
        if config_path.is_file():
            try:
                import yaml
                with open(config_path, "r", encoding="utf-8") as f:
                    cdata = yaml.safe_load(f) or {}
                    for pkg_item in cdata.get("packages", []):
                        if (pkg_item.get("package") == package_name or pkg_item.get("package_name") == package_name):
                            custom_base_url = pkg_item.get("base_apk_url") or (pkg_item.get("options") or {}).get("base_apk_url")
                            if custom_base_url:
                                break
            except Exception as e:
                logger.warning(f" └── [!] Error checking custom base_apk_url in config: {e}")

        overrides = apkpure_fetcher.check_sources_yaml(package_name, target_version, self.sources_file)
        if overrides and overrides[package_name].get("type"):
            custom_base_url = None
        if custom_base_url:
            logger.info(" └── [*] Downloading custom base APK...")
            dest_apk = outer_dir / f"{package_name}.apk"
            downloaded = False
            if "github.com" in custom_base_url and "/releases/download/" in custom_base_url:
                try:
                    parts = custom_base_url.split("/releases/download/")
                    repo_part = parts[0].replace("https://github.com/", "").replace("http://github.com/", "").strip("/")
                    tag_and_asset = parts[1].split("/")
                    tag = tag_and_asset[0]
                    asset_pattern = tag_and_asset[1] if len(tag_and_asset) > 1 else "*.apk"
                    cmd = ["gh", "release", "download", tag, "-R", repo_part, "-D", str(outer_dir), "--pattern", asset_pattern, "--clobber"]
                    res = subprocess.run(cmd, capture_output=True, text=True, timeout=180)
                    if res.returncode != 0:
                        raise RuntimeError(f"gh release download failed (exit {res.returncode}): {res.stderr.strip()}")
                    downloaded_files = [
                        f for f in outer_dir.glob("*.apk")
                        if f.is_file() and f.stat().st_size > 1000 and is_zipfile(f)
                    ]
                    if downloaded_files:
                        if not dest_apk.exists() and downloaded_files[0] != dest_apk:
                            shutil.copy2(downloaded_files[0], dest_apk)
                        downloaded = True
                        logger.info(f" └── [✓] Custom base APK downloaded via gh CLI from release '{tag}'.")
                except Exception as gh_e:
                    logger.warning(f" └── [!] Note during gh release download: {gh_e}")

            if not downloaded:
                try:
                    dl_headers = {"User-Agent": "curl/8.0.1"}
                    with requests.get(custom_base_url, headers=dl_headers, stream=True, timeout=120, allow_redirects=True) as r:
                        r.raise_for_status()
                        with open(dest_apk, "wb") as f:
                            for chunk in r.iter_content(chunk_size=128 * 1024):
                                if chunk:
                                    f.write(chunk)
                    downloaded = True
                except Exception as e:
                    logger.error(f" └── [✗] Failed downloading custom base APK from {custom_base_url}: {e}")

            if downloaded and dest_apk.is_file():
                try:
                    detected_ver = APK(dest_apk).version_name
                except Exception:
                    detected_ver = target_version
                logger.info(f" └── [✓] Custom base APK ready: {dest_apk.name} ({dest_apk.stat().st_size} bytes, v{detected_ver})")
                return {"package_name": package_name, "version_name": target_version or detected_ver or "custom", "arch": self.architecture, 'patch_attempt': 0}, "custom_base_apk_downloaded"

        preference = (overrides or {}).get(package_name) or {}
        reason = "no_source"
        for source, link, codes in candidates(package_name, target_version, self.architecture,
                                               self.sources_file, preference):
            # Never let an invalid archive from one provider shadow the next provider.
            try:
                with tempfile.TemporaryDirectory(dir=outer_dir) as work:
                    folder = Path(work)
                    ok, reason = self.try_source(source, package_name, link, folder, target_version,
                                                 self.architecture, folder / package_name, codes)
                    if ok:
                        archive = next(folder.glob("*.*apk"))
                        archive.replace(outer_dir / archive.name)
                        return {"package_name": package_name, "version_name": target_version,
                                "arch": self.architecture, "patch_attempt": 0}, "success"
                    if reason == "no_libs":
                        logger.info("%s: incompatible with %s, checking other variants", source, self.architecture)
                        if self.architecture == "universal" and hasattr(self, "variant_cache"):
                            self._reserve_arm_variant(folder, package_name, target_version)
            except Exception as exc:
                reason = type(exc).__name__
                logger.warning("Download from %s failed (%s)", source, reason)
        return None, str(reason or "No compatible download")

    def _reserve_arm_variant(self, folder, package, version):
        """Reuse only verified downloads during this build's separate ARM attempts."""
        from architecture import ARM, compatible

        archive = next(folder.glob("*.*apk"), None)
        if not archive:
            return
        for abi in ARM:
            dest = self.variant_cache / version / abi
            if dest.exists() or not compatible(archive, abi):
                continue
            check = self.check_xapk_version if archive.suffix == ".xapk" else self.apk_version
            valid, _ = check(archive, version, package)
            if valid:
                dest.mkdir(parents=True)
                archive.replace(dest / archive.name)
                logger.info("Reserved verified %s v%s for %s fallback", package, version, abi)
                return

    def try_source(self, dl_source: str, package_name: str, link: str | None, outer_dir: Path, version_name: str, arch: str, split_dir: Path, version_codes: list) -> tuple[bool, str | None]:
        if not dl_source:
            logger.error(f"Critical error: No dl_source {dl_source}. Exiting...")
            return False, "incorrect dl_source"
        
        elif dl_source != "gplay":
            success, response = self.link_dl(package_name, link, dl_source, outer_dir, version_name)
        else:
            success, response = self.gplay_dl(package_name, arch, version_codes, version_name, outer_dir, split_dir)

        if not success:
            return False, response
        if response == "already_exists":
            return True, "already_exists"

        matched_xapk = next(outer_dir.glob("*.xapk"), None)
        result, reason = False, "verification_failed"

        if matched_xapk:
            result, reason = self.check_xapk(matched_xapk, arch, version_name, package_name)
            
            if reason == "is_apk":
                new_apk = matched_xapk.with_suffix(".apk")
                matched_xapk.replace(new_apk)
                logger.info(f" └── Mislabeled XAPK detected: Renamed to {new_apk.name}")

        matched_apk = next(outer_dir.glob("*.apk"), None)
        if not result and matched_apk:
            result, reason = self.check_apk(matched_apk, arch, version_name, package_name)

        if not matched_apk and not matched_xapk:
            return False, "no_file_found"

        if result:
            return True, "success"
        elif reason is not None and "incorrect_version" in reason:
            i_version = reason.split("-")[1]
            logger.warning(f" ├── [!] Incorrect version detected ({i_version}). Moving directory...")
            self.move_dir(package_name, outer_dir, i_version)

        return False, reason

#################################
#          DOWNLOADERS          #
#################################

    def gplay_dl(self, package_name: str, arch: str, version_codes: list, version_name: str, outer_dir: Path, split_dir: Path) -> tuple[bool, str | None]:
        if apkpure_fetcher.provider_paused("google_play"):
            return False, "rate limited"
        goopdl_arch = {"universal": "arm64", "arm64-v8a": "arm64", "armeabi-v7a": "armv7", "arm-v7a": "armv7", "x86": "x86", "x86_64": "x86_64",}
        
        if arch not in goopdl_arch:
            logger.error(f" └── [!] Unsupported architecture: {arch}")
            return False, "unsupported goopdl arch"
        
        arch = goopdl_arch[arch]

        if version_codes:
            found, vc, vn = self.goopdl_inspect(package_name, arch, version_codes, version_name)
        else:
            found, vc, vn = self.goopdl_latest(package_name, arch)
        
        if found and vn == version_name:
            result, reason = self.goopdl(package_name, arch, vc, outer_dir, split_dir)
            
            return result, "success" if result else reason

        else:
            return False, vc

    def goopdl_inspect(self, package_name: str, arch: str, versioncodes: list, version_name: str) -> tuple[bool, str | None, str | None]:
            logger.info(" ├── Inspecting Google Play package...")

            try:
                for versioncode in versioncodes:
                    if versioncode != None:
                        logger.info(f" │    ├── Inspecting version code {versioncode}...")
                        cmd = ["goopdl", "inspect-delivery", package_name, "--arch", arch, "--version", versioncode, "--json"]

                    else:
                        logger.info(" │    ├── Inspecting latest version...")
                        cmd = ["goopdl", "inspect-delivery", package_name, "--arch", arch, "--json"]
                        
                    result = subprocess.run(cmd, text=True, capture_output=True, timeout=45)

                    if result.returncode in (130, 143, -2, -15, -9) or result.returncode < 0:
                        logger.critical("\n │    └── [!] Inspection cancelled by user.")
                        raise KeyboardInterrupt("Cancelled by user")
                    if result.returncode == 4:
                        logger.info(" │    │   not available, skipping")
                        continue
                    if apkpure_fetcher.play_rate_limited(result):
                        return False, "rate limited", None
                    if result.returncode != 0:
                        logger.error(f" │    └── [!] goopdl failed (exit {result.returncode}): {result.stderr.strip()}")
                        return False, "subprocess error", None

                    try:
                        found = json.loads(result.stdout)
                    except json.JSONDecodeError:
                        logger.error(f" │    └── [!] Could not parse goopdl output: {result.stdout!r}")
                        return False, "json error", None

                    if (found.get("package") == package_name and found.get("architecture") == arch
                            and (found.get("version", {}).get("name") or version_name) == version_name):
                            logger.info(" │    └── [✓] Found package matches name, version and arch...")
                            return True, found['version']['code'], version_name
                
                logger.warning(f" └── [✗] Failed to locate matching package on Google Play for {package_name}")
                
                return False, "none found", None

            except FileNotFoundError:
                logger.warning(" └── [!] goopdl is not installed, falling back to next source...")
                return False, "goopdl not found", None
            except KeyboardInterrupt:
                logger.critical(" └── [!] Download cancelled by user.")
                raise

    def goopdl_latest(self, package_name: str, arch: str) -> tuple[bool, str | None, str | None]:
        logger.info(" ├── Inspecting latest Google Play package...")

        cmd = ["goopdl", "latest", package_name, "--arch", arch, "--stable", "1"]

        try:
            result = subprocess.run(cmd, capture_output=True, text=True, timeout=45)
            if apkpure_fetcher.play_rate_limited(result):
                return False, "rate limited", None
            result.stdout = re.sub(r"\x1b\[[0-9;]*[a-zA-Z]", "", result.stdout)
            match = re.search(r"Latest:\s*(\S+)\s*\((\d+)\)", result.stdout)
            if match:
                versionname = match.group(1)
                versioncode = match.group(2)
                return True, versioncode, versionname
            else:
                logger.warning(" └── [!] No match found")
                return False, "no match found", None
        except FileNotFoundError:
            logger.warning(" └── [!] goopdl is not installed, falling back to next source...")
            return False, "goopdl not found", None

    def goopdl(self, package_name: str, arch: str, versioncode: str, outer_dir: Path, split_dir: Path) -> tuple[bool, str]:
        logger.info(" ├── Downloading Google Play package...")

        cmd = ["goopdl", "download", package_name, "--output", str(split_dir), "--arch", arch, "--version", str(versioncode), "--splits"]

        try:
            cmd += ["--locale", languages(cmd[1:])]
            if apkpure_fetcher.provider_paused("google_play"):
                return False, "rate limited"
            subprocess.run(cmd, check=True, text=True, capture_output=True, timeout=300)
            
            has_split = split_dir.is_dir() and any(split_dir.glob("*.apk"))
            no_split = any(outer_dir.glob("*.apk"))

            if has_split:
                self.make_xapk(split_dir, package_name)

            elif (not has_split and not no_split):
                logger.warning(" └── [!] No APKs downloaded. Google Play skipped or failed. Falling back to APKPure...")
                return False, "no_download"

            return True, "success"

        except FileNotFoundError:
            logger.warning(" └── [!] goopdl is not installed")
            return False, "goopdl not found"

        except subprocess.CalledProcessError as e:
                if e.returncode in (130, 143, -2, -15, -9) or e.returncode < 0:
                    logger.critical("\n └── [!] Download cancelled by user.")
                    raise KeyboardInterrupt("Download interrupted by user")
                if apkpure_fetcher.play_rate_limited(e):
                    return False, "rate limited"
                error_msg = e.stderr.strip() if e.stderr else "Unknown CLI error"
                logger.error(f" └── [!] goopdl failed (exit code {e.returncode}): {error_msg}")
                return False, error_msg

        except KeyboardInterrupt:
            logger.critical(" └── [!] Download cancelled by user")
            raise

    def link_dl(self, package_name: str, url: str | None, source: str, outer_dir: Path, version_name: str, chunk_size: int = 128 * 1024) -> tuple[bool, str]:
        logger.info(f" ├── Downloading from {source}...") 

        outer_dir.mkdir(parents=True, exist_ok=True)

        if not url or urlparse(url).scheme != "https":
            return False, "invalid_url"
        if source == "apkpure":
            is_xapk = "/XAPK/" in url
            dest_file = (
                outer_dir / f"{package_name}.{'xapk' if is_xapk else 'apk'}"
            )
            headers = {
                "User-Agent": (
                    "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:120.0) Gecko/20100101"
                    " Firefox/120.0"
                ),
                "Accept": (
                    "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8"
                ),
                "Accept-Language": "en-US,en;q=0.5",
                "Accept-Encoding": "gzip, deflate",
                "Referer": "https://apkpure.com/",
                "Connection": "keep-alive",
            }

        elif source == "apkcombo":
            dest_file = outer_dir / f"{package_name}.xapk"
            headers = {
                "User-Agent": "curl/8.0.1",
                "Accept": "*/*",
                "Connection": "keep-alive",
            }

        elif source == "GitHub":
            dest_file = outer_dir / f"{package_name}.apk"
            headers = {"User-Agent": "MorpheDownloader"}
            token = os.getenv("GITHUB_TOKEN")
            if token and urlparse(url).hostname in ("github.com", "api.github.com"):
                headers["Authorization"] = f"Bearer {token}"

        elif source =="uptodown":
            dest_file = outer_dir / f"{package_name}.xapk"
            headers = {
                "User-Agent": "Dalvik/2.1.0 (Linux; U; Android 16; Pixel 8 Pro Build/BP4A.260205.001)",
                "Accept": "*/*",
            }

        else:
            dest_file = outer_dir / f"{package_name}.apk"
            headers = {"Accept": "application/octet-stream"}

        temp_file = dest_file.with_suffix(".tmp")

        try:
            logger.info(" └── Downloading %s from %s...", package_name, source)
            for attempt in range(2):
                try:
                    with requests.get(url, headers=headers, stream=True, timeout=(15, 90),
                                      allow_redirects=source != "direct") as r:
                        r.raise_for_status()
                        if r.is_redirect:
                            return False, "unexpected_redirect"
                        with temp_file.open("wb") as stream:
                            for chunk in r.iter_content(chunk_size=chunk_size):
                                if chunk:
                                    stream.write(chunk)
                    break
                except requests.exceptions.SSLError:
                    raise
                except (requests.ConnectionError, requests.Timeout, requests.exceptions.ChunkedEncodingError) as exc:
                    if source != "uptodown" or attempt:
                        raise
                    # Signed links can expire between requests. Restart from byte zero.
                    temp_file.unlink(missing_ok=True)
                    logger.warning("Uptodown transfer interrupted (%s). Retrying once.", type(exc).__name__)
                    time.sleep(2)
                    fresh, _ = apkpure_fetcher.query_uptodown(package_name, version_name, self.architecture)
                    if fresh and urlparse(fresh).scheme == "https":
                        url = fresh
            with ZipFile(temp_file) as archive:
                files = archive.namelist()
                if "AndroidManifest.xml" in files:
                    suffix = ".apk"
                elif any(name.endswith(".apk") for name in files):
                    suffix = ".xapk"
                else:
                    raise BadZipFile("Missing Android manifest or APK splits")
            temp_file.replace(dest_file.with_suffix(suffix))
            return True, "success"
        
        except Exception as e:
            error_msg = type(e).__name__
            if isinstance(e, requests.HTTPError) and e.response is not None:
                error_msg = f"HTTP {e.response.status_code}"
            logger.error(f" └── [!] {source} download failed: {error_msg}")

            if temp_file.exists():
                temp_file.unlink()

            return False, error_msg

#################################
#            CHECKS             #
#################################

    def check_exists(self, outer_dir: Path, arch: str, version_name: str, package_name: str, split_dir: Path) -> bool:
        xapks = list(outer_dir.glob("*.xapk"))

        if split_dir.exists() and not xapks:
            self.make_xapk(split_dir, package_name)
            xapks = list(outer_dir.glob("*.xapk"))

        if xapks:
            for xapk in xapks:
                xapk_result, xapk_reason = self.check_xapk(xapk, arch, version_name, package_name)
                if xapk_reason == "is_apk":
                    new_apk = xapk.with_suffix(".apk")
                    xapk.replace(new_apk)
                    xapk = new_apk
                if xapk_result:
                    return True           
                logger.warning(f" └── [!] XAPK check failed: {xapk_reason}")
        
        apks = list(outer_dir.glob("*.apk"))

        if apks:
            for apk in apks:
                apk_result, apk_reason = self.check_apk(apk, arch, version_name, package_name)
                if apk_result:
                    return True
                logger.warning(f" └── [!] APK check failed: {apk_reason}")
        
        return False
        
    def check_xapk(self, xapk: Path, arch: str, version_name: str, package_name: str) -> tuple[bool, str | None]:
        is_apk, reason = self.is_apk(xapk)

        if is_apk:
            return False, reason

        arch_result, reason = self.check_xapk_arch(xapk, arch)
        
        if arch_result:
            version_result, reason = self.check_xapk_version(xapk, version_name, package_name)
            if version_result:
                return True, "success"

        return False, reason 

    def is_apk(self, xapk: Path) -> tuple[bool, str]:
        try:
            with ZipFile(xapk, "r") as z:  #
                has_manifest = (
                    next((name for name in z.namelist() if name == "AndroidManifest.xml"), None)
                    is not None
                )
                if has_manifest:
                    return True, "is_apk"
                return False, "is_xapk"
            
        except BadZipFile:  #[cite: 1]
            return False, "bad_zip"

    def check_xapk_arch(self, xapk: Path, arch: str) -> tuple[bool, str | None]:
        from architecture import compatible
        return (True, None) if compatible(xapk, arch) else (False, "no_libs")

    def check_xapk_version(self, xapk: Path, version_name: str, package_name: str) -> tuple[bool, str | None]:
        try:
            with ZipFile(xapk, "r") as outer_xapk:
                inner_files = outer_xapk.namelist()
                candidates = [name for name in inner_files
                    if name == f"{package_name}.apk" 
                    or name == f"{package_name}.base.apk"
                    or (name.endswith(".apk") and "config" not in name)
                ]

                if not candidates:
                    logger.warning(" └── [!] No base APK found in xapk")
                    return False, "no apk found in xapk"

                detected_version = None
                
                for candidate in candidates:
                    try:
                        apk_bytes = outer_xapk.read(candidate)
                        manifest = APK(apk_bytes, raw=True)
                        if manifest.package != package_name:
                            continue
                        detected_version = manifest.version_name

                        normalised_detected_version = self.normalise_version_name(detected_version)
                        
                        if detected_version == version_name or normalised_detected_version == version_name:
                            logger.info(f" ├── Base APK matches target version ({version_name})")
                            return True, None
                    except Exception:
                        continue

                if detected_version is None:
                    logger.error(f" ├── [✗] Failed to parse manifest from APK candidates in {xapk.name}")
                    return False, "unparseable_version"
                
                logger.warning(f" ├── [✗] Base APK target version ({version_name}) does not match (found: {detected_version})")
                return False, f"incorrect_version-{detected_version}"
            
        except (BadZipFile, OSError):
            return False, "no_xapk"

    def check_apk(self, apk: Path, arch: str, version_name: str, package_name: str) -> tuple[bool, str | None]:
        arch_result, reason = self.apk_arch(apk, arch)
        if arch_result:
            version_result, reason = self.apk_version(apk, version_name, package_name)
            if version_result:
                return True, "success"
        return False, reason

    def apk_arch(self, apk: Path, arch: str) -> tuple[bool, str | None]:
        from architecture import compatible
        return (True, None) if compatible(apk, arch) else (False, "no_libs")

    def apk_version(self, package: Path, target_version: str, package_name: str | None = None) -> tuple[bool, str | None]:
        manifest = APK(package)
        if package_name and manifest.package != package_name:
            return False, "incorrect_package"
        detected_version = manifest.version_name

        normalise_detected_version = self.normalise_version_name(detected_version)

        if (
            detected_version == target_version
            or normalise_detected_version == target_version
            or target_version in ("custom", "any", "0.0.0", None)
            or package_name == "com.instaprime.android"
        ):
            logger.info(f" ├── [✓] Base APK matches target version ({detected_version or target_version})")
            return True, None
        if detected_version is None or normalise_detected_version is None:
            logger.error(f" ├── [✗] Failed to parse manifest for {package.name}")
            return False, "unparseable_version"
        else:
            logger.warning(f" ├── [✗] Base APK target version ({target_version}) does not match (found: {detected_version} / {normalise_detected_version})")
            return False, f"incorrect_version-{detected_version}"

#################################
#            UTILITY            #
#################################

    def make_xapk(self, split_dir: Path, package_name: str) -> Path:
        output_xapk = split_dir.parent / f"{package_name}.xapk"

        with ZipFile(output_xapk, "w", compression=ZIP_DEFLATED) as z:
                for file_path in split_dir.rglob("*"):
                    if file_path.is_file():
                        relative_path = file_path.relative_to(split_dir)
                        z.write(file_path, arcname=relative_path)
                
        logger.info(f" └── [✓] Successfully created XAPK: {output_xapk}")
        return output_xapk

    def move_dir(self, package_name: str, download_dir: Path, actual_version: str) -> None:
        source_dir = download_dir / package_name
        target_dir = self.org_path / package_name / actual_version / package_name

        if not source_dir.is_dir():
            logger.warning(f" └── [!] Source directory {source_dir} not found. Skipping move.")
            return

        if target_dir.exists():
            logger.info(f" └── [!] Target {target_dir} already exists. Cleaning up...")
            shutil.rmtree(target_dir, ignore_errors=True)

        destination_dir = self.make_dir(package_name, actual_version)

        logger.info(f" └── Moving {source_dir} -> {destination_dir}...")
        shutil.move(source_dir, destination_dir)
            
    def make_dir(self, package_name: str, version: str) -> Path:
        download_dir = self.org_path / package_name / version
        download_dir.mkdir(parents=True, exist_ok=True)
        return Path(download_dir)

    def normalise_version_name(self, version: str) -> str:
        if not version:
            return ""
        version = re.sub(r"^[vV]", "", version.strip())
        match = re.match(r"^(\d+(?:[.-]\d+)+)", version)
        if match:
            core = match.group(1)
            return core.replace("-", ".").rstrip(".")
        return re.sub(r"[^0-9a-zA-Z.]+$", "", version)
