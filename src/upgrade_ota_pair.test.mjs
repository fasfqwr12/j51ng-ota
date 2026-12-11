import assert from 'node:assert/strict';
import { createHash, webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';

const js = readFileSync(new URL('./upgrade.js', import.meta.url), 'utf8');
const pair = { previous: [], current: [] };
const files = new Map();
for (const [g, ver] of [['previous', 11], ['current', 12]]) {
  for (const [id, b] of [[2, 'M'], [1, 'S']]) {
    const data = Uint8Array.of(ver, id, 42);
    const file = `ota_test/${b.toLowerCase()}_app_${g}.bin`;
    files.set(file, data);
    pair[g].push({ file, board_id:id, model:`N2SE_${b}`, imgtype:0, size:1024,
      fw_major:1, fw_minor:ver, app_crc_u32:100*ver+id, app_crc:`0x${(100*ver+id).toString(16)}`,
      sha256:createHash('sha256').update(data).digest('hex') });
  }
}

async function simulate({ fail = '', corrupt = '', approved = true, defect = '', sOnly = false, policy = 2 } = {}) {
  const node = new Map();
  const el = (id) => {
    if (!node.has(id)) node.set(id, {handlers:{}, style:{}, classList:{add(){}, remove(){}},
      addEventListener(type, fn){ this.handlers[type] = fn; }});
    return node.get(id);
  };
  const frames = [], posts = [], board = new Map(pair.current.map(l=>[l.board_id,l]));
  if (sOnly) board.set(2,pair.previous[0]);
  let faultActive=false, watch; const commands=[];
  const st = {ota_policy:policy,ble:{connected:true, address:'01:02:03:04:05:06'}, running:false};
  const rsp = (data, bytes) => ({ok:true, json:async()=>data, arrayBuffer:async()=>bytes.buffer});
  let ready;
  const loaded = new Promise(resolve=>ready=resolve);
  async function fetch(url, opt) {
    if (url === '/api/status') return rsp(st);
    if (url === '/api/manifest') return rsp({items:[]});
    if (url.endsWith('ota_test/index.json')) { ready(); return rsp(pair); }
    if (url.startsWith('./firmware/ota_test/')) {
      const name = url.slice('./firmware/'.length);
      return rsp(null, corrupt === name ? Uint8Array.of(99) : files.get(name));
    }
    if (url.startsWith('/api/rx?')) return rsp({frames:frames.splice(0)});
    if (url === '/api/raw') {
      const code = opt.body[4], id = opt.body[5], l = board.get(id);
      commands.push(code); const bad = faultActive && id === 2 ? defect : "";
      const push = (c, p) => frames.push(Buffer.from([c, ...p]).toString('hex'));
      if (code===0x24) push(0x25,[1,1,6,5,4,3,2,1,2]);
      else if (code===0x20) {
        const p = Buffer.alloc(12); p.set([bad==="info-id"?1:id,bad==="boot"?0:1,l.fw_major,l.fw_minor+(bad==="version")]);
        p.writeUInt32LE(l.app_crc_u32+(bad==="crc"),4); p.writeUInt32LE(l.size+(bad==="size"),8); push(0x21,p);
      } else if (code===0x22) push(0x23,[bad==="model-id"?1:id,...Buffer.from(bad==="model"?"OTHER":l.model)]);
      else throw new Error(`unexpected command ${code}`);
      return rsp({ok:true});
    }
    if (url.startsWith('/api/ota?target=')) {
      const target = url.at(-1), id = target==='M'?2:1;
      const body = new Uint8Array(opt.body);
      assert.equal(body[1],id);
      const group = body[0]===11?'previous':'current';
      posts.push([target,group]); st.job_id = `job-${posts.length}`;
      st.ok = target !== fail; st.stage = st.ok ? '通过' : '写入失败';
      if (st.ok) board.set(id,pair[group].find(l=>l.board_id===id));
      if (target==='S' && st.ok) st.ble.connected=false;
      return rsp({ok:true, job_id:st.job_id});
    }
    throw new Error(`unexpected url ${url}`);
  }
  runInNewContext(js, {
    document:{readyState:'complete', getElementById:el, createElement:()=>({}), head:{appendChild(){}}, querySelector:()=>null},
    location:{hostname:'127.0.0.1'}, window:{confirm:()=>approved},
    fetch, crypto:webcrypto, MutationObserver:class{observe(){}}, AbortSignal,
    setInterval(fn){watch=fn;}, setTimeout:(fn)=>setTimeout(fn,0), clearTimeout,
  });
  await loaded; await new Promise(resolve=>setImmediate(resolve));
  const click = id=>el(id).handlers.click();
  async function scan() { st.ble.connected=true; await click('up2Scan'); }
  assert.deepEqual(commands,[]);
  assert.equal(el("btnConn").handlers.click,undefined);
  await scan(); faultActive=true; commands.length=0;
  return {el,posts,st,click,scan,watch,commands};
}

test('rolls back then advances M before S, confirms only after scan', async () => {
  const t = await simulate();
  assert.ok(t.el('up2Go').disabled && !t.el('up2Back').disabled);
  await t.click('up2Back');
  assert.deepEqual(t.posts,[['M','previous'],['S','previous']]);
  assert.match(t.el('up2Tail').textContent,/重新连接后扫描核对/);
  assert.ok(t.el('up2Go').disabled && t.el('up2Back').disabled);
  await t.scan();
  assert.match(t.el('up2Tail').textContent,/回退已核对/);
  assert.ok(!t.el('up2Go').disabled && t.el('up2Back').disabled);
  await t.click('up2Go');
  await t.scan();
  assert.deepEqual(t.posts,[['M','previous'],['S','previous'],['M','current'],['S','current']]);
  assert.match(t.el('up2Tail').textContent,/升级已核对/);
});

test('cancel, changed connection or invalid S image writes neither board', async () => {
  for (const setup of [{approved:false}, {corrupt:'ota_test/s_app_previous.bin'}, {}]) {
    const t = await simulate(setup);
    if (!Object.keys(setup).length) t.st.ble.address = '11:22:33:44:55:66';
    await t.click('up2Back'); assert.deepEqual(t.posts,[]);
  }
});

test('M failure stops before S and never reports verification', async () => {
  const t = await simulate({fail:'M'});
  await t.click('up2Back');
  assert.deepEqual(t.posts,[['M','previous']]);
  assert.match(t.el('up2Tail').textContent,/回退中止/);
});


test('confirmed M write with wrong readback never sends S', async () => {
  for (const defect of ['info-id','model-id','boot','version','crc','size','model']) {
    const t=await simulate({defect}); await t.click('up2Back');
    assert.deepEqual(t.posts,[['M','previous']],defect);
    assert.match(t.el('up2Tail').textContent,/中止/);
  }
});
test('S-only verifies skipped M before sending; never scans automatically',async()=>{
  for(const defect of ['', 'crc']) {
    const t=await simulate({sOnly:true,defect}); await t.click('up2Back');
    assert.deepEqual(t.commands,[0x20,0x22]); assert.match(t.el('up2Actual').textContent,/跳过写入/);
    assert.deepEqual(t.posts,defect?[]:[['S','previous']]);
  }
});
test('legacy backend and non-OTA busy cannot imply success',async()=>{
  const t=await simulate({policy:1}); await t.click('up2Back');
  assert.deepEqual(t.posts,[]); const msg=t.el('up2Tail').textContent; assert.match(msg,/重启/);
  t.st.ble.busy=true; await t.watch(); t.st.ble.busy=false; t.st.ok=true; await t.watch();
  assert.equal(t.el('up2Tail').textContent,msg); assert.deepEqual(t.commands,[]);
});

// Exercise the actual manual button handler independently of BLE and file parsing.
test('manual submit rejects missing policy and follows only the new job log', async () => {
  const app=readFileSync(new URL('./app.js',import.meta.url),'utf8');
  const handler=app.slice(app.indexOf('async function apiUpgrade(){'),app.indexOf('function applyNativeBle('));
  for(const policy of [undefined,2]) {
    const paths=[], logs=[];
    const ctx={window:{},LOCAL_API:true,fw:Uint8Array.of(1),running:false,apiRunning:false,apiRemote:false,
      apiLinkBusy:false,apiAvailable:true,target:'M',__session:0,device:null, refreshGo(){},syncApiState(){},
      log:(v)=>logs.push(v),$(){return {style:{}};},chip(){},stage(){},showApiProgress(){},
      apiRequest:async path=>{paths.push(path); if(path==='/api/status') return {ota_policy:policy,job_id:'a',running:false,ok:true};
        if(path.startsWith('/api/ota'))return {job_id:'a',log_start:19};
        assert.equal(path,'/api/log?since=19'); return {lines:[],total:19};}};
    await runInNewContext(handler+'; apiUpgrade()',ctx);
    if(policy===2) {assert.ok(paths.includes('/api/ota?target=M'),logs.join(' ')); assert.match(logs.join(' '),/已写入/);}
    else {assert.deepEqual(paths,['/api/status']); assert.match(logs.join(' '),/重启/);}
  }
});
