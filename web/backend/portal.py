"""Portal provisioning, batch builds and public artifact routes."""

import hashlib
import json
import logging
import os
import re
import sqlite3
from contextlib import closing
from datetime import datetime, timezone
from functools import lru_cache
from html import escape
from pathlib import Path
from zipfile import BadZipFile, ZipFile
from threading import Lock
from time import monotonic
from urllib.parse import quote

import requests
from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import HTMLResponse, JSONResponse, RedirectResponse
from pydantic import BaseModel

from scripts.architecture import TARGETS, native_abis, preferences, save_target

from . import config_manager as config
from . import mutex
from . import options_manager as options
from .runner import runner
from . import shares

router = APIRouter()
router.include_router(shares.router)
logger = logging.getLogger(__name__)
OFFICIAL_REPO = "https://github.com/MorpheApp/morphe-patches"
PATH = "/api/catalog/provision"
lock = Lock()


@router.get("/api/settings/keystore")
def keystore_status():
    """Report the signing source without reading, restoring or generating private keys."""
    def status(source, state):
        return {"read_only": True, "type": source, "status": state,
                "has_custom": source in ("external", "custom")}

    # Follow the same precedence as Morphe._resolve_keystore.
    explicit = os.getenv("MORPHEFLOW_KEYSTORE_PATH") or os.getenv("AUTOMORPH_KEYSTORE_PATH")
    if explicit:
        return status("external", "present" if Path(explicit).is_file() else "missing")
    for filename, source in (("morpheflow.keystore", "persistent"), ("automorph.keystore", "legacy")):
        if (config.DATA_DIR / filename).is_file():
            return status(source, "present")
    if os.getenv("MORPHEFLOW_KEYSTORE_BASE64") or os.getenv("AUTOMORPH_KEYSTORE_BASE64"):
        return status("environment", "pending")
    custom_dir = config.PROJECT_ROOT / "tools" / "morphe-data"
    if any((custom_dir / name).is_file() for name in ("morphe.keystore", "Morphe.keystore")):
        return status("custom", "present")
    return status("generated", "pending")


class Patch(BaseModel):
    name: str
    repo: str = ""
    enabled: bool = True
    universal: bool = False
    options: dict | None = None


class Selection(BaseModel):
    enabled: bool | None = None
    target_arch: str | None = None
    package: str
    repo_url: str = ""
    all_repos: list[str] = []
    patches: list[Patch] = []
    editing: bool = False
    connected_repos: list[str] | None = None


def repository(raw, gitlab):
    # The bundle picker prefixes even GitLab paths with github.com.
    path = re.sub(r"^https://(?:github|gitlab)\.com/", "", raw.strip()).removesuffix("/")
    parts = path.split("/")
    if len(parts) < 2 or any(
        not re.fullmatch(r"[a-zA-Z0-9_-][a-zA-Z0-9_.-]*", part) or ".." in part for part in parts
    ):
        raise ValueError(f"Invalid repository: {raw[:120]!r}")
    # An explicit GitHub URL must never be redirected by a matching GitLab slug.
    if path.lower() == "morpheapp/morphe-patches" and not raw.strip().startswith("https://gitlab.com/"):
        return OFFICIAL_REPO
    host = (
        "gitlab.com"
        if raw.strip().startswith("https://gitlab.com/")
        or (path in gitlab and not raw.strip().startswith("https://github.com/"))
        else "github.com"
    )
    if len(parts) > 2 and host != "gitlab.com":
        raise ValueError(f"Invalid GitHub repository: {path[:120]!r}")
    return f"https://{host}/{path}"


