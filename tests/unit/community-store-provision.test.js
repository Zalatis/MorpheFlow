import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { buildProvisionConfig } from '../../worker/provision.ts';

const source = fs.readFileSync('web/frontend/js/app.js', 'utf8');
const read = (start, end) => source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)));
const pkg = 'com.instagram.android';
const official = 'https://github.com/MorpheApp/morphe-patches';
const community = 'https://github.com/Example/instagram-patches';
const other = 'https://gitlab.com/Other/universal-patches';
const unselected = 'https://github.com/Unused/patches';

function createPicker(apps = []) {
  const ctx = {
    state: { configuredApps: apps }, MORPHE_OFFICIAL_REPO_URL: official,
    getCompatiblePatchesForPackage: () => [
      {bundleRepo: community, bundleName: 'Instagram', patches: [
        {name:'Hide follow recommendations', recommended:true, default:true, targetVersion:'456'},
        {name:'Hide prompts', recommended:false, default:false},
      ]},
      {bundleRepo: other, bundleName: 'Universal', patches: [{name:'Hide follow recommendations', isUniversal:true, recommended:false}]},
      {bundleRepo: unselected, bundleName:'Other', patches:[{name:'Another patch', default:true, recommended:true}]},
    ],
    document: { getElementById: () => null },
    getFallbackAppName: () => 'Instagram',
    determinePatchScope: () => 'app',
  };
  vm.runInNewContext([
    read('function cleanRepoSlug', 'function renderGlobalRepos'),
    read('function mfMergeLocalPatches', 'async function mfReadOptions'),
    read('function mfRepoKey', 'function mfUpdateDrawerSources'),
    read('let storePatchDraft = null;', 'function renderStorePatchPicker'),
    `storePatchDraft = createStorePatchDraft('${pkg}');`,
  ].join('\n'), ctx);
  return {ctx, eval: code => vm.runInNewContext(code, ctx)};
}

test('new store app makes community patches available without activating unrelated sources', () => {
  const picker = createPicker();
  assert.equal(picker.eval('storePatchDraft.items.size'), 4);
  assert.equal(picker.eval('storePatchSelection(storePatchDraft).enabled.length'), 0);
  picker.ctx.selectStorePatches('recommended');
  let result = picker.eval('storePatchSelection(storePatchDraft)');
  assert.deepEqual([...result.repos], [community]);
  assert.equal(result.enabled[0].name, 'Hide follow recommendations');
  assert.equal(result.patches.find(p => p.name === 'Hide prompts').enabled, false);
  assert.ok(result.patches.every(p => p.repo === community));
  picker.eval(`for (const p of storePatchDraft.items.values()) if (p.repo === '${other}') p.enabled = true;`);
  result = picker.eval('storePatchSelection(storePatchDraft)');
  assert.equal(result.enabled.length, 2, 'same patch name in separate repositories is independently selectable');
  assert.deepEqual([...result.repos], [community, other]);
  picker.ctx.selectStorePatches(true);
  assert.equal(picker.eval('storePatchSelection(storePatchDraft).enabled.length'), 3);
  assert.equal(picker.eval('storePatchSelection(storePatchDraft).repos.length'), 2);
  picker.ctx.selectStorePatches(false);
  assert.equal(picker.eval('storePatchSelection(storePatchDraft).enabled.length'), 0);
  assert.equal(picker.eval('storePatchSelection(storePatchDraft).repos.length'), 0);
});

test('configured app restores checked and unchecked patches and local-only patches', () => {
  const picker = createPicker([{package:pkg, repos:[community], options:{Example:{patches:{
    'Hide follow recommendations':{enabled:false}, 'Hide prompts':{enabled:true,options:{custom:true}},
    'Local patch':{enabled:true},
  }}}}]);
  const result = picker.eval('storePatchSelection(storePatchDraft)');
  assert.deepEqual([...result.enabled.map(p=>p.name)], ['Hide prompts','Local patch']);
  assert.equal(result.patches.find(p=>p.name==='Hide prompts').options.custom, true);
  picker.ctx.selectStorePatches(false);
  const updated = picker.eval('storePatchSelection(storePatchDraft)');
  assert.deepEqual([...updated.repos], [community]);
  assert.ok(updated.patches.every(p=>!p.enabled));
});

