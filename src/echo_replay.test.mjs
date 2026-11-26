import test from "node:test";
import assert from "node:assert/strict";
import { createEchoReader, echoCsv } from "./echo_replay.mjs";
import { bindEchoPanel } from "./echo_panel.mjs";

function page(index, {generation=7, count=3, status=0, timeMs=0, win=0, peaks=[]}={}) {
  const b = new Uint8Array(32), v = new DataView(b.buffer);
  b.set([0xec, index]); v.setUint32(2, generation); b.set([status,count], 6);
  v.setUint16(8, timeMs); b[10] = win;
  peaks.forEach(([cm,snr,engy], i) => {
    const at=11+i*7; b[at]=cm>>16; v.setUint16(at+1,cm&65535);
    v.setUint16(at+3,snr); v.setUint16(at+5,engy);
  });
  return b;
}
function part(req, b, i, nonce=req) { return Uint8Array.of(nonce[0],nonce[1],i, ...b.slice(i*10,i*10+10)); }
function kit(respond, options) {
  const reader=createEchoReader(req=>respond(req, reader.push), {timeoutMs:80, totalMs:900, retryMs:[], ...options});
  return reader;
}
function sendPage(req, push, val) { for (let i=0;i<4;i++) push(part(req,val,i)); }
const META=255;

test("同峰的距离 / SNR / Engy、空帧、锁定窗与 CSV 对齐", async () => {
  const indexes=[];
  const r=kit((req,push)=>{
    const index=req[2]; indexes.push(index);
    const def=[{peaks:[[15011,579,260],[65536,30200,65535]]},{timeMs:50,win:1},{timeMs:110,peaks:[[15201,659,222]]}];
    const bytes=page(index,def[index]);
    push(part(req,bytes,0,[req[0]^1,req[1]])); // 旧请求
    for (const i of [3,1,1,0,2]) push(part(req,bytes,i));
  });
  const t=await r.read();
  assert.deepEqual(indexes,[META,0,1,2,META]);
  assert.deepEqual(t.frames[0].peaks,[{cm:15011,snr:579,engy:260},{cm:65536,snr:30200,engy:65535}]);
  assert.deepEqual(t.frames[1].peaks,[]); assert.equal(t.frames[1].windowMs,300);
  assert.match(echoCsv(t),/7,1,0,1,150\.11,579,260,0/);
  for (const line of echoCsv(t).trim().split(/\r?\n/)) assert.equal(line.split(",").length,8);
});

test("换轮时拒绝拼接；最后一页之后换轮也拒绝", async () => {
  for (const changeAt of [1,4]) {
    let n=0;
    await assert.rejects(kit((req,push)=>sendPage(req,push,page(req[2],{generation:n++===changeAt?8:7,timeMs:req[2]===META?0:req[2]*50}))).read(),/快照已变化/);
  }
});

test("未松手与旧主控均有明确报错", async () => {
  await assert.rejects(kit((req,push)=>sendPage(req,push,page(META,{status:1,count:0}))).read(),/松开 SHOT/);
  await assert.rejects(kit((req,push)=>push(Uint8Array.of(req[0],req[1],255,2))).read(),/更新主控/);
});

test("缺片和内容不一致的重复分片不会返回数据", async () => {
  await assert.rejects(kit((req,push)=>{for (const i of [0,2,3]) push(part(req,page(META),i));}).read(),/分片未收齐/);
  await assert.rejects(kit((req,push)=>{push(part(req,page(META),0));push(part(req,page(META,{generation:8}),0));}).read(),/不一致/);
});

test("完整 41 帧可读，最老和最新恰好相隔 2 s", async () => {
  const r=kit((req,push)=>sendPage(req,push,page(req[2],{count:41,timeMs:req[2]===META?0:50*req[2]})));
  const t=await r.read();
  assert.equal(t.frames.length,41);assert.equal(t.frames.at(-1).timeMs,2000);
});