@router.post(PATH)
def provision(body: Selection):

    pkg = body.package.strip()
    if not re.fullmatch(r"[a-zA-Z0-9_]+(?:\.[a-zA-Z0-9_]+)*", pkg):
        return JSONResponse({"error": "Invalid Android package"}, status_code=400)

    if body.target_arch is not None and body.target_arch not in ("universal", "arm64-v8a", "armeabi-v7a"):
        return JSONResponse({"error": "Invalid architecture"}, status_code=400)
    catalog = config.DATA_DIR / "state" / "morphe_catalog.json"
    gitlab = set()
    if catalog.is_file():
        with catalog.open(encoding="utf-8") as file:
            gitlab = {
                b["repo"] for b in json.load(file)["bundles"] if b.get("source") == "gitlab" and b.get("repo")
            }

    groups = {}
    with lock:
        current = next((a for a in config.get_apps_list() if a["package"] == pkg), {})
        if body.editing and not current:
            return JSONResponse({"error": "Application not found"}, status_code=404)
        previous = current.get("repos", [])
        # Catalog suggestions and patch defaults never authorize a new repository.
        requested = body.connected_repos if body.connected_repos is not None else previous
        try:
            repos = {}
            for raw in requested:
                if raw.strip():
                    url = repository(raw, gitlab)
                    repos.setdefault(url.casefold(), url)
            active = list(repos.values())
            if not active:
                active = [OFFICIAL_REPO]
            allowed = {r.casefold(): r for r in active}
            selections = {}
            for patch in body.patches:
                url = repository(patch.repo.strip() or active[0], gitlab)
                connected = allowed.get(url.casefold())
                if not connected and patch.enabled and body.connected_repos is not None:
                    raise ValueError(f"No connected repository for patch: {patch.name[:120]}")
                if connected and patch.name.strip():
                    selections.setdefault(connected, {})[patch.name.strip()] = patch
        except ValueError as exc:
            return JSONResponse({"error": str(exc)}, status_code=400)
        # Morphe uses the repository owner as its on-disk options key.
        owners = [options.extract_repo_owner(url).casefold() for url in active]
        if active != previous and len(set(owners)) != len(owners):
            return JSONResponse(
                {"error": "Only one repository per owner is supported for each app."}, status_code=400
            )
        for url, items in selections.items():
            owner = options.extract_repo_owner(url)
            for name, patch in items.items():
                value = {"enabled": patch.enabled}
                if patch.options:
                    value["options"] = patch.options
                # Morphe stores one file per package and owner, even for multiple repos.
                group = groups.setdefault(owner, {})
                if name not in group or patch.enabled:
                    group[name] = value
        for owner, patches in groups.items():
            options.save_owner_options(pkg, owner, patches)
        if body.editing and body.target_arch is not None:
            save_target(config.DATA_DIR, pkg, body.target_arch)
        enabled = current.get("enabled", True) if body.enabled is None else body.enabled
        if body.editing and active == previous:
            if enabled != current.get("enabled", True):
                config.toggle_app_enabled(pkg, enabled)
            return {"status": "success", "package": pkg, "action": "updated"}
        result = config.add_or_update_app(
            {
                "package": pkg,
                "repos": active,
                "patch_aliases": current.get("patch_aliases", []),
            }
        )
        if not enabled:
            config.toggle_app_enabled(pkg, False)
    return {"status": "success", "package": pkg, "action": result["action"]}


async def storage_error(request, exc):
    logging.getLogger("uvicorn.error").exception("Storage failure on %s", request.url.path)
    message = "Storage error. Check the MorpheFlow logs."
    if isinstance(exc, PermissionError):
        message = "Permission denied. Check write permissions for the service user (Docker UID 1000)."
    elif isinstance(exc, FileNotFoundError):
        message = "Missing file or directory. Check the mounted volumes."
    return JSONResponse({"error": message, "detail": message}, status_code=500)


@router.post("/api/run/reset")
def reset_stale_execution():
    # get_active_lock reclaims stale locks. Never unlock a live build.
    if runner.is_running or mutex.get_active_lock():
        return JSONResponse({"message": "A build is still running."}, status_code=409)
    return {"status": "idle"}


class BatchRequest(BaseModel):
    packages: list[str]


@router.post("/api/run/batch")
async def run_batch(req: BatchRequest):
    packages = list(dict.fromkeys(pkg.strip() for pkg in req.packages))
    enabled = {item["package"] for item in config.get_apps_list() if item.get("enabled", True)}
    if not packages or any(not p or "," in p or p not in enabled for p in packages):
        return JSONResponse({"message": "Select configured, enabled applications only."}, status_code=400)
    try:
        return await runner.trigger_run(source="batch_waiting", package=",".join(packages))
    except RuntimeError:
        return JSONResponse({"message": "A build is already in progress."}, status_code=409)


