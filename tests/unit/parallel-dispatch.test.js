import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

describe('Parallel Build Dispatch & Pipeline Live Telemetry', () => {
  const routerPath = path.join(__dirname, '../../worker/router.ts');
  const appJsPath = path.join(__dirname, '../../web/frontend/js/app.js');

  const routerCode = fs.readFileSync(routerPath, 'utf8');
  const appJsCode = fs.readFileSync(appJsPath, 'utf8');

  it('router dispatches parallel builds concurrently using Promise.allSettled', () => {
    assert.ok(routerCode.includes('Promise.allSettled('), 'Missing Promise.allSettled for concurrent dispatch');
    assert.ok(routerCode.includes('packages.map(async (targetPkg)'), 'Missing parallel map over packages');
  });

  it('router batches log writes into a single storage.appendRunLogs call instead of a loop', () => {
    assert.ok(routerCode.includes('logsToAppend.length > 0'), 'Missing batched log array check');
    assert.ok(routerCode.includes('await storage.appendRunLogs(runId, logsToAppend)'), 'Missing batch log insert');
  });

  it('router safely releases lock and returns 502 if all dispatches fail', () => {
    assert.ok(routerCode.includes('await storage.releaseLock(runId)'), 'Missing lock release on total dispatch failure');
    assert.ok(routerCode.includes('502'), 'Missing 502 error status code on total dispatch failure');
  });

  it('frontend patchAllWaitingApps prevents mobile double-tap with busy loading state', () => {
    assert.ok(appJsCode.includes('btn.disabled = true'), 'Missing button disabled state on dispatch');
    assert.ok(appJsCode.includes('Dispatching…'), 'Missing dispatching feedback text');
  });

  it('frontend loadPipelineViewLogs starts active poller and updates parallel target badge', () => {
    assert.ok(appJsCode.includes('pipelinePollerTimer'), 'Missing pipeline poller timer definition');
    assert.ok(appJsCode.includes('loadPipelineViewLogs'), 'Missing loadPipelineViewLogs');
    const context = new Function('getAppDisplayName', appJsCode.slice(
      appJsCode.indexOf('function pipelineLogContext('), appJsCode.indexOf('async function loadPipelineViewLogs(')
    ) + '\nreturn pipelineLogContext;')(pkg => pkg === 'com.google.android.apps.photos' ? 'Google Photos' : pkg);
    const previous = {package:'a,b,c,d', status:'success'};
    const active = {package:'com.google.android.apps.photos'};
    const live = {is_running:true, run_info:previous};
    assert.equal(context(live, {active_run:active}).target, 'Target: Google Photos');
    assert.equal(context({...live, active_run:active}, {active_run:previous}).target, 'Target: Google Photos');
    assert.equal(context(live, {}).target, '');
    assert.equal(context({...live, active_packages:['a','b','a']}, {}).target, '2 targets');
    assert.equal(context({is_running:false,run_info:previous}, {active_run:active}).target, '4 targets');
  });

  it('merges unchecked local options into empty or partial catalogs without mixing sources', () => {
    const merge = new Function('determinePatchScope', appJsCode.slice(
      appJsCode.indexOf('function mfMergeLocalPatches('), appJsCode.indexOf('async function mfReadOptions(')
    ) + '\nreturn mfMergeLocalPatches;')(() => 'app');
    const original = [{name:'One',description:'catalog'}];
    const bundles = [{bundleRepo:'official',patches:[]},{bundleRepo:'custom',patches:original}];
    const saved = {official:{patches:{Music:{enabled:false}}},custom:{patches:{One:{enabled:true},Two:{enabled:false}}}};
    merge(bundles,saved);
    merge(bundles,saved);
    assert.deepEqual(bundles[0].patches.map(p => p.name), ['Music']);
    assert.deepEqual(bundles[1].patches.map(p => p.name), ['One','Two']);
    assert.equal(bundles[1].patches[0].description,'catalog');
    assert.equal(original.length,1);
    assert.equal(saved.official.patches.Music.enabled,false);
  });
});

it('both Save & Patch actions start automatic acquisition even without version metadata', async () => {
  const {runInNewContext} = await import('node:vm');
  const js = fs.readFileSync(path.join(__dirname, '../../web/frontend/js/app.js'), 'utf8');
  const fn = name => {
    const start = js.indexOf('async function ' + name + '(');
    return js.slice(start, js.indexOf('\n}', start) + 2);
  };
  const calls = [];
  const pkg = 'com.google.android.youtube';
  const noop = () => {};
  const ctx = {
    currentAppliedPkg:pkg, currentDrawerPkg:pkg, document:{getElementById:()=>null},
    state:{configuredApps:[{package:pkg}]}, getAppVersionInfo:()=>({}),
    openBaseApkPromptModal:()=>calls.push('prompt'),
    saveAppliedPatchesChanges:async()=>true, saveAppDrawerChanges:async()=>true,
    fetch:async(url, init)=>{calls.push([url,init.method]);return {ok:true,json:async()=>({})};},
    showToast:noop, getAppDisplayName:()=>pkg, renderStatus:noop, renderOverview:noop,
    renderConfiguredApps:noop, openTerminalAndConnect:noop, loadStatus:noop, loadConfig:noop
  };
  runInNewContext(['saveAndPatchAppliedModal','saveAndPatchAppDrawer','runSingleAppPatch'].map(fn).join('\n'),ctx);
  await ctx.saveAndPatchAppliedModal();
  await ctx.saveAndPatchAppDrawer();
  ctx.saveAppliedPatchesChanges = async()=>false;
  await ctx.saveAndPatchAppliedModal();
  assert.deepEqual(calls, Array(2).fill(['/api/run/'+pkg,'POST']));
});