// 真实主控 C 页编码夹具：预扫胜出、最后一批无峰、三个同批回波和下一空帧。
test("阶段诊断页仍只读一次/帧，完整保留三个峰和 16 位质量", async () => {
  const pages = ["ecff000000020002000000e2032000c803e8138800fa006401f4006401f40200","ec000000000280c21800341086420038002c80c375001700121100008421ffff","ec010000000280c200c034500000000000008000000000000010000000000000"].map(x => Uint8Array.from(Buffer.from(x,"hex")));
  const indexes = [];
  const r = kit((req,push) => { indexes.push(req[2]); sendPage(req,push,pages[req[2] === META ? 0 : req[2] + 1]); });
  const t = await r.read();
  assert.deepEqual(indexes,[META,0,1,META]);
  assert.deepEqual(t.rules,{kind:"pilot",nearCm:800,nearEngy:200,minShots:1000,strongSnr:5000,snrNear:250,snrFar:100,splitM:500,sweepMs:100,enhanceM:500,pilotPeaks:2});
  assert.deepEqual(t.frames[0].diag,{stages:13,source:3,rangeCase:4,stop:3,scanMs:96});
  assert.deepEqual(t.frames[0].peaks,[{cm:34370,snr:56,engy:44},{cm:50037,snr:23,engy:18},{cm:65536,snr:0x8421,engy:65535}]);
  assert.equal(t.frames[1].timeMs,192);
  assert.equal(t.frames[1].diag.scanMs,97);
  assert.deepEqual(t.frames[1].peaks,[]);
  assert.match(echoCsv(t),/343\.70,56,44,0,96,13,3,4,3/);
  for (const line of echoCsv(t).trim().split(/\r?\n/)) assert.equal(line.split(",").length,13);
});

// 新三段跳段固件的真实头页(0xE3)与两帧：S0两批跳、S1一批命中，76 ms 一帧。
test("三段跳段头页带各段阈值/上限，帧里能读出命中段与经过段", async () => {
  const pages = ["ecff000000070002000001e3032000c800fa001e000a1a92229130c07d000800","ec00000000078002a000351086420038002c30c3750017001210000000000000","ec01000000078002a04c341086420038002c30c3750017001210000000000000"].map(x => Uint8Array.from(Buffer.from(x,"hex")));
  const r = kit((req,push) => sendPage(req,push,pages[req[2] === META ? 0 : req[2] + 1]));
  const t = await r.read();
  assert.deepEqual(t.rules,{kind:"3stage",nearCm:800,nearEngy:200,stageT:[250,30,10],
    stageCap:[6802,8849,12480],s1Vld:32000,div:8});
  assert.deepEqual(t.frames[0].diag,{stages:13,source:4,rangeCase:2,stop:2,scanMs:76});
  assert.equal(t.frames[0].windowMs,300);
  assert.deepEqual(t.frames[0].peaks,[{cm:34370,snr:56,engy:44},{cm:50037,snr:23,engy:18}]);
  assert.match(echoCsv(t),/343\.70,56,44,300,76,13,4,2,2/);
  for (const line of echoCsv(t).trim().split(/\r?\n/)) assert.equal(line.split(",").length,13);
});