def _published_apk(package, result=None):
    if not re.fullmatch(r"[a-zA-Z0-9_]+(?:\.[a-zA-Z0-9_]+)*", package):
        raise HTTPException(404, "Invalid package")
    if result is None:
        result = config.get_last_patch_result(package) or {}
    path = result.get("download_url") or ""
    if not path.startswith(f"/files/{package}/") or not path.endswith(".apk"):
        raise HTTPException(404, "No patched APK for this package")
    relative = path[len("/files/") :]
    root = config.PATCHED_DIR.resolve()
    apk = root / relative
    if (
        len(relative.split("/")) != 3
        or any(part in ("", ".", "..") or "\\" in part for part in relative.split("/"))
        or apk.resolve() != apk
        or not apk.is_file()
    ):
        raise HTTPException(404, "Invalid APK path")
    return relative


@router.api_route("/api/download/{package}", methods=["GET", "HEAD"])
async def download_patched_apk(package: str, request: Request):
    from .main import serve_patched_files

    return await serve_patched_files(request, _published_apk(package))


def _artifact_arch(package, version, name):
    if not name.startswith(f"{package}_{version}_"):
        return None
    match = re.search(r"_patched(?:_(universal|arm64-v8a|armeabi-v7a))?\.apk$", name)
    return (match[1] or "legacy") if match else None


def variant_file(root, subpath):
    """Expose only generated ABI outputs through the normal flat APK URL."""
    parts = subpath.split("/")
    if len(parts) != 3 or any(part in ("", ".", "..") or "\\" in part for part in parts):
        return None
    package, version, name = parts
    if not re.fullmatch(r"[a-zA-Z0-9_.]+", package) or _artifact_arch(package, version, name) not in TARGETS:
        return None
    path = root / package / version / "variants" / name
    if path.is_file() and path.resolve() == path and path.is_relative_to(root):
        return path
    return None


@lru_cache(maxsize=256)
def _apk_arch(path, mtime_ns, size):
    try:
        with ZipFile(path) as apk:
            if "AndroidManifest.xml" not in apk.namelist():
                return None
            abis = native_abis(apk)
            if not abis or {"arm64-v8a", "armeabi-v7a"} <= abis:
                return "universal"
            for abi in TARGETS[1:]:
                if abi in abis:
                    return abi
    except (OSError, ValueError, BadZipFile):
        pass
    return None


def _feed_files(package, primary, result=None):
    root = config.PATCHED_DIR.resolve()
    folder = root / package
    primary_arch = _artifact_arch(package, primary.split("/")[1], primary.split("/")[-1])
    declared = (result or {}).get("arch")
    if primary_arch not in TARGETS:
        stat = (root / primary).stat()
        primary_arch = _apk_arch(root / primary, stat.st_mtime_ns, stat.st_size)
    files = {primary: primary_arch or (declared if declared in TARGETS else "legacy")}
    for release in folder.iterdir():
        if not release.is_dir() or release.resolve() != release or release.name.startswith("."):
            continue
        for directory in (release, release / "variants"):
            if not directory.is_dir() or directory.resolve() != directory:
                continue
            for apk in directory.glob("*.apk"):
                abi = _artifact_arch(package, release.name, apk.name)
                if not abi or not apk.is_file() or apk.resolve() != apk or not apk.stat().st_size:
                    continue
                files.setdefault(f"{package}/{release.name}/{apk.name}", abi)
    return files


def _release_key(version):
    # Compare numeric components numerically, including date-style versions.
    return tuple((1, int(part)) if part.isdigit() else (0, part.lower())
                 for part in re.findall(r"[0-9]+|[^0-9]+", version))


def _feed_selection(package, arch=None, result=None):
    if result is None:
        result = config.get_last_patch_result(package) or {}
    primary = _published_apk(package, result)
    files = _feed_files(package, primary, result)
    if arch and arch not in TARGETS:
        raise HTTPException(400, "Unknown architecture")
    candidates = [path for path, abi in files.items() if not arch or abi in (arch, "universal")]
    if not candidates:
        raise HTTPException(404, "No compatible APK for this architecture")

    # A rebuild may intentionally return to a lower, patch-compatible version.
    # Prefer the same release as Overview, including its alternate ABI files.
    published_version = primary.split("/")[1]

    def priority(path):
        version = path.split("/")[1]
        abi = files[path]
        root = config.PATCHED_DIR.resolve()
        artifact = root / path
        if not artifact.is_file():
            artifact = variant_file(root, path) or artifact
        try:
            modified = artifact.stat().st_mtime_ns
        except OSError:
            modified = 0
        return (version == published_version, _release_key(version),
                not arch and path == primary, modified,
                bool(arch and abi == arch), path == primary,
                abi == "universal", abi == "arm64-v8a", path)

    ordered = {path: files[path] for path in sorted(files, key=priority, reverse=True)}
    return max(candidates, key=priority), ordered


