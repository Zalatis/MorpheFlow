from pathlib import Path
import yaml
import os
import re
from architecture import build_variants, preferences, TARGETS
from downloader import Downloader
from morphe import Morphe
from dotenv import load_dotenv
from logger import logger_init, remove_log
import dispatcher
import time
import sys
import apkpure_fetcher
import logging
import itertools
import shutil
import json
import concurrent.futures
from pyaxmlparser import APK

logger = logging.getLogger(__name__)

def main(project_root: Path, conf: dict) -> None:
    start_time = time.perf_counter()
    patch_success = {}
    patch_failures = {}
    init_completed = False

    interrupted = False
    try:
        original_dir, patched_dir, architecture, striplibs, detailed_app_list, repo_details, low_spec_mode, max_original_packages, max_patched_packages = init(project_root, conf)
        init_completed = True
        force = False

        raw_target = os.getenv("TARGET_PACKAGE") or (sys.argv[1] if len(sys.argv) > 1 and not sys.argv[1].startswith("-") else None)
        target_pkgs = [p.strip() for p in raw_target.split(",") if p.strip()] if raw_target and raw_target.strip() else []

        if target_pkgs:
            force = True
            matched = {p: detailed_app_list[p] for p in target_pkgs if p in detailed_app_list}
            if matched:
                all_target_repos = set()
                for p_info in matched.values():
                    all_target_repos.update(p_info.get('repos', []))
                detailed_app_list = matched
                repo_details = {r: details for r, details in repo_details.items() if r in all_target_repos}
            else:
                raise ValueError("No requested package is configured and enabled")
        
        morphe = Morphe(project_root, original_dir, patched_dir, architecture, detailed_app_list, repo_details, low_spec_mode, force)
        downlader = Downloader(original_dir, architecture, project_root)
        
        result = morphe.package_req_main()

        if not result:
            return

        package_version_req, enabled_patches = result
        sources = project_root / "tools" / "morpheflow-data" / "app_sources.yaml"
        if not sources.is_file():
            sources = project_root / "tools" / "automorph-data" / "app_sources.yaml"
        targets = preferences(morphe.data_dir)
        for app in conf.get("packages") or []:
            target = (app.get("options") or {}).get("target_arch")
            if target in TARGETS:
                targets.setdefault(app.get("package") or app.get("package_name"), target)
        for pkg, failed in morphe.listing_failures.items():
            patch_failures[pkg] = {
                "target_versions": [], "arch": targets.get(pkg, architecture),
                "scanned_repos": failed, "applied_repos": [], "attempts": [],
            }
        patched_registry = load_patched_json(morphe.state_dir / "patched.json") or {}
        download_list = check_patched_version(package_version_req, patched_dir, architecture, sources, force, targets,
                                              listing_failed=bool(patch_failures),
                                              patch_inputs=morphe.patch_inputs_by_app, patched_registry=patched_registry)

        download_list = {k: v for k, v in download_list.items() if k in detailed_app_list}

        def _execute_single_package(package_name, details):
            scanned_repos = detailed_app_list.get(package_name, {}).get('repos', [])
            try:
                res, dest, attempt_details, applied_repos, run, winning_attempt = build_variants(
                    patch_piepline, targets, package_name, details, downlader, morphe, enabled_patches, patched_dir, striplibs,
                    force or details.get("rebuild", False)
                )
                return package_name, res, dest, attempt_details, applied_repos, run, winning_attempt, scanned_repos
            except Exception as e:
                logger.error(f"[!] Thread error processing {package_name}: {type(e).__name__}: {e}")
                return package_name, False, None, [], None, None, None, scanned_repos

        if len(download_list) > 1 and not low_spec_mode:
            workers = min(3, len(download_list))
            logger.info(f"[*] Starting parallel patching across {len(download_list)} packages with {workers} concurrent workers...")
            with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as executor:
                futures = [
                    executor.submit(_execute_single_package, pkg, details)
                    for pkg, details in download_list.items()
                ]
                for fut in concurrent.futures.as_completed(futures):
                    package_name, result, dest, attempt_details, applied_repos, run, winning_attempt, scanned_repos = fut.result()
                    resolved_applied = list(applied_repos) if applied_repos else list(scanned_repos)
                    if not result:
                        logger.warning(f"[✗] Skipping {package_name}: patching could not be completed.")
                        patch_failures[package_name] = {
                            'target_versions': download_list[package_name].get('target_versions', []),
                            'arch': architecture,
                            'scanned_repos': scanned_repos,
                            'applied_repos': resolved_applied,
                            'attempts': attempt_details
                        }
                    else:
                        patch_success[package_name] = {
                            'dest': dest,
                            'arch': architecture,
                            'scanned_repos': scanned_repos,
                            'applied_repos': resolved_applied,
                            'strategy': run,
                            'attempt': winning_attempt,
                            'attempts': attempt_details
                        }
        else:
            for package_name, details in download_list.items():
                package_name, result, dest, attempt_details, applied_repos, run, winning_attempt, scanned_repos = _execute_single_package(package_name, details)
                resolved_applied = list(applied_repos) if applied_repos else list(scanned_repos)
                if not result:
                    logger.warning(f"[✗] Skipping {package_name}: patching could not be completed.")
                    patch_failures[package_name] = {
                        'target_versions': details.get('target_versions', []),
                        'arch': architecture,
                        'scanned_repos': scanned_repos,
                        'applied_repos': resolved_applied,
                        'attempts': attempt_details
                    }
                    continue

                patch_success[package_name] = {
                    'dest': dest,
                    'arch': architecture,
                    'scanned_repos': scanned_repos,
                    'applied_repos': resolved_applied,
                    'strategy': run,
                    'attempt': winning_attempt,
                    'attempts': attempt_details
                }

            # clear_old_packages(package_name, max_original_packages, original_dir / package_name, "unpatched", project_root)
            # clear_old_packages(package_name, max_patched_packages, patched_dir / package_name, "patched", project_root)
    
    except KeyboardInterrupt:
        interrupted = True
        logger.critical("\n[!] Execution cancelled by user (SIGINT).")
        sys.exit(130)
    finally:
        if init_completed and not interrupted:
            duration_seconds = time.perf_counter() - start_time

            clear_old_packages(max_original_packages, max_patched_packages, project_root, original_dir, patched_dir)

            dispatcher.main(
                patch_success,
                patch_failures,
                duration=duration_seconds,
                dry_run=False,
                project_root=project_root,
                build_flags={"striplibs": striplibs, "architecture": architecture, "low_spec_mode": low_spec_mode},
            )

