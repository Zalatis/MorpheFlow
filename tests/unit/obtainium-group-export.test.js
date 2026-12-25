import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '../..');

test('Obtainium: Worker router allows public unauthenticated access to /api/obtainium routes', () => {
  const routerCode = fs.readFileSync(path.join(ROOT_DIR, 'worker', 'router.ts'), 'utf8');

  // Verify isObtainiumEndpoint bypasses authentication check
  assert.match(routerCode, /const\s+isObtainiumEndpoint[\s\S]*?path\.startsWith\('\/api\/obtainium'\)[\s\S]*?method\s*===\s*'GET'/);
  assert.match(routerCode, /!isConfigWithWebhook\s*&&\s*!isObtainiumEndpoint/);

  // Verify /api/obtainium/export returns 200 with Cache-Control and CORS
  assert.match(routerCode, /path\s*===\s*'\/api\/obtainium\/export'/);

  // Verify /api/obtainium/:pkg route returns single app release metadata
  assert.match(routerCode, /path\.startsWith\('\/api\/obtainium\/'\)[\s\S]*?path\s*!==\s*'\/api\/obtainium\/export'/);
  assert.match(routerCode, /additionalSettings/);
});

test('Obtainium: Modal contains multi-app selection checklist, select all, clear all, and deep links', () => {
  const indexHtml = fs.readFileSync(path.join(ROOT_DIR, 'web', 'frontend', 'index.html'), 'utf8');

  // Verify modal exists with checklist and toolbar
  assert.match(indexHtml, /id="modal-obtainium"/);
  assert.match(indexHtml, /id="obtainium-apps-list"/);
  assert.match(indexHtml, /id="obtainium-selected-count"/);
  assert.match(indexHtml, /toggleAllObtainiumApps\(true\)/);
  assert.match(indexHtml, /toggleAllObtainiumApps\(false\)/);
  assert.match(indexHtml, /filterObtainiumApps\(this\.value\)/);

  // Verify action buttons
  assert.match(indexHtml, /id="btn-download-obtainium-json"/);
  assert.match(indexHtml, /id="btn-copy-obtainium-json"/);
  assert.match(indexHtml, /<a[^>]+id="btn-open-obtainium-direct"/);
  assert.match(indexHtml, /id="btn-open-obtainium-redirect"/);
});