test("S1 摘要只用空的第三峰槽，读页次数不变", async () => {
  const pairs = [[49824,58,38],[50310,50,32]], count = 6, indices = [];
  const header = page(META,{count}); header.set([0xe3,3,32,0,200],11); header[31]=2;
  const frame = (i, peaks, ms, detail) => {
    const b=page(i,{count,status:0x80,peaks,timeMs:i*50});
    const bits=13|(4<<6)|(2<<9)|(2<<12)|(ms<<15);
    b[7]|=((bits>>11)&3)<<6; b[8]|=((bits>>6)&31)<<3; b[10]|=(bits&63)<<2;
    for (let n=0;n<3;++n) b[11+n*7]|=((bits>>(13+4*n))&15)<<4;
    if (detail) b.set(detail,28);
    return b;
  };
  const pages=[frame(0,pairs.slice(0,1),139,[0xc1,0,86,47]),frame(1,pairs,138,[0xd2,0,78,52]),
    frame(2,[...pairs,[61834,0xc100,0x562f]],139),frame(3,pairs,138),
    frame(4,pairs,138,[0xc1,0,120,40]),frame(5,pairs,400,[0xc8,0,86,255])];
  const t=await kit((req,push)=>{const i=req[2]; indices.push(i); sendPage(req,push,i===META?header:pages[i]);}).read();
  assert.deepEqual(indices,[META,0,1,2,3,4,5,META]);
  assert.deepEqual(t.frames[0].s1Timing,{s0Batches:4,hitBatch:1,startMs:86,elapsedMs:47});
  assert.deepEqual(t.frames[0].peaks,[{cm:49824,snr:58,engy:38}]);
  assert.deepEqual(t.frames[1].s1Timing,{s0Batches:5,hitBatch:2,startMs:78,elapsedMs:52});
  assert.deepEqual(t.frames[2].peaks[2],{cm:61834,snr:0xc100,engy:0x562f});
  for (const i of [2,3,4]) assert.equal(t.frames[i].s1Timing,undefined);
  assert.equal(t.frames[5].s1Timing.elapsedMs,255);
  const csv=echoCsv(t); assert.match(csv,/s0_refine_engy_raw,s1_timing/);
  assert.match(csv,/S0×4 · S1 第1批 @86\+47 ms/); assert.match(csv,/@86\+≥255 ms/);
});

test("未达标的旧 E3 帧不标 S2 命中，真实 S1 达标照常标记", async (t) => {
  const previous = globalThis.document, items = new Map();
  const el = id => {
    if (!items.has(id)) items.set(id, { value:"cm", replaceChildren() { this.innerHTML = ""; }, addEventListener(name, cb) { this[name] = cb; } });
    return items.get(id);
  };
  globalThis.document = { getElementById:el };
  t.after(() => { if (previous === undefined) delete globalThis.document; else globalThis.document = previous; });
  const rules = {kind:"3stage", nearCm:800, nearEngy:200, stageT:[250,30,10], stageCap:[6802,8849,12480], s1Vld:32000, div:8};
  const frame = (index, rangeCase, stop) => ({index,timeMs:100*index,windowMs:0,peaks:[],diag:{scanMs:100,stages:13,source:0,rangeCase,stop}});
  bindEchoPanel({read:async () => ({generation:9,rules,frames:[frame(0,3,3),{...frame(1,2,2),s1Timing:{s0Batches:4,hitBatch:1,startMs:50,elapsedMs:46}}]})});
  await el("bdEchoRead").click();
  const rows = el("bdEchoRows").innerHTML;
  assert.match(rows, /未达段阈值/);
  assert.doesNotMatch(rows, /S2 命中/);
  assert.match(rows, /S1 第1批 达标/);
  assert.match(rows, /S0×4 · S1 第1批 @50\+46 ms/);
});