def init(project_root: Path, conf: dict) -> tuple:
    original_dir, patched_dir = make_paths(project_root, conf)
    check_env(project_root)
    architecture, striplibs, detailed_app_list, repo_details, low_spec_mode, max_original_packages, max_patched_packages = parse_yaml(conf)
    return original_dir, patched_dir, architecture, striplibs, detailed_app_list, repo_details, low_spec_mode, max_original_packages, max_patched_packages
    
def make_paths(project_root: Path, conf: dict) -> tuple[Path, Path]:

    def resolve_path(raw_path: Path) -> Path:
        if raw_path.is_absolute():
            return raw_path
        return (project_root / raw_path).resolve()

    original_dir = resolve_path(Path(conf.get("unpatched_app_location", "apps/original")))
    patched_dir = resolve_path(Path(conf.get("patched_app_location", "apps/patched")))
    
    for dir in [original_dir, patched_dir]:
        dir.mkdir(parents=True, exist_ok=True)

    return original_dir, patched_dir

def check_env(project_root: Path):
    try:
        env_file = project_root / ".env"

        if env_file.exists():
            load_dotenv(dotenv_path=env_file)
        else:
            load_dotenv()

    except PermissionError as e:
        logger.error(f"PermissionError loading .env: {e}")
    except Exception as e:
        logger.error(f"Failed to load environment file: {e}")