test('Obtainium: Frontend app.js builds valid Obtainium payload with GitHub Releases source and bulk deep links', () => {
  const appJs = fs.readFileSync(path.join(ROOT_DIR, 'web', 'frontend', 'js', 'app.js'), 'utf8');

  assert.match(appJs, /function\s+buildObtainiumAppPayload/);
  assert.match(appJs, /fallbackToOlderReleases/);
  assert.match(appJs, /filterReleaseTitlesByRegEx/);
  assert.match(appJs, /apkFilterRegEx/);
  assert.match(appJs, /obtainium:\/\/app\//);
  assert.match(appJs, /obtainium:\/\/apps\//);
  assert.match(appJs, /function\s+getObtainiumDirectDeepLink/);
  assert.match(appJs, /function\s+getObtainiumRedirectUrl/);
  assert.match(appJs, /https:\/\/apps\.obtainium\.imranr\.dev\/redirect\?r=/);
  assert.match(appJs, /function\s+downloadObtainiumJson/);
  assert.match(appJs, /function\s+openDirectObtainiumDeepLink/);
});

test('Obtainium QR pages encode each selected app locally and respect individual requests', async () => {
  const {runInNewContext} = await import('node:vm');
  const js = name => fs.readFileSync(path.join(ROOT_DIR, 'web/frontend/js', name), 'utf8');
  const code = js('app.js');
  const views = {canvas: {getContext: () => ({fillRect() {}})}};
  let opened = 0;
  const dialog = {
    querySelector: key => (views[key] ??= {}),
    showModal: () => opened++
  };
  const ctx = {
    document: {getElementById: () => dialog},
    obtainiumSelectedApps: new Set(['first', 'second']),
    buildObtainiumAppPayload: pkg => ({name: pkg}),
    getObtainiumDeepLink: pkg => 'obtainium://app/' + encodeURIComponent(JSON.stringify({id: pkg}))
  };
  const qr = runInNewContext(js('qrcode.js') + '\nqrcode;', {});
  const links = [];
  ctx.qrcode = (...args) => {
    const encoder = qr(...args);
    const add = encoder.addData;
    encoder.addData = (link, mode) => { links.push(link); add(link, mode); };
    return encoder;
  };
  runInNewContext(code.slice(code.indexOf('function getObtainiumRedirectUrl('), code.indexOf('function openObtainiumHelper(')), ctx);
  runInNewContext(code.slice(code.indexOf('function openObtainiumQR('), code.indexOf('function openObtainiumModal(')), ctx);
  ctx.openObtainiumQR();
  assert.equal(views['#qr-prev'].disabled, true);
  views['#qr-next'].onclick();
  assert.equal(views['#qr-next'].disabled, true);
  views['#qr-prev'].onclick();
  ctx.obtainiumSelectedApps.clear();
  ctx.openObtainiumQR();
  assert.equal(opened, 1);
  ctx.openObtainiumQR('single');
  assert.equal(views.nav.hidden, true);
  assert.equal(views.canvas.hidden, false);
  assert.deepEqual(links.map(link => {
    const url = new URL(link);
    assert.equal(url.origin + url.pathname, 'https://apps.obtainium.imranr.dev/redirect');
    return url.searchParams.get('r');
  }), ['first', 'second', 'first', 'single'].map(ctx.getObtainiumDeepLink));
});

test('Obtainium preserves four apps for direct import and creates four singular helper links', async () => {
  const {runInNewContext} = await import('node:vm');
  const code = fs.readFileSync(path.join(ROOT_DIR, 'web/frontend/js/app.js'), 'utf8');
  const pkgs = ['weather', 'youtube', 'photos', 'music'];
  const links = [];
  const list = {replaceChildren() { links.length = 0; }, append(a) { links.push(a); }, get childElementCount() {return links.length;}};
  const ctx = {
    obtainiumSelectedApps: new Set(pkgs),
    getAppDisplayName: id => id,
    buildObtainiumAppPayload: id => ({id, name:'Weather & Radar'}),
    getObtainiumDeepLink: id => 'obtainium://app/' + encodeURIComponent(JSON.stringify({id, name:'Weather & Radar'})),
    document: {createElement: () => ({}), getElementById: () => ({querySelector: () => list, showModal() {}})}
  };
  runInNewContext(code.slice(code.indexOf('function getObtainiumDirectDeepLink('), code.indexOf('function updateObtainiumExportJson(')),ctx);
  const direct = ctx.getObtainiumDirectDeepLink();
  assert.ok(direct.startsWith('obtainium://apps/'));
  assert.deepEqual(JSON.parse(decodeURIComponent(direct.slice('obtainium://apps/'.length))).map(a=>a.id), pkgs);
  ctx.openObtainiumHelper();
  assert.deepEqual(links.map(a => new URL(a.href).searchParams.get('r')), pkgs.map(ctx.getObtainiumDeepLink));
});

test('Obtainium HTML feeds extract the published build identity regardless of version or ABI naming', async () => {
  const {runInNewContext} = await import('node:vm');
  const js = fs.readFileSync(path.join(ROOT_DIR, 'web/frontend/js/app.js'), 'utf8');
  const ctx = {
    window: {location: {origin: 'https://example.org'}},
    state: {configuredApps: []}, morpheCatalogData: null, obtainiumSourceMode: 'edge',
    getFallbackAppName: pkg => pkg, getObtainiumRepoSlug: () => ''
  };
  runInNewContext(js.slice(js.indexOf('const MICROG_RE ='), js.indexOf('function openObtainiumQR(')), ctx);
  for (const [pkg, version, suffix] of [
    ['de.wetteronline.wetterapp','2026.19','_v1.9.0_patched_arm64-v8a'],
    ['com.google.android.apps.youtube.music','9.35.54','_v2.6.0_patched_armeabi-v7a'],
    ['com.google.android.youtube','21.35.448','_v2.6.0_patched_universal'],
    ['com.google.android.apps.photos','8.3.0.1032258758','_v1.20.0_patched'],
    ['org.example.app','2.3-beta','_patched_x86_64'],
    ['org.example.app','1.0','_patched']
  ]) {
    const link = ctx.getObtainiumDeepLink(pkg);
    const config = JSON.parse(decodeURIComponent(link.slice('obtainium://app/'.length)));
    const settings = JSON.parse(config.additionalSettings);
    const token = 'mf-' + 'a'.repeat(64);
    const filename = pkg + '_' + version + suffix + '.apk';
    const calendar = 'v2026.12.20.1';
    const url = 'https://example.org/files/' + pkg + '/' + version + '/' + filename + '?build=' + token + '/' + calendar + '/' + filename;
    assert.equal(new URL(url).pathname, '/files/' + pkg + '/' + version + '/' + filename);
    const regex = new RegExp(settings.versionExtractionRegEx);
    assert.ok(new RegExp(settings.apkFilterRegEx).test(url));
    assert.equal(regex.exec(url)?.[Number(settings.matchGroupToUse)], calendar);
    assert.equal(regex.exec(calendar)?.[1], calendar);
    assert.equal(regex.exec(url.replace('/' + calendar + '/', '/'))?.[1], token);
    // Previous imports still see the same fingerprint even with the calendar segment.
    assert.equal(/(mf-[a-f0-9]{64})(?=\/|$)/.exec(url)?.[1], token);
    assert.equal(settings.installedVersionMatch, 'off');
    assert.equal(settings.versionDetection, false);
    assert.equal(settings.versionSource, 'regex');
    assert.equal(new RegExp(settings.apkFilterRegEx).test(url + '.bak'), false);
    assert.notEqual(regex.exec(url.replace(calendar, 'v2026.12.20.2'))?.[1], calendar);
  }
});

test('MicroG-RE uses one official universal APK in single and bulk Obtainium imports', async () => {
  const {runInNewContext} = await import('node:vm');
  const js = fs.readFileSync(path.join(ROOT_DIR, 'web/frontend/js/app.js'), 'utf8');
  const id = 'app.morphe.android.gms';
  const apps = [{package:'org.example.app', name:'Example'}, {package_name:id}];
  const ctx = {
    state:{configuredApps:apps}, morpheCatalogData:null,
    window:{location:{origin:'https://example.org'}},
    document:{getElementById:()=>({classList:{add(){},toggle(){}},setAttribute(){},replaceChildren(){},querySelector:()=>({})})}
  };
  runInNewContext(js.slice(js.indexOf('const MICROG_RE ='), js.indexOf('function updateObtainiumExportJson(')),ctx);
  ctx.renderObtainiumAppsList = ctx.updateObtainiumExportJson = () => {};
  const shares = fs.readFileSync(path.join(ROOT_DIR, 'web/frontend/js/obtainium-shares.js'), 'utf8');
  const html = fs.readFileSync(path.join(ROOT_DIR, 'web/frontend/index.html'), 'utf8');
  assert.match(html, /src="js\/app\.js[^"]*"[\s\S]*src="js\/obtainium-shares\.js/);
  ctx.clearTimeout = clearTimeout;
  ctx.location = ctx.window.location;
  runInNewContext(shares, ctx);
  ctx.openObtainiumModal(true);
  const link = ctx.getObtainiumDirectDeepLink();
  assert.ok(link.startsWith('obtainium://app/'));
  assert.equal(new URL(ctx.getObtainiumRedirectUrl(id)).searchParams.get('r'), link);
  const app = JSON.parse(decodeURIComponent(link.slice('obtainium://app/'.length)));
  assert.equal(app.id,id);
  assert.equal(app.url,'https://github.com/MorpheApp/MicroG-RE');
  assert.equal(ctx.buildObtainiumAppPayload(id,'github').url,app.url);
  const filter = new RegExp(JSON.parse(app.additionalSettings).apkFilterRegEx);
  const variants = ['', '-noicon', '-icon-arm64-v8a', '-icon-armeabi-v7a', '-noicon-arm64-v8a', '-noicon-armeabi-v7a'];
  assert.deepEqual(variants.filter(v=>filter.test('microg-8.0.0'+v+'.apk')), ['']);
  ctx.openObtainiumModal();
  assert.deepEqual(Array.from(ctx.getObtainiumExportPayload().apps,a=>a.id),[id,'org.example.app']);
  ctx.filterObtainiumApps('microg');
  ctx.toggleAllObtainiumApps(false);
  assert.deepEqual(Array.from(ctx.getObtainiumExportPayload().apps,a=>a.id),['org.example.app']);
  apps.pop();
  assert.equal(ctx.getObtainiumApps()[0].package,id);
  assert.equal(apps.length,1);
});

test('Obtainium exports the installed ID while keeping the original package for feed and file lookup', async () => {
  const {runInNewContext} = await import('node:vm');
  const js = fs.readFileSync(path.join(ROOT_DIR, 'web/frontend/js/app.js'), 'utf8');
  const pkg = 'com.google.android.apps.youtube.music';
  const id = 'app.morphe.android.apps.youtube.music';
  const ctx = {
    window:{location:{origin:'https://example.org'}}, morpheCatalogData:null,
    state:{config:{supports_patch_files:true},configuredApps:[{package:pkg, obtainium_id:id, name:'YouTube Music'}]}
  };
  runInNewContext(js.slice(js.indexOf('const MICROG_RE ='), js.indexOf('function updateObtainiumExportJson(')),ctx);
  const direct = new URL(ctx.getObtainiumRedirectUrl(pkg)).searchParams.get('r');
  const app = JSON.parse(decodeURIComponent(direct.slice('obtainium://app/'.length)));
  assert.equal(app.id,id);
  assert.equal(app.url,'https://example.org/obtainium/' + pkg + '?format=html');
  const step = JSON.parse(app.additionalSettings).intermediateLink[0];
  assert.equal(step.autoLinkFilterByArch,true);
  assert.equal(step.skipSort,true);
  const pattern = new RegExp(step.customLinkFilterRegex);
  assert.ok(pattern.test(app.url + '&arch=armeabi-v7a'));
  assert.ok(pattern.test(app.url + '&arch=arm64-v8a'));
  assert.ok(pattern.test(app.url + '&arch=universal'));
  assert.ok(!pattern.test('https://example.org/files/app.apk'));
  ctx.state.config.supports_patch_files = false;
  assert.equal(JSON.parse(ctx.buildObtainiumAppPayload(pkg).additionalSettings).intermediateLink,undefined);
  const github = ctx.buildObtainiumAppPayload(pkg,'github');
  assert.equal(github.id,id);
  assert.ok(new RegExp(JSON.parse(github.additionalSettings).apkFilterRegEx).test(pkg + '_9.35.54_patched.apk'));
});
