"""Build ABI variants in isolation and publish one primary result per version."""

import copy
import io
import json
import logging
import shutil
import tempfile
from pathlib import Path
from threading import Lock
from typing import NamedTuple
from zipfile import BadZipFile, ZipFile

ARM = ("arm64-v8a", "armeabi-v7a")
TARGETS = ("universal", *ARM)
log = logging.getLogger("architecture")
registry_lock = Lock()


class PatchResult(NamedTuple):
    package_name: str
    version_name: str
    repos: set[str]
    strat: int
    attempt: int
    options_to_use: Path
    output: Path
    result_dset: Path
    patch_version: str | None


def preferences(data: Path) -> dict[str, str]:
    path = data / "target_architectures.json"
    return json.loads(path.read_text(encoding="utf-8")) if path.is_file() else {}


def save_target(data, pkg, arch):
    targets = preferences(data)
    targets[pkg] = arch
    path = data / "target_architectures.json"
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(targets, indent=2), encoding="utf-8")
    tmp.replace(path)


def native_abis(archive):
    return {
        name.split("/")[1]
        for name in archive.namelist()
        if name.startswith("lib/") and name.count("/") == 2 and name.endswith(".so")
    }


def compatible(path, arch):
    try:
        with ZipFile(path) as apk:
            names = apk.namelist()
            abis = native_abis(apk)
            if "AndroidManifest.xml" not in names:
                splits = [n for n in names if n.endswith(".apk")]
                if not splits:
                    return False
                for name in splits:
                    with ZipFile(io.BytesIO(apk.read(name))) as split:
                        abis.update(native_abis(split))
        return not abis or (set(ARM) <= abis if arch == "universal" else arch in abis)
    except (OSError, BadZipFile):
        return False


def build_variants(upstream, targets, pkg, details, downloader, morphe, enabled, patched, striplibs, force):
    target = targets.get(pkg, morphe.arch)
    if (
        Path(pkg).name != pkg
        or pkg in ("", ".", "..")
        or any(Path(v).name != v or v in ("", ".", "..") for v, _ in details["target_versions"])
    ):
        raise ValueError("Invalid package or version")
    if target not in TARGETS:
        return upstream(pkg, details, downloader, morphe, enabled, patched, striplibs, force)
    with tempfile.TemporaryDirectory(dir=patched.parent, prefix=".mf-variants-") as work:
        return _build_targets(upstream, target, pkg, details, downloader, morphe, enabled,
                              patched, striplibs, force, Path(work))


def _build_targets(upstream, target, pkg, details, downloader, morphe, enabled,
                   patched, striplibs, force, variant_cache):
    winner = None
    attempts = []
    # If a previously distributed ABI cannot be rebuilt this time, keep it
    # pending until a subsequent scheduled run succeeds (or universal succeeds).
    previous_abis = {abi for abi in ARM if any(
        p.is_file() for p in (patched / pkg).glob(f"*/**/*_patched_{abi}.apk")
    )} if target == "universal" else set()
    pending_abis = set(previous_abis)
    for arch in TARGETS if target == "universal" else (target,):
        log.info("[*] %s | Target architecture: %s", pkg, arch)
        try:
            with tempfile.TemporaryDirectory(dir=patched.parent, prefix=".mf-build-") as work:
                root = Path(work)
                dl, worker = copy.copy(downloader), copy.copy(morphe)
                dl.variant_cache = variant_cache
                worker.arch = dl.architecture = arch
                worker.patched_dir = root / "patched"
                worker.original_dir = dl.org_path = root / "original"
                src = downloader.org_path / pkg
                staged = dl.org_path / pkg
                staged.mkdir(parents=True)
                for apk in src.glob("*.apk"):
                    shutil.copy2(apk, staged / apk.name)
                for version, _ in details["target_versions"]:
                    folder = src / version
                    caches = (variant_cache / version / arch, folder / arch, folder / "universal", folder)
                    for cache in dict.fromkeys(caches):
                        cached = next((p for p in cache.glob("*.*apk") if compatible(p, arch)), None)
                        if cached:
                            (staged / version).mkdir(exist_ok=True)
                            shutil.copy2(cached, staged / version / cached.name)
                            break

                worker.language_downloader = dl
                worker.pending_result = None
                worker.cache_root = downloader.org_path
                result = upstream(
                    pkg,
                    dict(details),
                    dl,
                    worker,
                    enabled,
                    worker.patched_dir,
                    arch in ARM and (target == "universal" or striplibs),
                    force,
                )
                attempts.extend(dict(info, arch=arch) for info in result[2])
                if not result[0]:
                    continue
                if not worker.pending_result or not compatible(result[1], arch):
                    raise ValueError("Invalid output APK or incompatible native libraries")
                metadata = worker.pending_result
                dest = patched / pkg / metadata.version_name
                if winner is not None:
                    dest = dest / "variants"
                dest.mkdir(parents=True, exist_ok=True)
                output = dest / (metadata.output.stem + "_" + arch + ".apk")
                report = dest / ("result.json" if winner is None else "result_" + arch + ".json")
                metadata.output.replace(output)
                if metadata.result_dset.is_file():
                    metadata.result_dset.replace(report)
                metadata = metadata._replace(output=output, result_dset=report)
                if arch == "universal":
                    pending_abis.clear()
                else:
                    pending_abis.discard(arch)
                if winner is None:
                    worker.pending_variant_rebuilds = sorted(pending_abis)
                    with registry_lock:
                        worker.write_patched_json(*metadata)
                    winner = (True, output, attempts, *result[3:])
                elif previous_abis:
                    with registry_lock:
                        worker.update_pending_variant_rebuilds(pkg, winner[1].parent.name, pending_abis)
                log.info("[✓] %s saved: %s", arch, output)
                if arch == "universal":
                    break
        except Exception as exc:
            log.exception("[!] %s (%s) failed", pkg, arch)
            attempts.append(dict(stage="Build", arch=arch, reason=str(exc)))
    return winner or (False, None, attempts, None, None, None)