@lru_cache(maxsize=256)
def _manifest_package(path, mtime_ns, size):
    """Cache by file revision so rebuilding the same version refreshes its install ID."""
    from pyaxmlparser.axmlprinter import AXMLPrinter

    with ZipFile(path) as apk:
        info = apk.getinfo("AndroidManifest.xml")
        if info.file_size > 16 * 1024 * 1024:
            raise ValueError("Oversized Android manifest")
        manifest = AXMLPrinter(apk.read(info)).get_xml_obj()
    package = manifest.get("package", "")
    if not re.fullmatch(r"[a-zA-Z0-9_]+(?:\.[a-zA-Z0-9_]+)+", package):
        raise ValueError("Invalid Android package")
    return package


def obtainium_install_id(package, result, arch=None):
    if not result or not result.get("download_url"):
        return package
    try:
        selected, _ = _feed_selection(package, arch=arch, result=result)
        root = config.PATCHED_DIR.resolve()
        path = root / selected
        if not path.exists():
            path = variant_file(root, selected) or path
        stat = path.stat()
        return _manifest_package(path, stat.st_mtime_ns, stat.st_size)
    except Exception as exc:
        # A missing or unreadable APK must not prevent loading the whole dashboard.
        logger.warning("Cannot resolve Obtainium ID for %s (%s)", package, type(exc).__name__)
        return package


# The APK contents, rather than its upstream version or naming convention,
# identify an installable build. Cache hashes by filesystem revision.
@lru_cache(maxsize=256)
def _apk_sha256(path, device, inode, size, mtime_ns, ctime_ns):
    with open(path, "rb") as apk:
        return hashlib.file_digest(apk, "sha256").hexdigest()


def _artifact_identity(relative):
    root = config.PATCHED_DIR.resolve()
    parts = relative.split("/")
    if len(parts) != 3 or any(part in ("", ".", "..") or "\\" in part for part in parts):
        raise HTTPException(404, "Invalid APK path")
    path = root / relative
    if not path.is_file():
        path = variant_file(root, relative)
    if path is None or path.resolve() != path or not path.is_relative_to(root) or path.suffix != ".apk":
        raise HTTPException(404, "APK not found")
    try:
        stat = path.stat()
        token = "mf-" + _apk_sha256(path, stat.st_dev, stat.st_ino, stat.st_size,
                                  stat.st_mtime_ns, stat.st_ctime_ns)
        return token, stat.st_mtime_ns
    except OSError:
        raise HTTPException(404, "APK no longer available")


def _artifact_token(relative):
    return _artifact_identity(relative)[0]


def obtainium_build_version(package, token, mtime_ns):
    """Allocate one persistent calendar version per package and APK fingerprint."""
    day = datetime.fromtimestamp(mtime_ns / 1_000_000_000, timezone.utc).strftime("%Y.%m.%d")
    folder = config.DATA_DIR / "state"
    folder.mkdir(parents=True, exist_ok=True)
    with closing(sqlite3.connect(folder / "obtainium-builds.sqlite3", timeout=15)) as db, db:
        db.execute("""CREATE TABLE IF NOT EXISTS builds (
            package TEXT NOT NULL, token TEXT NOT NULL, day TEXT NOT NULL,
            sequence INTEGER NOT NULL,
            PRIMARY KEY(package, token), UNIQUE(package, day, sequence)
        )""")
        # Serialize first-time allocations across processes, not just threads.
        db.execute("BEGIN IMMEDIATE")
        row = db.execute("SELECT day, sequence FROM builds WHERE package=? AND token=?",
                         (package, token)).fetchone()
        if row is None:
            sequence = db.execute("SELECT COALESCE(MAX(sequence), 0) + 1 FROM builds WHERE package=? AND day=?",
                                  (package, day)).fetchone()[0]
            db.execute("INSERT INTO builds VALUES (?, ?, ?, ?)", (package, token, day, sequence))
            row = (day, sequence)
        return f"v{row[0]}.{row[1]}"


def validate_obtainium_build(relative, build):
    """Accept historical digest links and new calendar-version links."""
    token, mtime_ns = _artifact_identity(relative)
    package, _, name = relative.split("/")
    if build == f"{token}/{name}":
        return
    if not build.startswith(token + "/"):
        raise HTTPException(404, "Build changed; refresh the Obtainium feed")
    version = obtainium_build_version(package, token, mtime_ns)
    if build != f"{token}/{version}/{name}":
        raise HTTPException(404, "Build changed; refresh the Obtainium feed")