def parse_yaml(conf: dict) -> tuple: 
    low_spec_mode = conf.get("low_spec_mode", False)
    architecture = conf.get("architecture", "universal")
    striplibs = conf.get("striplibs", False)
    max_original_packages = conf.get('max_original_packages')
    max_patched_packages = conf.get('max_patched_packages')

    detailed_app_list = {}
    repo_details = {}

    for package in conf.get("packages") or []:

        if not package or package.get("enabled") is False:
            continue

        aliase_map = {}
        package_name = package.get('package') or package.get('package_name')
        if not package_name:
            continue
        repos = package.get('repos') or ['https://github.com/MorpheApp/morphe-patches']

        patch_aliases = package.get('patch_aliases') or []

        for aliase in patch_aliases:
            if not aliase:
                continue
            aliase_name = aliase.get('name')
            aliases = aliase.get('aliases') or []
            for al in aliases:
                if al:
                    aliase_map[al] = aliase_name

        for repo in repos:
            match = re.findall(r"https://(.+?).com/(.+?)/(.+)", repo)

            if not match:
                logger.warning(f"[!] Invalid GitHub or GitLab URL: {repo}")
                continue
            
            repo_type = match[0][0]
            owner = match[0][1]
            repo_name = match[0][2]
            repo_details[repo] = {'owner': owner, 'repo_name': repo_name, 'repo_type': repo_type}

        detailed_app_list.setdefault(package_name, {}).update({'repos': repos, 'patch_aliases': aliase_map}) 

    return architecture, striplibs, detailed_app_list, repo_details, low_spec_mode, max_original_packages, max_patched_packages

