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

async function simulate({ fail = '', corrupt = '', approved = true } = {}) {
  const node = new Map();
  const el = (id) => {
    if (!node.has(id)) node.set(id, {handlers:{}, style:{}, classList:{add(){}, remove(){}},
      addEventListener(type, fn){ this.handlers[type] = fn; }});
    return node.get(id);
  };
  const frames = [], posts = [], board = new Map(pair.current.map(l=>[l.board_id,l]));
  const st = {ble:{connected:false, address:'01:02:03:04:05:06'}, running:false};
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
      const push = (c, p) => frames.push(Buffer.from([c, ...p]).toString('hex'));
      if (code===0x24) push(0x25,[1,1,6,5,4,3,2,1,2]);
      else if (code===0x20) {
        const p = Buffer.alloc(12); p.set([id,1,l.fw_major,l.fw_minor]);
        p.writeUInt32LE(l.app_crc_u32,4); p.writeUInt32LE(l.size,8); push(0x21,p);
      } else if (code===0x22) push(0x23,[id,...Buffer.from(l.model)]);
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
    setInterval(){}, setTimeout:(fn)=>setTimeout(fn,0), clearTimeout,
  });
  await loaded; await new Promise(resolve=>setImmediate(resolve));
  const click = id=>el(id).handlers.click();
  async function scan() { st.ble.connected=true; await click('up2Scan'); }
  await scan();
  return {el,posts,st,click,scan};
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
