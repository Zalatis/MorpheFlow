"""Verified, versioned Morphe Desktop cache shared by the server and CLI."""

import hashlib
import logging
import os
import re
import subprocess
import zipfile
from pathlib import Path
from tempfile import NamedTemporaryFile

import requests

log = logging.getLogger(__name__)
PROJECT = "MorpheApp/morphe-desktop"
API = f"https://api.github.com/repos/{PROJECT}/releases/latest"
BASE = "2.7.0"
BASE_HASH = "7d6a28a58bd772f80646f6c4aa3bf5fae7836ded0702705750a5bd5d6144b583"
MAX_BYTES = 256 * 1024 * 1024


def requires_modern_cli(bundle: Path) -> bool:
    """Patcher 2.x bundles can reference classes absent from Desktop 1.x."""
    if bundle.parent.name.lower() == "morpheapp-morphe-patches":
        return True
    try:
        with zipfile.ZipFile(bundle) as archive, archive.open("META-INF/MANIFEST.MF") as manifest:
            match = re.search(rb"(?im)^Patcher-Version:[ \t]*v?(\d+)\.", manifest.read(65536))
            return bool(match and int(match[1]) >= 2)
    except (OSError, KeyError, zipfile.BadZipFile):
        return False


def version(value):
    return tuple(map(int, value.split(".")))


def checksum(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def current(root):
    cache = root / "tools/morpheflow-data/desktop"
    candidates = []
    for path in cache.glob("*.jar"):
        match = re.fullmatch(r"(\d+\.\d+\.\d+)-([a-f0-9]{64})\.jar", path.name)
        if match and version(match[1]) >= version(BASE) and checksum(path) == match[2]:
            candidates.append((version(match[1]), path))
    if candidates:
        return max(candidates)
    bundled = root / f"tools/morphe-desktop-{BASE}-all.jar"
    if bundled.is_file() and checksum(bundled) == BASE_HASH:
        return version(BASE), bundled
    return (0,), root / "tools/morphe.jar"


def refresh(root: Path):
    """Use a stable official release only after integrity and Java startup checks."""
    installed, previous = current(root)
    if os.getenv("MORPHE_AUTO_UPDATE", "true").lower() in {"0", "false", "no"}:
        return previous
    tmp = None
    try:
        headers = {"Accept": "application/vnd.github+json"}
        if token := os.getenv("GITHUB_TOKEN"):
            headers["Authorization"] = f"Bearer {token}"
        meta = requests.get(API, headers=headers, allow_redirects=False, timeout=(5, 12))
        meta.raise_for_status()
        release = meta.json()
        tag = release["tag_name"]
        if release.get("draft") or release.get("prerelease") or not re.fullmatch(r"v\d+\.\d+\.\d+", tag):
            return previous
        number = tag[1:]
        if version(number) < version(BASE) or version(number) <= installed:
            return previous
        name = f"morphe-desktop-{number}-all.jar"
        asset = next(a for a in release["assets"] if a["name"] == name)
        digest = asset.get("digest") or ""
        if not re.fullmatch("sha256:[a-f0-9]{64}", digest):
            raise ValueError("Missing GitHub SHA-256")
        cache = root / "tools/morpheflow-data/desktop"
        cache.mkdir(parents=True, exist_ok=True)
        url = f"https://github.com/{PROJECT}/releases/download/{tag}/{name}"
        with requests.get(url, stream=True, timeout=(5, 60)) as response:
            response.raise_for_status()
            with NamedTemporaryFile(dir=cache, suffix=".part", delete=False) as out:
                tmp = Path(out.name)
                for chunk in response.iter_content(262144):
                    if out.tell() + len(chunk) > MAX_BYTES:
                        raise ValueError("Oversized desktop release")
                    out.write(chunk)
        actual = checksum(tmp)
        if "sha256:" + actual != digest:
            raise ValueError("Desktop checksum mismatch")
        subprocess.run(["java", "-jar", str(tmp), "-V"], timeout=30, check=True, capture_output=True)
        dest = cache / f"{number}-{actual}.jar"
        tmp.replace(dest)
        log.info("Updated Morphe Desktop to %s", tag)
        return dest
    except (
        OSError,
        requests.RequestException,
        ValueError,
        TypeError,
        KeyError,
        StopIteration,
        subprocess.SubprocessError,
    ) as exc:
        log.warning("Desktop update failed (%s), keeping %s", type(exc).__name__, previous.name)
        return previous
    finally:
        if tmp:
            tmp.unlink(missing_ok=True)