def check_patched_version(package_req: dict, patched: Path, arch: str, sources: Path, force: bool, targets=None, *,
                          listing_failed=False, patch_inputs=None, patched_registry=None):
    logger.debug(f"\npackage_req:\n{package_req}\n")
    needs_patching = {}

    for package_name, version_list in package_req.items():
        patched_package_path = patched / package_name
        first_it = True

        target_versions_set = set()
        rebuild = False
        current_inputs = (patch_inputs or {}).get(package_name)
        registry = (patched_registry or {}).get(package_name) or {}

        def has_current_inputs(version, existing):
            # Legacy records cannot prove which versions of all bundles were
            # used, so migrate them with a one-time rebuild. Never consider an
            # unrelated or orphaned APK to be the successful recorded build.
            if current_inputs is None:
                return True
            entry = registry.get(version) or {}
            filename = entry.get("filename") or Path(entry.get("location") or "").name
            return (entry.get("patch_inputs") == current_inputs
                    and not entry.get("pending_abis")
                    and any(apk.name == filename for apk in existing))

        # Check for staged custom base APK in apps/original/<package_name>/
        orig_pkg_dir = patched.parent / "original" / package_name
        if orig_pkg_dir.is_dir():
            staged_apks = [f for f in orig_pkg_dir.glob("*.apk") if f.is_file() and f.parent == orig_pkg_dir]
            for s_apk in staged_apks:
                try:
                    s_ver = APK(s_apk).version_name
                    if s_ver:
                        logger.info(f" ├── [✓] Found staged custom base APK for {package_name}: v{s_ver} ({s_apk.name})")
                        patched_custom_dir = patched_package_path / s_ver
                        existing_patched = [f for f in patched_custom_dir.glob("*.apk") if f.is_file()] if patched_custom_dir.is_dir() else []
                        if not existing_patched or force or not has_current_inputs(s_ver, existing_patched):
                            target_versions_set.add((s_ver, True))
                            rebuild = rebuild or bool(existing_patched)
                            first_it = False
                        break
                except Exception as e:
                    logger.debug(f"Could not read staged APK {s_apk}: {e}")
        for version in version_list:
            version_tup = version, False

            logger.info(f"\n[*] {package_name} | v{version}")

            if version is None or str(version).strip().lower() in ("0.0.0", "any", "latest", "any / latest"):
                logger.info(f" ├── [!] No version requirement for {package_name}. Looking for most up-to-date version for download...")
                target = (targets or {}).get(package_name, arch)
                version_dict = {"version": None}
                for abi in TARGETS if target == "universal" else (target,):
                    try:
                        version_dict = apkpure_fetcher.get_latest_version(package_name, abi, sources)
                        if version_dict.get("version"):
                            break
                    except Exception:
                        logger.exception("Could not resolve %s (%s)", package_name, abi)
                version = version_dict['version']
                version_tup = version_dict['version'], True

            if not version:
                logger.warning(f" └── [!] Could not resolve version for {package_name}. Skipping...")
                continue

            if force:
                logger.info(" └── Forced via MorpheFlow console. Added to needs patching list.")
                target_versions_set.add(version_tup)
                first_it = False
                continue

            patched_version_path = patched_package_path / version
            
            if not patched_version_path.is_dir():
                logger.info(" └── Version directory does not exist. Added to needs patching list.")
                target_versions_set.add(version_tup)
                first_it = False
                continue
        
            logger.info(" ├── Version directory exists. Checking for apk...")

            existing_apks = [f for f in patched_version_path.glob("*.apk") if f.is_file()]
            if existing_apks:
                if not has_current_inputs(version, existing_apks):
                    logger.info(" └── [!] Patch inputs changed, are unrecorded, or an ABI is pending for %s v%s; rebuilding.", package_name, version)
                    target_versions_set.add(version_tup)
                    first_it = False
                    rebuild = True
                    continue
                filename = existing_apks[0].name
                if first_it:
                    logger.info(f" └── [✓] {filename} latest version {version} already patched. Skipping package...")
                    target_versions_set.clear()
                    break

                logger.info(f" └── [✓] {filename} already exists - not proceeding with patch.")
                first_it = False
                continue

            logger.info(f" └── No APK found for version {version}. Added to needs patching list.")
            target_versions_set.add(version_tup)

        if target_versions_set:
            # Preserve the CLI's version order (e.g. 21.10 before 21.9).
            priority = {value: index for index, value in enumerate(version_list)}
            ordered = sorted(target_versions_set, key=lambda v: (priority.get(v[0], len(priority)), not v[1]))
            needs_patching[package_name] = {'target_versions': ordered, 'patch_attempt': 0, 'rebuild': rebuild}


    logger.info("\n[*] SUMMARY: Packages in download list:")
    if needs_patching:
        for pkg, needs_patching_details in needs_patching.items():
            for i, (version, _) in enumerate(needs_patching_details['target_versions']):
                if i == 0:
                    logger.info(f" └── '{pkg}' 'v{version}'")
                else:
                    logger.info(f"       └── 'Backup no. {i}:' 'v{version}'")
    elif listing_failed:
        logger.error(" └── [✗] Nothing queued. Patch discovery failed.")
    else:
        logger.info(" └── [✓] None! All packages are up to date.")

    return needs_patching

