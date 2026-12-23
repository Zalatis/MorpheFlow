"""Recover missing Android language splits from a matching cached XAPK."""

import hashlib
import io
import json
import logging
import re
import shutil
import tempfile
from pathlib import Path
from zipfile import ZipFile

from pyaxmlparser import APK

log = logging.getLogger(__name__)
LANGUAGE = re.compile(r"config\.([a-z]{2})(?:[_-]r[A-Z]{2})?\.apk")


def _identity(data):
    apk = APK(data, raw=True)
    return (apk.package, apk.version_code, apk.get_android_manifest_xml().get("split"),
            {cert.dump() for cert in apk.get_certificates()})


def _language_split(data, name, package, code, signers):
    with ZipFile(io.BytesIO(data)) as split:
        files = split.namelist()
        if "resources.arsc" not in files or any(
            not n.startswith(("res/", "META-INF/")) and
            n not in ("AndroidManifest.xml", "resources.arsc", "stamp-cert-sha256")
            for n in files
        ):
            return False
    return _identity(data) == (package, code, name[:-4], signers)


def enrich_xapk(target: Path, donors, package: str):
    """Modify only a staged copy. Preserve the target's ABI, density and base."""
    base = package + ".apk"
    additions = {}
    with ZipFile(target) as source:
        if base not in source.namelist() or "manifest.json" not in source.namelist():
            return []
        manifest = json.loads(source.read("manifest.json"))
        if not isinstance(manifest.get("split_apks"), list):
            return []
        fingerprint = None
        for donor in donors:
            if donor == target or not donor.is_file():
                continue
            try:
                with ZipFile(donor) as other:
                    missing = sorted(n for n in set(other.namelist()) - set(source.namelist())
                                     if LANGUAGE.fullmatch(n) and n not in additions)
                    if not missing or base not in other.namelist():
                        continue
                    if fingerprint is None:
                        data = source.read(base)
                        pkg, code, split, signers = _identity(data)
                        if pkg != package or split or not signers or not code:
                            return []
                        fingerprint = hashlib.sha256(data).digest()
                        del data
                    with other.open(base) as stream:
                        if hashlib.file_digest(stream, "sha256").digest() != fingerprint:
                            continue
                    for name in missing:
                        if other.getinfo(name).file_size > 32 * 1024 * 1024:
                            continue
                        data = other.read(name)
                        if _language_split(data, name, package, code, signers):
                            additions[name] = data
            except Exception as exc:
                log.warning("Ignoring unreadable language source %s: %s", donor.name, type(exc).__name__)
        if not additions:
            return []
        for name in additions:
            manifest["split_apks"].append({"file": name, "id": name[:-4]})
            manifest.setdefault("split_configs", []).append(name[:-4])
        manifest["total_size"] = sum(i.file_size for i in source.infolist() if i.filename.endswith(".apk")) + sum(map(len, additions.values()))
        with tempfile.TemporaryDirectory(dir=target.parent) as tmp:
            output = Path(tmp) / target.name
            with ZipFile(output, "w") as merged:
                for info in source.infolist():
                    if info.filename != "manifest.json":
                        with source.open(info) as src, merged.open(info.filename, "w") as dst:
                            shutil.copyfileobj(src, dst)
                for name, data in additions.items():
                    merged.writestr(name, data)
                merged.writestr("manifest.json", json.dumps(manifest, ensure_ascii=False))
            output.replace(target)
    return sorted(additions)


def recover_languages(target, package, version, downloader, original_root):
    """Use cached sibling splits first, including verified universal fallbacks."""
    import copy
    from architecture import ARM

    if target.suffix != ".xapk" or downloader.architecture not in ARM:
        return
    try:
        with ZipFile(target) as archive:
            names = archive.namelist()
            if "manifest.json" not in names or not any(LANGUAGE.fullmatch(n) for n in names):
                return
        sibling = next(abi for abi in ARM if abi != downloader.architecture)
        cached = original_root / package / version / sibling
        reserved = downloader.variant_cache / version / sibling
        donors = [*cached.glob("*.xapk"), *reserved.glob("*.xapk")]
        # When only English was delivered, try the other ABI before patching
        # the first one. Reuse its download later in the regular ARM fallback.
        if not donors and {n for n in names if LANGUAGE.fullmatch(n)} == {"config.en.apk"}:
            with tempfile.TemporaryDirectory(dir=downloader.variant_cache) as tmp:
                probe = copy.copy(downloader)
                probe.org_path = Path(tmp)
                probe.architecture = sibling
                ok, _ = probe.download_package_main(package, version)
                if ok:
                    from architecture import compatible
                    for apk in (probe.org_path / package / version).glob("*.xapk"):
                        if compatible(apk, sibling):
                            reserved.mkdir(parents=True, exist_ok=True)
                            donors.append(apk.replace(reserved / apk.name))
                            break
        added = enrich_xapk(target, donors, package) if donors else []
        if added:
            log.info("Recovered language splits for %s (%s): %s", package, downloader.architecture, ", ".join(added))
        elif "config.en.apk" in names and "config.fr.apk" not in names:
            log.warning("No matching French split found for %s (%s)", package, downloader.architecture)
    except Exception as exc:
        log.warning("Keeping original XAPK for %s: language recovery failed (%s)", package, type(exc).__name__)