@router.api_route("/obtainium/{package}/artifact/{token}/{version}/{name}", methods=["GET", "HEAD"])
async def obtainium_artifact(package: str, token: str, version: str, name: str, request: Request):
    from .main import serve_patched_files

    relative = f"{package}/{version}/{name}"
    if token != _artifact_token(relative):
        raise HTTPException(404, "Build changed; refresh the Obtainium feed")
    return await serve_patched_files(request, relative)


OBTAINIUM_VERSION_REGEX = r"(v[0-9]{4}\.[0-9]{2}\.[0-9]{2}\.[1-9][0-9]*|mf-[a-f0-9]{64}(?!/v[0-9]{4}\.))(?=/|$)"
OBTAINIUM_ARCH_LINK_REGEX = r"/obtainium/[^/?#]+\?format=html&arch=(?:arm64-v8a|armeabi-v7a|universal)$"


def obtainium_settings(auto_arch=False):
    settings = {
        "versionSource": "regex", "versionExtractionRegEx": OBTAINIUM_VERSION_REGEX,
        "matchGroupToUse": "1", "apkFilterRegEx": r"\.apk$",
        "installedVersionMatch": "off", "versionDetection": False, "autoCheckForUpdates": True,
    }
    if auto_arch:
        # HTML otherwise extracts the version of the last APK *before* applying
        # device filters. Resolve the device-specific page first, which has
        # exactly one APK anchor, so the version always belongs to that file.
        settings["intermediateLink"] = [{
            "customLinkFilterRegex": OBTAINIUM_ARCH_LINK_REGEX,
            "autoLinkFilterByArch": True, "skipSort": True,
        }]
    return settings


@router.api_route("/obtainium/{package}", methods=["GET", "HEAD"])
def obtainium_page(package: str, arch: str | None = None):
    result = config.get_last_patch_result(package) or {}
    selected, files = _feed_selection(package, arch, result)
    base_url = f"/obtainium/{quote(package, safe='')}?format=html"
    # Determine the latest compatible artifact independently of which feed is
    # currently selected. A newer universal build can replace older variants.
    latest = {selected}
    compatible = {}
    for abi in TARGETS:
        try:
            candidate, _ = _feed_selection(package, abi, result)
            compatible[abi] = candidate
            latest.add(candidate)
        except HTTPException as exc:
            if exc.status_code != 404:
                raise
    groups = {}
    # Only the selected APK is an anchor. Previous clients continue to track
    # the default feed; new clients follow an ABI page via intermediateLink.
    for path in files:
        _, version, name = path.split("/")
        url = "/files/" + quote(path, safe="/")
        try:
            token, mtime_ns = _artifact_identity(path)
            build_version = obtainium_build_version(package, token, mtime_ns)
        except HTTPException:
            if path == selected:
                raise
            continue  # An archived artifact may disappear during cleanup.
        label = f"{escape(files[path])} · {build_version}"
        if path in latest:
            label += " · Latest"
        alias = f"{url}?build={token}/{build_version}/{quote(name, safe='')}"
        if path == selected:
            action = f'<a href="{alias}" download>{escape(name)}</a>'
        else:
            action = (f'<form method="get" action="{url}">'
                      f'<button type="submit">{escape(name)}</button></form>')
        groups.setdefault(version, []).append(f"<li><strong>{label}</strong>{action}</li>")

    rows = "".join(f'<li class="release"><h2>{escape(version)}</h2><ul class="variants">{"".join(items)}</ul></li>'
                   for version, items in groups.items())
    filters = "".join(
        f'<option value="{abi}"{" selected" if arch == abi else ""}>{abi}</option>'
        for abi in TARGETS if abi in compatible
    )
    # Always advertise both device ABIs, even if a build is missing: a device
    # must not silently fall back to an incompatible ARM APK. Universal is
    # last for unsupported ABIs when it exists. These are NOT APK links.
    arch_links = "".join(
        f'<a href="{escape(base_url + "&arch=" + abi, quote=True)}"'
        f'{" hidden" if abi not in compatible else ""}>{abi}</a>'
        for abi in ("armeabi-v7a", "arm64-v8a", "universal") if abi != "universal" or abi in compatible
    )
    import_payload = {
        "id": obtainium_install_id(package, result, arch), "name": package,
        "author": "MorpheFlow", "preferredApkIndex": 0,
        "additionalSettings": json.dumps(obtainium_settings(auto_arch=not arch)),
    }
    payload_json = json.dumps(import_payload).replace("<", "\\u003c")
    feed_url = json.dumps(base_url + ("&arch=" + arch if arch else "")).replace("<", "\\u003c")
    return HTMLResponse(
        '<!doctype html><html lang="en"><meta charset="utf-8">'
        '<meta name="viewport" content="width=device-width, initial-scale=1">'
        '<style>body{color-scheme:dark;background:#101318;color:#eee;font:16px system-ui;'
        'max-width:48rem;margin:2rem auto;padding:0 1rem;overflow-wrap:anywhere}'
        'h1{font-size:1.35rem}h2{font-size:1.1rem;margin:0 0 .4rem}'
        'ul{list-style:none;padding:0}li.release{padding:1rem;background:#1a2028;'
        'margin:.6rem 0;border-radius:.75rem}.variants li+li{border-top:1px solid #39424b;padding-top:.8rem;margin-top:.8rem}'
        'a,button{display:block;color:#9cc4ff;background:none;border:none;padding:.6rem 0;'
        'font:inherit;overflow-wrap:anywhere;text-decoration:underline;text-align:left;cursor:pointer}'
        'a[hidden]{display:none}nav{display:flex;flex-wrap:wrap;gap:1rem}select{font:inherit;padding:.5rem}'
        'form button[type=submit]{max-width:100%}</style>'
        f"<title>{package} · MorpheFlow</title><body><h1>{package}</h1>"
        '<form method="get"><input type="hidden" name="format" value="html">'
        '<label>Architecture <select name="arch"><option value="">Automatic</option>'
        f'{filters}</select></label> <button type="submit">Update feed</button></form>'
        f'<nav hidden aria-hidden="true">{arch_links}</nav>'
        '<button type="button" id="track-feed">Track updates</button>'
        '<p>Automatic selects the device architecture when imported. Select an architecture to pin its updates.</p>'
        f'<ul>{rows}</ul>'
        f'<script>const app={payload_json};app.url=new URL({feed_url},location.origin).href;'
        'document.getElementById("track-feed").onclick=()=>location.href="obtainium://app/"+encodeURIComponent(JSON.stringify(app));'
        '</script></body></html>',
        headers={"Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow"},
    )