test("E3 v3 同帧多峰锁区分 S1 达标批、回波批，三峰不挤掉源批次", async (t) => {
  const count=2, header=page(META,{count}), mv=new DataView(header.buffer);
  header[11]=0xe3; header[31]=0x23; header[10]=4*41+2;
  mv.setUint16(8,34730);
  const pairs=[[34730,75,24],[50438,43,14]];
  const make=(i,peaks,hit,source)=>{
    const b=page(i,{count,status:0x80+9*hit+source,timeMs:132*i,peaks});
    const bits=13|(4<<6)|(2<<9)|(2<<12)|(124<<15);
    b[7]|=((bits>>11)&3)<<6; b[8]|=((bits>>6)&31)<<3; b[10]|=(bits&63)<<2;
    for(let n=0;n<3;n++) b[11+7*n]|=((bits>>(13+4*n))&15)<<4;
    return b;
  };
  const single=make(0,[[49332,94,20]],2,2), multi=make(1,[...pairs,[70000,65535,65535]],3,2);
  single.set([8,0,80,44],28);
  const indices=[];
  const trace=await kit((req,push)=>{indices.push(req[2]);sendPage(req,push,[single,multi][req[2]]??header);}).read();
  assert.deepEqual(indices,[META,0,1,META]);
  assert.equal(trace.frames[0].lock,undefined);
  assert.deepEqual(trace.frames[0].s1Timing,{s0Batches:8,hitBatch:2,startMs:80,elapsedMs:44});
  assert.deepEqual(trace.frames[1].lock,{index:1,kind:"multi",cm:34730,s1Batch:2});
  assert.equal(trace.frames[1].s1HitBatch,3);
  assert.equal(trace.frames[1].s1PeakBatch,2);
  assert.equal(trace.frames[1].windowMs,0);
  assert.deepEqual(trace.frames[1].peaks[2],{cm:70000,snr:65535,engy:65535});
  assert.equal(trace.frames[1].s1Timing,undefined);
  assert.match(echoCsv(trace),/,3,2,multi,347\.30,2\r/);
  const previous=globalThis.document, items=new Map();
  const el=id=>{if(!items.has(id))items.set(id,{value:"cm",replaceChildren(){},addEventListener(name,cb){this[name]=cb;}});return items.get(id);};
  globalThis.document={getElementById:el};
  t.after(()=>{if(previous===undefined)delete globalThis.document;else globalThis.document=previous;});
  bindEchoPanel({read:async()=>trace}); await el("bdEchoRead").click();
  const rows=el("bdEchoRows").innerHTML;
  assert.match(rows,/当帧多峰锁旗 · 347\.30 m · S1 第2批回波/);
  assert.match(rows,/4 S1 第2批<\/td><td>S1 第3批 达标/);
  assert.match(el("bdEchoStats").textContent,/有锁定/);
  mv.setUint16(8,34731);
  await assert.rejects(kit((req,push)=>sendPage(req,push,[single,multi][req[2]]??header)).read(),/锁旗摘要与触发帧不符/);
});

test("E3 v3 滑窗触发帧是远峰时显示真实的历史锁距", async () => {
  const meta=page(META,{count:1}), frame=page(0,{count:1,status:0x80,win:2,peaks:[[49715,61,24]]});
  meta[11]=0xe3; meta[31]=0x33; meta[10]=3*41+1; new DataView(meta.buffer).setUint16(8,34709);
  const trace=await kit((req,push)=>sendPage(req,push,req[2]===META?meta:frame)).read();
  assert.deepEqual(trace.frames[0].lock,{index:0,kind:"step2",cm:34709,s1Batch:3});
  assert.equal(trace.frames[0].peaks[0].cm,49715);
  assert.equal(trace.frames[0].windowMs,1000);
});

test("新版候选单独解码和导出，旧版 E3 不把它当结果峰", async () => {
  const meta = page(META, {count:2}), miss = page(0, {count:2, status:0x80});
  meta.set([0xe3,3,32,0,200], 11);
  miss[10] = 13 << 2; // 近探 → S0 → S1，同一帧的经过阶段。
  miss[11] = 0x10;   // stop=3 位于诊断位，不占峰距离。
  miss[7] |= 0x80;
  const v = new DataView(miss.buffer);
  v.setUint32(14, 321); v.setUint16(21, 27); v.setUint16(23, 153); miss[28] = 3;
  const empty = page(1, {count:2, status:0x80, timeMs:75});
  const read = () => kit((req,push) => sendPage(req,push,[miss,empty][req[2]] ?? meta)).read();
  const legacy = await read();
  assert.deepEqual(legacy.frames[0].peaks, []);
  assert.equal(legacy.frames[0].candidate, undefined);
  meta[31] = 1;
  const trace = await read();
  assert.deepEqual(trace.frames[0].peaks, []);
  assert.deepEqual(trace.frames[0].candidate, {cm:321, snr:27, engy:153, stage:3});
  assert.deepEqual(trace.frames[0].diag, legacy.frames[0].diag);
  assert.equal(trace.frames[0].windowMs, 0);
  assert.equal(trace.frames[1].candidate, undefined);
  const [header, row, blank] = echoCsv(trace).trim().split(/\r?\n/).map(s=>s.split(","));
  assert.equal(header.length, 17);
  assert.deepEqual(row.slice(3,8), ["","","","","0"]);
  assert.deepEqual(row.slice(-4), ["3","3.21","27","153"]);
  assert.deepEqual(blank.slice(-4), ["","","",""]);
});


