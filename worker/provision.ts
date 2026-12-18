import type { PackageRecord } from './types';

const DEFAULT_REPO = 'https://github.com/MorpheApp/morphe-patches';

function normalizeRepo(value: unknown): string {
  if (typeof value !== 'string') throw new Error('Invalid patch repository');
  const raw = value.trim().replace(/\/+$/, '').replace(/\.git$/i, '');
  const url = raw.includes('://') ? raw : `https://github.com/${raw}`;
  // Match the GitHub/GitLab owner/repo format supported by the build runner.
  const match = url.match(/^https?:\/\/(?:www\.)?(github|gitlab)\.com\/([\w.-]+(?:\/[\w.-]+)+)$/i);
  const parts = match?.[2].split('/') || [];
  if (!match || parts.some(part => part === '.' || part === '..') || (match[1].toLowerCase() === 'github' && parts.length !== 2)) {
    throw new Error(`Invalid patch repository: ${value}`);
  }
  return `https://${match[1].toLowerCase()}.com/${match[2]}`;
}

const repoKey = (repo: string) => normalizeRepo(repo).toLowerCase();
const repoOwner = (repo: string) => normalizeRepo(repo).split('/')[3];

/** Persist both checked and unchecked patches, but only from explicitly connected repositories. */
export function buildProvisionConfig(body: any, existing?: PackageRecord | null): Pick<PackageRecord, 'repos' | 'options'> {
  const patches = Array.isArray(body.patches) ? body.patches : [];
  const defaultRepo = body.repo_url || existing?.repos?.[0] || DEFAULT_REPO;
  // Legacy provisioning clients send repo_url and patches instead of connected_repos.
  // Never connect every entry in all_repos: most may be unselected community sources.
  const requested = Array.isArray(body.connected_repos) ? body.connected_repos : [
    ...(existing?.repos || []),
    ...patches.filter((p: any) => p && p.enabled !== false).map((p: any) => p.repo || p.repo_url || defaultRepo),
  ];
  if (!requested.length) requested.push(defaultRepo);
  const repoMap = new Map<string, string>();
  const owners = new Map<string, string>();
  for (const raw of requested) {
    const repo = normalizeRepo(raw);
    const key = repoKey(repo);
    if (repoMap.has(key)) continue;
    const owner = repoOwner(repo).toLowerCase();
    if (owners.has(owner) && owners.get(owner) !== key) {
      throw new Error(`Only one patch repository per owner is supported: ${repoOwner(repo)}`);
    }
    repoMap.set(key, repo);
    owners.set(owner, key);
  }
  const repos = [...repoMap.values()];
  const options: Record<string, any> = Object.assign(Object.create(null), JSON.parse(JSON.stringify(existing?.options || {})));
  for (const p of patches) {
    const name = typeof p === 'string' ? p.trim() : typeof p?.name === 'string' ? p.name.trim() : '';
    if (!name) continue;
    const repo = repoMap.get(repoKey(typeof p === 'object' && p ? p.repo || p.repo_url || repos[0] : repos[0]));
    if (!repo) {
      if (p?.enabled !== false) throw new Error(`Selected patch ${name} has no connected repository`);
      continue;
    }
    const owner = repoOwner(repo);
    const oldKey = Object.keys(options).find(key => key.toLowerCase() === owner.toLowerCase());
    let previous = oldKey ? options[oldKey] : undefined;
    if (Array.isArray(previous)) previous = previous.at(-1);
    const oldRepo = previous?.meta?.repo || previous?.meta?.source;
    // Older CLI files may store a local archive path rather than a repository URL.
    if (typeof oldRepo === 'string' && /^https?:\/\//i.test(oldRepo) && repoKey(oldRepo) !== repoKey(repo)) previous = undefined;
    if (oldKey && oldKey !== owner) delete options[oldKey];
    const ownerOptions = {...previous, meta: {...previous?.meta, package: body.package, repo},
      patches: {...previous?.patches}};
    // Preserve parameter values for a patch when only its enable switch was changed.
    const before = Object.hasOwn(ownerOptions.patches, name) ? ownerOptions.patches[name] : {};
    Object.defineProperty(ownerOptions.patches, name, {value: {...before, enabled: p?.enabled !== false,
      ...(p?.options !== undefined ? { options: p.options } : {})}, enumerable: true, configurable: true, writable: true});
    options[owner] = ownerOptions;
  }
  if (['universal', 'arm64-v8a', 'armeabi-v7a'].includes(body.target_arch)) options.target_arch = body.target_arch;
  if (body.base_apk_url) options.base_apk_url = body.base_apk_url;
  return { repos, options };
}