_GMS_RELEASES = "https://github.com/MorpheApp/MicroG-RE/releases"
_gms_lock = Lock()
_gms_until = 0.0
_gms_release = {}


def _latest_microg():
    global _gms_until, _gms_release
    with _gms_lock:
        if monotonic() >= _gms_until:
            headers = {"Accept": "application/vnd.github+json"}
            token = os.getenv("GITHUB_TOKEN", "").strip()
            if token:
                headers["Authorization"] = "Bearer " + token
            try:
                response = requests.get(
                    "https://api.github.com/repos/MorpheApp/MicroG-RE/releases/latest",
                    headers=headers,
                    timeout=(3, 8),
                    allow_redirects=False,
                )
                response.raise_for_status()
                release = response.json()
                if not isinstance(release, dict) or not release.get("tag_name"):
                    raise ValueError("Invalid MicroG release")
                _gms_release = release
                _gms_until = monotonic() + 3600
            except (requests.RequestException, ValueError):
                # Keep the last known release and avoid repeated requests on 403.
                _gms_until = monotonic() + 300
        return _gms_release


def _microg_apk(release, arch):
    tag = release.get("tag_name", "")
    if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9._-]*", tag):
        return None
    base = "microg-" + tag.lstrip("v")
    names = {a.get("name") for a in release.get("assets", []) if isinstance(a, dict)}
    for name in (f"{base}-icon-{arch}.apk", f"{base}.apk"):
        if name in names and re.fullmatch(r"[a-zA-Z0-9._-]+", name):
            return f"{_GMS_RELEASES}/download/{tag}/{name}"
    return None


@router.api_route("/api/gmscore/latest", methods=["GET", "HEAD"])
def gms_info():
    release = _latest_microg()
    return {
        "name": release.get("name") or "MicroG-RE",
        "tag_name": release.get("tag_name") or "GitHub",
        "html_url": _GMS_RELEASES + "/latest",
        "download_url": "/api/gmscore/download",
    }


