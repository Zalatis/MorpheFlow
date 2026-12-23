# Self-hosted build pipeline

## Updating an existing installation

Back up the application data, signing keys and configuration. Keep existing keys to preserve the ability to update installed apps. Give the service user write access to the data mounts (UID 1000 in Docker). Existing configuration files and connected repositories are preserved. Fresh installations start with the official Morphe patch repository, Universal architecture and library filtering disabled.

If you previously mounted custom compatibility scripts, test the new image against a copy of the data. Use the image's default command and runtime. Remove external overrides for the entry point, Java, and Desktop JAR in the test deployment. The in-tree server registers its own routes, and the frontend now works without runtime JavaScript replacements. Recreate the service after changing mounts. Keep the old image digest and data snapshot until signatures, downloads and builds have been verified.

## Desktop releases

The server checks the stable MorpheApp/morphe-desktop release at startup and hourly. The pipeline also checks before building. It uses GitHub's published SHA-256 digest, a bounded download and a Java version check before promoting a new version into `tools/morpheflow-data/desktop/`. A failed check keeps the previous verified version. A build holds its chosen JAR path until it completes. Set `MORPHE_AUTO_UPDATE=false` to stop checking while continuing to use the newest verified local version. An optional `GITHUB_TOKEN` raises the authenticated API quota. Keep tokens out of logs and version control.

Docker and the cloud builder include a verified 2.7.0 fallback for official bundles and a separate 1.20.0 CLI for legacy community bundles. Bundles combined with official patches run under the newer CLI and must be compatible with it. Java 21 must include `java.net.http` and `keytool`. Standalone installs need Java 21 on PATH and network access on first use or a provisioned JAR. Older cached releases are retained. For manual rollback, stop builds, disable updates and move newer cached JARs outside the cache.

## Automatic rebuilds when patches change

Each successfully published APK records the fingerprints of the cached patch
bundles supplying its enabled patches. A scheduled run rebuilds a matching app
if any of those inputs changes, even when its Android version and first patch
bundle filename are unchanged. Repositories not supplying enabled patches do
not trigger rebuilds for that app. Legacy builds without complete fingerprints
are rebuilt once. Failed builds retain the previous APK/registry as the baseline
and are retried on subsequent runs. An existing ABI that failed to rebuild is
kept pending until it or a universal APK is successfully published. Patch bundle download failures keep the
previous cache and do not advance the global release cache. A release bundles
multiple patches, so an updated bundle may require rebuilding several apps even
when only some of the patches in it changed.

## Source selection

Use **Pipeline & Settings** to choose a source for an app. Automatic mode tries Google Play first after local inputs and configured overrides. When a requested version is missing on Play, metadata from other providers can supply version codes for Play delivery. APKPure, APKCombo, Uptodown and Aptoide can also supply archives. APKMirror provides version codes. A configured source is preferred, with fallback on failure. A source may return 403, 404, rate limits or only recent releases. Verification of metadata alone does not guarantee delivery.

The self-hosted API saves overrides in `app_sources.yaml`. For direct URLs set `MORPHE_DIRECT_HOSTS` to a comma-separated list of trusted HTTPS hostnames. Use a final URL without redirects. Do not put credentials in the URL. Google Play split downloads request the advertised locales plus fallback locales. Availability varies by app and source.

## Per-app behavior

- Connected Patch Repositories controls which repositories may contribute patches. Removing the last connection restores the official repository. Each owner has one options file per app. Universal patches can be disabled independently from architecture selection.
- Universal means no native libraries or support for both ARM ABIs. It does not imply x86 support. If the universal build fails, each ARM ABI is attempted independently. The first successful file is primary. A second success goes to the version's `variants/` directory. Manual targets skip automatic fallback. See `target_architectures.json` for saved overrides.
- The application card uses the recorded CLI requirement when the connected repositories still match. The patch bundle version is read from the build registry. Older entries may have no metadata. Rebuild to populate missing fields.
- Batch requests use one pipeline lock. Low-spec mode processes apps sequentially. The console reports individual failures even when other apps succeed.
- Keep the administrative API behind authentication. If sharing packages, allow only the intended download paths at the proxy. The stable routes are `/api/download/{package}`, `/obtainium/{package}?format=html`, the corresponding APK under `/files/` (including its optional `?build=…` fingerprint query), and `/api/gmscore/download`. Do not expose directory listings or configuration.

## Local verification

In a virtual environment with Python 3.12 and a current Node.js installation, run the following from the repository root.

```sh
python -m pip install -r requirements.txt httpx
python -m unittest discover -s tests -p "test_*.py"
npm ci
npm run check
docker build -t morpheflow-local .
docker run --rm --entrypoint java morpheflow-local --describe-module java.net.http
```

For a release test, use isolated volumes, test signing credentials and an APK you are allowed to modify. Verify the signed package on a device. Exercise a universal build, a dual-ABI fallback, repository changes and the public download URLs. Confirm the application ID, signature and release version before publishing.