def patch_piepline(package_name, details, downloader, morphe, enabled_patches, patched_dir, striplibs: bool, force: bool) -> tuple[bool, Path | None, list[dict], set | None, int | None, int | None]:
    targets = details['target_versions']
    patch_attempt = details.get('patch_attempt', 0)
    attempt_details = []
    failed_downloads = set()

    while patch_attempt < (len(targets) * 2):
        if patch_attempt < len(targets):
            run = 1
            target_tuple = targets[patch_attempt]
            target_version = target_tuple[0]
        else:
            run = 2
            target_tuple = targets[(patch_attempt - len(targets))]
            target_version = target_tuple[0]

            if len(failed_downloads) == len(targets):
                break
            if target_version in failed_downloads:
                patch_attempt += 1
                continue

        ver_dir = patched_dir / package_name / target_version
        existing_apks = [f for f in ver_dir.glob("*.apk") if f.is_file()] if ver_dir.is_dir() else []
        patched_package = existing_apks[0] if existing_apks else None

        if patched_package and patched_package.is_file() and not force:
            logger.info(f" └── [✓] {package_name} v{target_version} is already patched: {patched_package.name}")
            return True, patched_package, attempt_details, None, None, None 

        patch_list, dl_reason = downloader.download_package_main(package_name, target_version)

        if not patch_list:
            logger.warning(f" └── [!] Base APK download/verification failed for v{target_version}.")
            failed_downloads.add(target_version)
            attempt_details.append({"version": target_version, "run": run, "stage": "Download / Verification", "reason": dl_reason or f"Base APK download/verification failed for v{target_version}"})
            patch_attempt += 1
            continue

        try:
            repos, options_to_use = morphe.check_options_to_use(package_name, target_version, target_tuple[1], enabled_patches, run)

        except ValueError as e:
            logger.error(f" └── [!] Options resolution failed ({e}). Trying backup version...")
            attempt_details.append({'version': target_version, 'run': run, 'stage': "Options Resolution", 'reason': f"Options resolution failed ({e})"})
            patch_attempt += 1
            continue

        result, dest, patch_reason = morphe.patch(package_name, target_version, repos, options_to_use, run, patch_attempt, striplibs)
        
        if result:
            winning_attempt = (patch_attempt + 1) if run == 1 else (patch_attempt - len(targets) + 1)
            return True, dest, attempt_details, repos, run, winning_attempt

        attempt_details.append({'version': target_version, 'run': run, 'stage': "Morphe Patching", 'reason': patch_reason or ("Incompatible bytecode" if run == 1 else "Fallback patch failure")})

        if run == 1:
            if dest == "one_repo" and len(targets) == 1:
                logger.warning(f"\n[✗] Only attempt failed for {package_name} when attempting all enabled patches. No other versions to try.")
                return False, None, attempt_details, None, None, None
            
            if patch_attempt < len(targets) - 1:
                logger.info(f" └── [!] Patch failed on v{target_version} with all enabled patches attempted. Falling back to next version...")
            else:
                logger.info(f" └── [!] Patch failed on v{target_version} with all enabled patches attempted. No more versions to try.")
                logger.info(f"      └── Will attempt to patch {targets[0]} with only version compatible patches enabled...")

        else:
            if patch_attempt < (len(targets) * 2) - 1:
                logger.info(f" └── [!] Patch failed on v{target_version} with version specific patches selected. Falling back to next version...")
 
        patch_attempt += 1

    logger.warning(f"\n[✗] All attempts failed for {package_name} when attempting to patch.")
    return False, None, attempt_details, None, None, None

def clear_old_packages(max_original_packages: int, max_patched_packages:int, project_root: Path, original_dir: Path, patched_dir: Path) -> None:
    if not max_original_packages and not max_patched_packages:
        return
    
    patched_json = project_root / "tools" / "morpheflow-data" / "state" / "patched.json"
    if not patched_json.is_file() and (project_root / "tools" / "automorph-data" / "state" / "patched.json").is_file():
        patched_json = project_root / "tools" / "automorph-data" / "state" / "patched.json"
    json_results = None
    json_results = load_patched_json(patched_json)

    if not json_results:
        return

    for package_name in json_results:
        logger.info(f"\n[*] {max_original_packages} unpatched and {max_patched_packages} package(s) allowed on disk. Checking for {package_name}...")
        details = {'patched': {'directory': patched_dir / package_name, 'max_packages': max_patched_packages}, 'original': {'directory': original_dir / package_name, 'max_packages': max_original_packages}}

        for key, values in details.items():
            if not values['max_packages']:
                continue

            directory = values['directory']
            if not directory.is_dir():
                continue

            version_folders = [d for d in directory.iterdir() if d.is_dir()]

            used_folders = [
            folder for folder in version_folders 
            if any(itertools.chain(folder.glob("*.xapk"), folder.rglob("*.apk")))
            ]

            if key == 'patched':
                check_patched_json(package_name, used_folders, json_results, patched_json)

            check_packages(package_name, values['max_packages'], key, version_folders, used_folders, patched_json, json_results)