@router.api_route("/api/gmscore/download", methods=["GET", "HEAD"])
def gms_download():
    _, settings = config.load_config_raw()
    url = _microg_apk(_latest_microg(), settings.get("architecture", "universal"))
    return RedirectResponse(
        url or _GMS_RELEASES + "/latest", status_code=302, headers={"Cache-Control": "no-store"}
    )


@router.get("/api/target-architecture/{package}")
def target_architecture(package: str):
    _, settings = config.load_config_raw()
    return {
        "target_arch": preferences(config.DATA_DIR).get(package, settings.get("architecture", "universal"))
    }


class Source(BaseModel):
    package: str
    type: str = "auto"
    repo: str | None = None
    asset_pattern: str | None = None
    pattern: str | None = None
    url: str | None = None

    def settings(self):
        from urllib.parse import urlparse

        if not re.fullmatch(r"[a-zA-Z0-9_]+(?:\.[a-zA-Z0-9_]+)+", self.package):
            raise HTTPException(400, "Invalid Android package")
        if self.type not in {
            "auto",
            "google_play",
            "apkpure",
            "apkcombo",
            "uptodown",
            "aptoide",
            "apkmirror",
            "github",
            "direct",
        }:
            raise HTTPException(400, "Invalid source")
        result = {"type": self.type}
        if self.type == "github":
            if not re.fullmatch(r"[\w.-]+/[\w.-]+", self.repo or "") or ".." in self.repo:
                raise HTTPException(400, "Invalid GitHub repository")
            pattern = self.asset_pattern or self.pattern or r"\.apk$"
            try:
                re.compile(pattern)
            except re.error:
                raise HTTPException(400, "Invalid asset pattern")
            result.update(repo=self.repo, asset_pattern=pattern)
        if self.type == "direct":
            host = urlparse(self.url or "")
            allowed = {name.strip() for name in os.getenv("MORPHE_DIRECT_HOSTS", "").lower().split(",")}
            if (
                host.scheme != "https"
                or not host.hostname
                or host.hostname not in allowed
                or host.username
                or host.port not in (443, None)
            ):
                raise HTTPException(400, "Direct download host must be listed in MORPHE_DIRECT_HOSTS")
            result["url"] = self.url
        return result


@router.post("/api/app_sources/{package}")
def set_source(package: str, body: Source):
    if package != body.package:
        raise HTTPException(400, "Source package mismatch")
    settings = body.settings()
    with lock:
        sources = config.load_sources()
        if body.type == "auto":
            sources.pop(package, None)
        else:
            sources[package] = settings
        tmp = config.SOURCES_PATH.with_suffix(".tmp")
        with tmp.open("w", encoding="utf-8") as file:
            config.get_yaml_instance().dump(sources, file)
        tmp.replace(config.SOURCES_PATH)
    return {"source": settings}


@router.post("/api/source/probe")
def probe_source(body: Source):
    from scripts import apkpure_fetcher as fetcher

    settings = body.settings()
    pkg = body.package
    arch = target_architecture(pkg)["target_arch"]
    try:
        if body.type == "github":
            link, version = fetcher.make_github_dl_link(
                pkg, "0.0.0", settings["repo"], settings["asset_pattern"], arch, None
            )
            version = version if link else None
        elif body.type == "direct":
            with requests.head(settings["url"], timeout=8, allow_redirects=False) as response:
                version = "HTTPS" if response.status_code == 200 else None
        elif body.type == "apkmirror":
            version = "Package found" if fetcher.query_apkmirror_app_exists(pkg) else None
        elif body.type == "auto":
            version = fetcher.get_latest_version(pkg, arch, config.SOURCES_PATH).get("version")
        else:
            probe = getattr(fetcher, "_probe_" + body.type + "_latest")
            version = (probe(pkg, arch, False, 25) or {}).get("version")
    except Exception as exc:
        logger.info("Probe failed for %s (%s)", pkg, type(exc).__name__)
        version = None
    if not version:
        return {"ok": False, "error": "Source unavailable or no matching version"}
    return {"ok": True, "status_text": f"{body.type} · {version}"}


class DirectSource(BaseModel):
    package: str
    base_apk_url: str | None = None


@router.post("/api/config/app/base-apk")
@router.post("/api/config/app/update")
def update_base_url(body: DirectSource):
    return set_source(
        body.package,
        Source(package=body.package, type="direct" if body.base_apk_url else "auto", url=body.base_apk_url),
    )