test("E3 v2 keeps S0 preview and confirmation separate, including no-peak confirmation", async (t) => {
  const meta = page(META, {count:4});
  meta.set([0xe3,3,32,0,200], 11); meta[31] = 2;
  const frames = [0, 1, 2, 3].map(i => page(i, {count:4, status:0x80, timeMs:60*i}));
  for (let i=0; i<2; i++) {
    const v=new DataView(frames[i].buffer);
    v.setUint16(14, 0xc3e8); v.setUint16(16, 17); v.setUint16(21, 80);
    v.setUint16(23, i ? 0x95e0 : 0x8000);
    v.setUint16(28, i ? 15 : 37); v.setUint16(30, i ? 72 : 512);
  }
  new DataView(frames[3].buffer).setUint16(23, 0x8000);
  const trace = await kit((req,push) => sendPage(req,push,frames[req[2]] ?? meta)).read();
  assert.ok(trace.frames.every(f=>!f.peaks.length && !f.windowMs));
  assert.deepEqual(trace.frames[0].candidate, {cm:1000, stage:3, snr:17, engy:80});
  assert.deepEqual(trace.frames[0].refine, {cm:0, snr:37, engy:512});
  assert.deepEqual(trace.frames[1].refine, {cm:5600, snr:15, engy:72});
  assert.equal(trace.frames[2].refine, undefined);
  const [header, emptyFine, both, noFine, zeros] = echoCsv(trace).trim().split(/\r?\n/).map(s=>s.split(","));
  assert.equal(header.length,21);
  assert.deepEqual(emptyFine.slice(-8),["3","10.00","17","80","1","","37","512"]);
  assert.deepEqual(both.slice(-4),["1","56.00","15","72"]);
  assert.deepEqual(noFine.slice(-4),["","","",""]);
  assert.deepEqual(trace.frames[3].refine, {cm:0, snr:0, engy:0});
  assert.deepEqual(zeros.slice(-4), ["1","","0","0"]);
  const previous = globalThis.document, items = new Map();
  const el = id => {
    if (!items.has(id)) items.set(id, {value:"cm", replaceChildren(){this.innerHTML="";}, addEventListener(name,cb){this[name]=cb;}});
    return items.get(id);
  };
  globalThis.document = {getElementById:el};
  t.after(() => { if (previous === undefined) delete globalThis.document; else globalThis.document = previous; });
  bindEchoPanel({read:async () => trace});
  await el("bdEchoRead").click();
  assert.match(el("bdEchoRows").innerHTML, /未解出峰 · 跑 5 批 · 最高能量在第 2 批<\/td><td>—<\/td><td>—<\/td><td>512<\/td>/);
  assert.match(el("bdEchoRows").innerHTML, /未解出峰 · 跑 0 批 · 最高能量在第 — 批<\/td><td>—<\/td><td>—<\/td><td>0<\/td>/);
});