def check_packages(package_name: str, max_packages: int, id: str, version_folders: list, used_folders: list, patched_json: Path, json_results: dict) -> None:
    if len(version_folders) <= max_packages:
        logger.info(f" └── [✓] {len(version_folders)} {id} package(s) found. No deletions required.")
        return

    if len(used_folders) <= max_packages:
        logger.info(f" └── [✓] {len(used_folders)} {id} package(s) found. No deletions required.")
        return

    used_folders.sort(key=lambda folder: tuple(int(d) for d in folder.name.split('.') if d.isdigit()))
    remove_from_json = []

    while len(used_folders) > max_packages:
        count = len(used_folders)
        oldest_package = used_folders.pop(0)
        branch = " └── " if len(used_folders) == max_packages else " ├── "
        logger.info(f"{branch}[!] {count} {id} packages found, removing the oldest: v{oldest_package.name.lstrip('v')}")
        shutil.rmtree(oldest_package)
        if id == 'patched':
            remove_from_json.append(oldest_package.name)

    if id == 'patched' and remove_from_json:
        if not json_results:
            json_results = load_patched_json(patched_json)

        if json_results:
            rm_from_patched_json(remove_from_json, package_name, json_results, patched_json)

def check_patched_json(package_name: str, used_folders: list, json_results: dict, patched_json: Path) -> None:
    versions = json_results.get(package_name)
    if versions:
        used_versions = [x.name for x in used_folders]
        remove_from_json = [version for version in versions if version not in used_versions]
        
        if remove_from_json:
            rm_from_patched_json(remove_from_json, package_name, json_results, patched_json)

def rm_from_patched_json(version_names: list, package_name: str, json_results: dict, patched_json: Path) -> None:
    package_data = json_results.get(package_name)

    if not isinstance(package_data, dict):
        logger.warning(f"Package '{package_name}' not found or invalid format.")
        return

    to_remove = False

    for version_name in version_names:
        if package_data.pop(version_name, None) is not None:
            to_remove = True

    if to_remove:
        if not package_data:
            json_results.pop(package_name, None)

        with open(patched_json, "w", encoding="utf-8") as f:
            json.dump(json_results, f, indent=2)

def load_patched_json(patched_json: Path) -> dict | None:
    try:
        with open(patched_json, "r", encoding="utf-8") as r:
            results = json.load(r)
            return results
    except FileNotFoundError:
        logger.warning(f"File not found: {patched_json}")
        return
    except json.JSONDecodeError:
        logger.warning(f"Unable to parse invalid JSON in {patched_json}")
        return

if __name__ == "__main__":
    env_root = os.getenv("MORPHEFLOW_ROOT") or os.getenv("AUTOMORPH_ROOT")
    project_root = Path(env_root) if env_root else Path(__file__).resolve().parent.parent
    config_file = project_root / "tools" / "morpheflow-data" / "config.yaml"
    if not config_file.is_file():
        config_file = project_root / "tools" / "automorph-data" / "config.yaml"

    if not config_file.is_file():
        fallback_config = project_root / "defaults" / "config.yaml"
        if fallback_config.is_file():
            config_file = fallback_config
        else:
            raise FileNotFoundError(f"config.yaml not found at: {config_file}")
    
    with config_file.open("r", encoding="utf-8") as f:
      conf = yaml.safe_load(f) or {}

    max_logs = conf.get("max_logs", 5)

    logger, log_dir = logger_init(project_root)

    try:
        logger.info("Starting pipeline...")
        main(project_root, conf)
    except Exception as e:
        logger.exception("Pipeline crashed with an unhandled error: %s", e)
        raise
    finally:
        remove_log(log_dir, max_logs)
