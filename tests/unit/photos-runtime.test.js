import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

test('Overview Patch Manager keeps the Photos runtime editable and submits it on save', async () => {
  const html = fs.readFileSync('web/frontend/index.html', 'utf8');
  assert.match(html, /id="modal-applied-patches"[\s\S]*id="applied-photos-runtime"[\s\S]*id="applied-active-list"/);
  const pkg = 'com.google.android.apps.photos';
  const repo = 'https://github.com/k4z3x0r/kazexor-patches';
  const name = 'GmsCore / MicroG-RE support';
  const item = {repo, name, key:name+'@@'+repo, enabled:true};
  let onOpen, select, payload;
  const slot = {replaceChildren(){select=null},append(field){select=field.child},contains(el){return el===select}};
  const modal = {classList:{contains:()=>true}};
  const ctx = {
    currentAppliedPkg:pkg, currentManagePatchesState:new Map([[item.key,item]]),
    currentAppliedBundles:[{bundleRepo:repo}], mfConnected:()=>[repo], mfRepoKey:url=>url,
    mfReadOptions:async()=>({[repo]:{patches:{[name]:{options:{microgVariant:'microg_re'}}}}}),
    fetch:async(_,args)=>{payload=JSON.parse(args.body);return {ok:true}},
    MutationObserver:class {constructor(cb){onOpen=cb} observe(){}},
    Option:class {},
    document:{
      getElementById:id=>({'modal-applied-patches':modal,'applied-photos-runtime':slot})[id],
      createElement:()=>({dataset:{},style:{},options:[],add(o){this.options.push(o)},setAttribute(){},append(el){this.child=el}})
    }
  };
  const app = fs.readFileSync('web/frontend/js/app.js','utf8');
  vm.runInNewContext(app.slice(app.indexOf('async function mfSaveOptions'),app.indexOf('function mfRepoKey')),ctx);
  vm.runInNewContext(fs.readFileSync('web/frontend/js/photos-runtime.js','utf8'),ctx);
  onOpen();
  await Promise.resolve();
  assert.equal(slot.hidden,false);
  assert.equal(select.value,'microg_re');
  assert.equal(item.options,undefined);
  select.value='morphe_gms';
  select.onchange();
  await ctx.mfSaveOptions(pkg,ctx.currentManagePatchesState,ctx.currentAppliedBundles);
  assert.equal(payload.patches[0].options.microgVariant,'morphe_gms');
  ctx.currentAppliedPkg='org.example';
  onOpen();
  assert.equal(slot.hidden,true);
});