test("41 帧：头忙、途中缺片和副板超时、尾页忙均只重试当前页", async () => {
  const seen = new Map(), requests = [], retryNotes = [];
  let stale;
  const r=kit((req,push)=>{
    const i=req[2], n=(seen.get(i)||0)+1;
    seen.set(i,n); requests.push((req[0]|req[1]<<8));
    const val=page(i,{count:41,timeMs:i===META?0:50*i});
    if (i===META && (n===1 || n===3)) return sendPage(req,push,page(META,{status:1,count:0}));
    if (i===17 && n===1) { stale = part(req,val,1); return push(part(req,val,0)); }
    if (i===17) push(stale);
    if (i===27 && n===1) return push(Uint8Array.of(req[0],req[1],255,1));
    sendPage(req,push,val);
  }, {retryMs:[1,2]});
  const trace = await r.read((_,__,note)=>{if(note) retryNotes.push(note);});
  assert.equal(trace.frames.length,41);
  assert.equal(trace.frames.at(-1).timeMs,2000);
  assert.equal(seen.get(META),4);
  assert.equal(seen.get(17),2);
  assert.equal(seen.get(27),2);
  assert.equal(new Set(requests).size,requests.length);
  for (const word of [/松开 SHOT/, /分片未收齐/, /副板等待主控/]) assert.match(retryNotes.join(" "),word);
});

test("诊断头帧不一致先重读，再降级为同一快照的基础 CSV", async () => {
  for (const resolves of [true,false]) {
    const meta=page(META,{count:1}); meta[11]=0xe3; meta[31]=2;
    let reads=0;
    const r=kit((req,push)=>sendPage(req,push,req[2]===META?meta:
      page(0,{count:1,status:++reads>=2 && resolves ? 0x80:0,peaks:[[1234,7,8]]})),{retryMs:[1]});
    const trace=await r.read();
    assert.equal(reads,2);
    assert.equal(trace.frames[0].peaks[0].cm,1234);
    if (resolves) {
      assert.equal(trace.rules.candidateV,2); assert.equal(trace.diagnosticWarning,undefined);
    } else {
      assert.equal(trace.rules,null); assert.equal(trace.frames[0].diag,null);
      assert.match(trace.diagnosticWarning,/0xE3.*第 1 帧/);
      assert.equal(echoCsv(trace).trim().split(/\r?\n/)[0].split(",").length,8);
    }
  }
});

test("未知诊断头保留基础数据；同代号但首尾诊断参数变化仍拒绝", async () => {
  const meta=page(META,{count:1}); meta[11]=0xe4;
  const ext=page(0,{count:1,status:0x80,peaks:[[3011,39,12]]});
  const trace=await kit((req,push)=>sendPage(req,push,req[2]===META?meta:ext)).read();
  assert.match(trace.diagnosticWarning,/0xE4/);
  assert.deepEqual(trace.frames[0].peaks,[{cm:3011,snr:39,engy:12}]);
  const first=page(META,{count:1}), last=page(META,{count:1});
  first[11]=last[11]=0xe3; first[31]=1; last[31]=2;
  let heads=0;
  await assert.rejects(kit((req,push)=>sendPage(req,push,req[2]===META?(heads++?last:first):ext)).read(),/诊断头在读取期间变化/);
});

test("忙后代号变化不拼接；持续忙明确给出失败位置", async () => {
  let n=0;
  await assert.rejects(kit((req,push)=>{
    const i=req[2];
    sendPage(req,push,page(i,i===META?{count:1}:n++?{count:1,generation:8}:{status:1,count:0}));
  },{retryMs:[1]}).read(),/快照已变化/);
  await assert.rejects(kit((req,push)=>sendPage(req,push,page(META,{status:1,count:0})),{retryMs:[1]}).read(),
    /读取快照头.*主控仍在测距.*松开 SHOT/);
});

test("重读失败保留上一个可导出的快照", async (t) => {
  const previous=globalThis.document, items=new Map();
  const el=id=>{
    if(!items.has(id)) items.set(id,{value:"cm",replaceChildren(){this.innerHTML="";},addEventListener(name,cb){this[name]=cb;}});
    return items.get(id);
  };
  globalThis.document={getElementById:el};
  t.after(()=>{ if(previous===undefined) delete globalThis.document; else globalThis.document=previous; });
  let reads=0;
  bindEchoPanel({read:async ()=>{
    if(reads++) throw new Error("副板等待主控回波页超时。");
    return {generation:9,rules:null,frames:[{index:0,timeMs:0,windowMs:0,peaks:[{cm:1234,snr:1,engy:2}]}]};
  }});
  await el("bdEchoRead").click();
  await el("bdEchoRead").click();
  assert.match(el("bdEchoStatus").textContent,/已保留上次快照 9/);
  assert.match(el("bdEchoRows").innerHTML,/12\.34/);
  assert.equal(el("bdEchoCsv").disabled,false);
});


