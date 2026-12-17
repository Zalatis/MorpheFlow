import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const script = fs.readFileSync('web/frontend/js/app.js', 'utf8');
const read = (start, end) => script.slice(script.indexOf(start), script.indexOf(end, script.indexOf(start)));
const official = 'https://github.com/MorpheApp/morphe-patches';
const community = 'https://github.com/Example/patches';

test('Recommendations follow the connected repositories and recorded CLI result', () => {
  const pkg = 'org.example.app';
  const app = { package: pkg, repos: [official] };
  const ctx = {
    state: { configuredApps: [app] },
    MORPHE_OFFICIAL_REPO_URL: official,
    getCompatiblePatchesForPackage: () => [
      { bundleRepo: community, patches: [{ targetVersion: '1' }] },
      { bundleRepo: official, patches: [{ targetVersion: '2' }] },
    ],
  };
  vm.runInNewContext([
    read('function cleanRepoSlug', 'function extractRepoOwner'),
    read('function getRecommendedTargetVersion', 'const KNOWN_UNIVERSAL_PATCH_NAMES'),
    read('function mfRepoKey', 'function mfUpdateDrawerSources'),
  ].join('\n'), ctx);
  assert.equal(ctx.getRecommendedTargetVersion(pkg), '2');
  app.last_result = { repos: [official], recommended_version: '3' };
  assert.equal(ctx.getRecommendedTargetVersion(pkg), '3');
  app.repos = [community];
  assert.equal(ctx.getRecommendedTargetVersion(pkg), '1');
  app.repos = [];
  assert.deepEqual([...ctx.mfConnected(pkg)], [official]);
});

test('The editor submits disabled patches and the selected ABI', async () => {
  let payload;
  const ctx = {
    fetch: async (url, request) => {
      assert.equal(url, '/api/catalog/provision');
      payload = JSON.parse(request.body);
      return { ok: true };
    },
  };
  vm.runInNewContext(read('async function mfSaveOptions', 'function mfRepoKey'), ctx);
  const patches = new Map([['key', { name: 'Patch', repo: official, enabled: false, isUniversal: true }]]);
  await ctx.mfSaveOptions('org.example.app', patches, [{ bundleRepo: official }], 'universal');
  assert.equal(payload.patches[0].enabled, false);
  assert.equal(payload.patches[0].universal, true);
  assert.equal(payload.target_arch, 'universal');
  assert.deepEqual(payload.connected_repos, [official]);
});


test('Recommended respects defaults, keeps unknowns and supports All and None', async () => {
  const ctx = {state:{}, mfRepoKey: url=>url, MORPHE_OFFICIAL_REPO_URL:official, showToast:()=>{}};
  vm.runInNewContext(read('async function applyPatchSelection', 'async function toggleManageBundleAll'), ctx);
  const patches = [{recommended:true}, {recommended:false}, {enabled:true,repo:community}];
  for (const [mode, expected] of [[true,[true,true,true]],['recommended',[true,false,true]],[false,[false,false,false]]]) {
    await ctx.applyPatchSelection(patches,mode,'com.example.app');
    assert.deepEqual(patches.map(p=>p.enabled),expected);
  }
});