test('provision API config persists only selected repositories, including explicit disabled patch entries', () => {
  const result = buildProvisionConfig({package:pkg, connected_repos:[community,other,community.toLowerCase()], all_repos:[official,unselected], patches:[
    {name:'Hide follow recommendations',repo:community,enabled:true},
    {name:'Hide prompts',repo:community,enabled:false},
    {name:'Hide follow recommendations',repo:other,enabled:true},
    {name:'Ignored',repo:unselected,enabled:false},
  ]});
  assert.deepEqual(result.repos,[community,other]);
  assert.equal(result.options.Example.patches['Hide follow recommendations'].enabled,true);
  assert.equal(result.options.Example.patches['Hide prompts'].enabled,false);
  assert.equal(result.options.Other.patches['Hide follow recommendations'].enabled,true);
  assert.equal(result.options.Unused,undefined);
  assert.equal(result.options.MorpheApp,undefined);
});

test('provision API preserves configuration options and patch parameters on edit', () => {
  const existing = {repos:[community],options:{target_arch:'arm64-v8a',base_apk_url:'https://example.com/app.apk',Example:{meta:{repo:community},patches:{'Hide prompts':{enabled:true,options:{custom:'value'}},'Local patch':{enabled:true}}}}};
  const result = buildProvisionConfig({package:pkg,editing:true,connected_repos:[community],patches:[{repo:community,name:'Hide prompts',enabled:false}]},existing);
  assert.equal(result.options.target_arch,'arm64-v8a');
  assert.equal(result.options.base_apk_url,existing.options.base_apk_url);
  assert.deepEqual(result.options.Example.patches['Hide prompts'],{enabled:false,options:{custom:'value'}});
  assert.equal(result.options.Example.patches['Local patch'].enabled,true);
  assert.equal(existing.options.Example.patches['Hide prompts'].enabled,true);
});

test('legacy provisioning connects the selected patch repository and rejects ambiguous or invalid sources', () => {
  const result = buildProvisionConfig({package:pkg,repo_url:official,all_repos:[official,community,other],patches:[{name:'Hide prompts',repo:community,enabled:true}]});
  assert.deepEqual(result.repos,[community]);
  assert.throws(()=>buildProvisionConfig({package:pkg,connected_repos:[community],patches:[{name:'Other',repo:other,enabled:true}]}),/no connected repository/);
  assert.throws(()=>buildProvisionConfig({package:pkg,connected_repos:[community,'https://github.com/Example/another']}),/one patch repository per owner/);
  assert.throws(()=>buildProvisionConfig({package:pkg,connected_repos:['https://example.com/foo/bar']}),/Invalid patch repository/);
});

test('Overview previews only connected selections and distinguishes None from missing options', () => {
  const {ctx} = createPicker();
  vm.runInNewContext(read('function configuredPatchPreview', 'function getAppVersionInfo'), ctx);
  const app = {repos:[community], options:{Other:{patches:{Ignored:{enabled:true}}}}};
  assert.equal(ctx.configuredPatchPreview(app), null);
  app.options.Example = {patches:{Selected:{enabled:true}, Disabled:{enabled:false}}};
  assert.deepEqual([...ctx.configuredPatchPreview(app).map(p=>p.name)], ['Selected']);
  app.options.Example.patches.Selected.enabled = false;
  assert.equal(ctx.configuredPatchPreview(app).length, 0);
});

test('KazeXor Photos clone ID is suggested only and applied on explicit request', () => {
  const picker = createPicker();
  const photos = 'com.google.android.apps.photos';
  const repo = 'https://github.com/k4z3x0r/kazexor-patches';
  const name = 'Install beside stock Photos (Clone)';
  const saved = {clonePackageName:'custom.photos', other:true};
  const item = {key:'clone', name, repo, enabled:false, options:saved};
  picker.ctx.escapeHtml = String;
  picker.eval('storePatchDraft.items').set(item.key, item);
  assert.equal(picker.ctx.photosCloneSuggestion(pkg, item), '');
  assert.equal(picker.ctx.photosCloneSuggestion(photos, {...item, repo:community}), '');
  assert.match(picker.ctx.photosCloneSuggestion(photos, item), /app\.morphe\.android\.apps\.photos/);
  assert.equal(item.enabled, false);
  assert.equal(item.options.clonePackageName, 'custom.photos');
  picker.ctx.usePhotosClone(item.key, false);
  assert.equal(item.enabled, true);
  assert.equal(item.options.clonePackageName, 'app.morphe.android.apps.photos');
  assert.equal(item.options.other, true);
  assert.equal(saved.clonePackageName, 'custom.photos');
  picker.ctx.selectStorePatches(false);
  assert.equal(item.enabled, false);
});