test("两点距只读索引：同轮值、负高差、无效坡度及两个栈水位", async () => {
  const p = new Uint8Array(32), v = new DataView(p.buffer);
  p.set([0xec, 0x29, 1, 0x80 | 3 | (2 << 2) | (3 << 4)]);
  v.setUint16(4, 21); v.setUint16(6, 21);
  const cm = (at, n) => {p[at] = n >> 16; v.setUint16(at + 1, n & 65535);};
  [1250, 0x800000, -120, 0, 990, -120].forEach((n, i) => cm(8 + i*3,n));
  v.setUint16(26, 712); v.setUint16(28, 0xffff);
  const r = kit((req, push) => {assert.equal(req[2], 0x29); sendPage(req, push, p);});
  const snap = await r.readTwoPt();
  assert.equal(snap.same,true);
  assert.deepEqual(snap.meas,[12.5,null,-1.2]);
  assert.deepEqual(snap.ui,[{state:3,value:0},{state:2,value:null},{state:3,value:-1.2}]);
  assert.deepEqual(snap.stackBytes,[712,null]);
  v.setUint16(6,20); p[30]=1;
  const stale=await r.readTwoPt();
  assert.equal(stale.same,false); assert.equal(stale.legMismatch,true);
  p[2]=2;
  await assert.rejects(r.readTwoPt(), /格式或版本/);
});


test("原始两点：保留负开方参数，网页重算并拒绝跨轮拼接", async () => {
  const diag = new Uint8Array(32), d = new DataView(diag.buffer);
  diag.set([0xec,0x29,1]); d.setUint16(4,21);
  const raw = new Uint8Array(32), v = new DataView(raw.buffer);
  raw.set([0xec,0x2a]); v.setUint16(2,21);
  [20,1.09,0,20,-1.4885,0,-0.00006103515625].forEach((x,i)=>v.setFloat32(4+i*4,x));
  const seen=[];
  const r = kit((req,push)=> { seen.push(req[2]); sendPage(req,push,req[2]===0x29?diag:raw); });
  const got=await r.readTwoPt(true);
  assert.deepEqual(seen,[0x29,0x2a]);
  assert.ok(got.input.horizontalSq < 0);
  assert.ok(Math.abs(got.input.recalc.distance-0.90)<0.001);
  assert.ok(Math.abs(got.input.recalc.h+0.90)<0.001);
  v.setUint16(2,22);
  const stale=await r.readTwoPt(true);
  assert.equal(stale.input,undefined); assert.match(stale.inputWarning,/未拼接/);
});

test("旗杆快照区分有效距离、无效坡度、失败帧与 boot 空页", async () => {
  const b=new Uint8Array(32), v=new DataView(b.buffer);
  b.set([0xec,0x2b,1,0x87]);
  v.setUint16(4,0xffff); v.setUint16(6,3); v.setFloat32(8,17.5); v.setFloat32(12,NaN);
  b[16]=3|(2<<2);
  const r=kit((req,push)=>{assert.equal(req[2],0x2b);sendPage(req,push,b);});
  assert.deepEqual(await r.readFlag(),{seq:65535,failures:3,ok:true,locked:true,dip:true,meas:[17.5,null],ui:[{state:3,value:17.5},{state:2,value:null}]});
  b[3]=0x84; b[16]=2|(2<<2);
  assert.equal((await r.readFlag()).meas,null);
  b[3]=0;
  assert.equal(await r.readFlag(),null);
});
