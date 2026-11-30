import test from "node:test";
import assert from "node:assert/strict";
import { T, MF, WHY, CAP_SWEEP_FINAL, FINAL_BYTES, FINAL_ID, makeFrame, createTunnel, classify, openCommand, histCommand, rawCommand, RAW161_CAP, CAP_HIST } from "./dbg_tunnel.mjs";

/* 造一条 MEAS 记录载荷（22 B 小端，和固件 dbg_meas_rec_t 一致） */
function measPayload({ frameNo = 1, stage = 0, batch = 1, shots = 128, dist = 0, engy = 0, snr = 0, flags = 0, stop = 2, bins = new Array(8).fill(0) }) {
  const p = new Uint8Array(22);
  p[0] = frameNo & 0xff; p[1] = frameNo >> 8;
  p[2] = stage; p[3] = batch;
  p[4] = shots & 0xff; p[5] = shots >> 8;
  p[6] = dist & 0xff; p[7] = dist >> 8;
  p[8] = engy & 0xff; p[9] = engy >> 8;
  p[10] = snr & 0xff; p[11] = snr >> 8;
  p[12] = flags; p[13] = stop;
  p.set(bins, 14);
  return p;
}

test("OPEN 帧带正确帧头和校验", () => {
  const f = openCommand(0x1234);
  assert.equal(f[0], 0xaa); assert.equal(f[1], 0x55); assert.equal(f[2], 0x44); assert.equal(f[3], 0x47);
  assert.equal(f[4] & 0x0f, T.OPEN);
  assert.equal(f[5], 0x34); assert.equal(f[6], 0x12);
  assert.equal(f.length, 12);
});

test("半帧分两次喂进来也能拼回来", () => {
  const tun = createTunnel();
  const frame = makeFrame(T.MEAS, 0x1234, 1, measPayload({ frameNo: 7, dist: 812 }));
  tun.push(frame.slice(0, 7));
  assert.equal(tun.state.frames.size, 0, "半帧不该产出记录");
  tun.push(frame.slice(7));
  const f = tun.state.frames.get(7);
  assert.ok(f, "整帧到达后应有第 7 发");
  assert.equal(f.records.length, 1);
  assert.equal(f.records[0].distCm, 812);
});

test("坏校验的帧被丢掉并计数", () => {
  const tun = createTunnel();
  const frame = makeFrame(T.MEAS, 0x1234, 1, measPayload({ frameNo: 9 }));
  frame[frame.length - 1] ^= 0xff;
  tun.push(frame);
  assert.equal(tun.state.frames.size, 0);
  assert.equal(tun.state.badFrames, 1);
});

test("READY 置会话并带到状态上", () => {
  const tun = createTunnel();
  tun.push(makeFrame(T.READY, 0x1234, 0, new Uint8Array([1, 224, 0, 8, 0, 0])));
  assert.equal(tun.state.ready, true);
  assert.equal(tun.state.active, true);
  assert.equal(tun.state.session, 0x1234);
});

test("ALIVE 带出丢包与待发计数", () => {
  const tun = createTunnel();
  tun.push(makeFrame(T.ALIVE, 1, 0, new Uint8Array([0x10, 0x00, 0x05, 0x00, 3, 3])));
  assert.equal(tun.state.pending, 16);
  assert.equal(tun.state.drops, 5);
});

test("同一个测距帧号的多批记录归到一发里", () => {
  const tun = createTunnel();
  tun.push(makeFrame(T.MEAS, 1, 1, measPayload({ frameNo: 3, batch: 1, shots: 128, engy: 900, flags: MF.HAS_PEAK })));
  tun.push(makeFrame(T.MEAS, 1, 2, measPayload({ frameNo: 3, batch: 2, shots: 256, engy: 1500, flags: MF.HAS_PEAK })));
  const f = tun.state.frames.get(3);
  assert.equal(f.records.length, 2);
  assert.equal(f.records[1].shots, 256);
  assert.equal(f.records[1].engy, 1500);
});

test("未带帧号的文本只保留在会话日志里", () => {
  const tun = createTunnel();
  const txt = new TextEncoder().encode("[MEAS] pilot engy=900\n");
  tun.push(makeFrame(T.MEAS, 1, 1, measPayload({ frameNo: 5 })));
  tun.push(makeFrame(T.TEXT, 1, 2, txt));
  assert.ok(tun.log.some((l) => l.includes("pilot engy=900")));
  assert.equal(tun.state.frames.get(5).text.length, 0);
});

test("逐批抓图：接单、每批一条 189 B 整图、帧尾带批数", () => {
  const tun = createTunnel(), sid = 0x2345, id = 0x3456;
  tun.push(makeFrame(T.READY, sid, 0, Uint8Array.of(1, 224, 128, 8, CAP_HIST, 2)));
  assert.equal(rawCommand(sid, id).length + 7, 19);
  assert.equal(rawCommand(sid, id, true)[8] & 0x80, 0x80, "停止用高位请求号（seq 小端，高字节在 8）");
  tun.push(makeFrame(T.HIST_STATE, sid, 1, Uint8Array.of(0x56, 0x34, 1, 0, 0, 0, 0, 2, 0)));
  assert.equal(tun.state.capture.code, 1);

  /* 一批一条：请求号2 + 参数26 + 161 B */
  const item = new Uint8Array(189);
  const dv = new DataView(item.buffer);
  dv.setUint16(0, 0x3456, true);
  dv.setUint16(2, 7, true);        /* frame */
  dv.setUint8(4, 3);               /* batch */
  dv.setUint8(5, 2);               /* phase */
  dv.setUint8(6, 5);               /* resolution */
  dv.setUint16(7, 12, true);       /* startDelay */
  dv.setFloat32(9, 4.16378, true); /* tdc cm/code */
  dv.setUint16(13, 128, true);     /* shots */
  dv.setUint16(15, 384, true);     /* added */
  dv.setUint8(17, 1);              /* valid */
  dv.setUint32(18, 810, true);     /* dist cm */
  dv.setUint16(22, 10000, true);
  dv.setUint16(24, 55, true);
  dv.setUint16(26, 16000, true);
  /* 161 B = 头 1 + 5 段；第 0 段 bin1_loc=2044，第 7 个 bin 放 250 → 绝对 bin 6 */
  const h0 = 2 + 26;
  item[h0 + 1] = 0x07; item[h0 + 2] = 0xFC;      /* raw[1..2] = bin1_loc */
  item[h0 + 3 + 2 * 7] = 0; item[h0 + 4 + 2 * 7] = 250;  /* raw[17..18] = bin7 */
  tun.push(makeFrame(T.HIST_ACC, sid, 2, item));
  const g = tun.frames.get(7);
  assert.equal(g.batches.length, 1);
  assert.equal(g.batches[0].batch, 3);
  assert.equal(g.batches[0].distCm, 810);
  assert.equal(g.batches[0].shots, 128);
  assert.ok(g.batches[0].points.length > 0);
  assert.equal(g.batches[0].peakVal, 250);
  assert.equal(g.batches[0].peakBin, (2044 + 7) & 2047);
  assert.ok(Math.abs(g.batches[0].peakM - ((((2044 + 7) & 2047) * 32 + 12 * 32) * 4.16378) / 100) < 0.01);
});



test("HIST_DS 140：带上分辨率/tdc/每点 bin 数", () => {
  const tun = createTunnel();
  tun.push(makeFrame(T.READY, 1, 0, Uint8Array.of(1, 224, 128, 8, CAP_HIST, 2)));
  const pl = new Uint8Array(140);
  pl[0] = 7; pl[2] = 2; pl[3] = 3; pl[8] = 0; pl[9] = 0xa0; pl[10] = 0x01; pl[11] = 0;
  for (let i = 0; i < 128; i++) pl[12 + i] = i & 0xff;
  tun.push(makeFrame(T.HIST_DS, 1, 1, pl));
  const g = [...tun.state.frames.values()].pop();
  assert.equal(g.histPpb, 2);
  assert.equal(g.histRes, 0);
  assert.ok(Math.abs(g.histTdc - 4.16) < 1e-6, "tdc 416 -> 4.16 cm");
  assert.equal(g.hist.length, 128);
});

test("导出：一帧一列，含 ENG/SNR 和封顶标记", async () => {
  const { bindTunnelPanel } = await import("./dbg_tunnel_panel.mjs");
  const els = {}; const mk = (id) => (els[id] = els[id] || { style: {}, textContent: "", disabled: false,
    appendChild() {}, addEventListener(_, fn) { this.click = fn; }, getContext: () => null,
    getBoundingClientRect: () => ({ left: 0, width: 800 }), closest: () => null, getClientRects: () => [1], contains: () => true });
  const oldDoc = globalThis.document, oldInt = globalThis.setInterval, oldURL = globalThis.URL, oldBlob = globalThis.Blob;
  let csv = "";
  globalThis.document = { hidden: false, createElement: (tag) => (tag === "a" ? { click() {}, set href(v) { this._h = v; } } : mk(tag)),
    getElementById: (id) => mk(id) };
  globalThis.setInterval = () => 0;
  globalThis.Blob = class { constructor(parts) { csv = parts.join(""); } };
  globalThis.URL = { createObjectURL: () => "blob:x" };
  try {
    const tun = createTunnel();
    bindTunnelPanel(tun, async () => {});
    tun.push(makeFrame(T.READY, 1, 0, Uint8Array.of(1, 224, 128, 8, CAP_HIST, 2)));
    const item = new Uint8Array(189); const dv = new DataView(item.buffer);
    dv.setUint16(2, 9, true); dv.setUint8(4, 1); dv.setUint8(6, 0);
    dv.setFloat32(9, 4.16378, true); dv.setUint16(13, 128, true); dv.setUint16(18, 810, true);
    dv.setUint16(24, 372, true);
    const h0 = 28; item[h0 + 2] = 200; item[h0 + 30] = 200;
    tun.push(makeFrame(T.HIST_ACC, 1, 1, item));
    els.bdTunExport.click();
    assert.ok(csv.length > 0, "只有结算局部图也能导出");
    assert.match(csv, /local_hist_hex/);
    for (const frame of [9, 10]) {
      for (let seg = 0; seg < 6; seg++) {
        const p = new Uint8Array(144);
        p.set([frame, 0, 1, seg, 0, 0, 0, 0, 0, 0xa0, 1, 0]);
        if (frame === 9 && seg === 0) p[16] = 255;
        tun.push(makeFrame(T.HIST_DS, 1, seg + 2, p));
      }
    }
    els.bdTunExport.click();
    const lines = csv.trim().split("\n");
    assert.equal(lines[0], "bin,distance_m,frame_9,frame_10");
    assert.ok(lines.includes("engy,,0,"));
    assert.ok(lines.includes("snr,,372,"));
    assert.ok(lines.includes("0,0.0000,CLIPPED,0"));
    const local = lines.indexOf("local_bin,distance_m,frame_9,frame_10");
    assert.equal(lines[local - 2], "721,29.9936,0,0");
    assert.match(lines[local + 1], /^local_hist_hex,,0x[0-9a-f]{322},$/);
    assert.ok(lines.slice(local).includes("200,8.3276,0,"), "窗口内零计数；未收到局部图的帧留空");
    assert.ok(lines.slice(local).includes("213,8.8689,200,"), "局部计数不走全图压缩");

    const low = finalPayload({ frame: 11, why: WHY.LOW_SNR, distCm: 0, softCm: 0, endPhase: 4, bins: [] });
    low.fill(0, 28, 189);  // 采到了原始 161 B，但芯片没返回任一可解码窗口
    tun.push(makeFrame(T.HIST_ACC, 1, 8, low));
    tun.push(makeFrame(T.HIST_ACC, 1, 9, finalPayload({ frame: 12, why: WHY.NO_PEAK, distCm: 0, withRaw: false })));
    assert.equal(tun.frames.get(11).final.why, WHY.LOW_SNR);
    assert.equal(tun.frames.get(11).final.sample.points.length, 0, "不把空窗当零波形");
    els.bdTunExport.click();
    const mixed = csv.trim().split("\n");
    assert.equal(mixed[0], "bin,distance_m,frame_9,frame_10,frame_11", "全图不能挡住失败帧原始数据，无包不编造列");
    assert.ok(mixed.includes("kind,,full_0_30m,full_0_30m,final_window"));
    assert.ok(mixed.includes("why,,,,SNR 低于跳线"));
    assert.ok(mixed.find((s) => s.startsWith("local_hist_hex,")).endsWith("0x" + "00".repeat(161)));
    assert.ok(mixed.includes("0,0.0000,CLIPPED,0,"), "没有收到的格留空，不补 0");
  } finally {
    globalThis.document = oldDoc; globalThis.setInterval = oldInt;
    globalThis.URL = oldURL; globalThis.Blob = oldBlob;
  }
});

test("HIST_REQ 命令带阶段/批号/偏移", () => {
  const f = histCommand(0x1234, 0, 2, 161);
  assert.equal(f[4] & 0x0f, T.HIST_REQ);
  assert.equal(f[9], 4);
  assert.equal(f[10], 0); assert.equal(f[11], 2);
  assert.equal(f[12], 161 & 0xff); assert.equal(f[13], 161 >> 8);
});

test("classify 区分四种结局", () => {
  assert.equal(classify({ flags: MF.SCAN_FAILED }), "采集失败");
  assert.equal(classify({ flags: 0 }), "无峰");
  assert.equal(classify({ flags: MF.HAS_PEAK | MF.REJECTED }), "有峰被拒");
  assert.equal(classify({ flags: MF.HAS_PEAK | MF.HIT }), "命中");
});


test("production sender routes native BLE writes through /api/raw", async () => {
  const { readFileSync } = await import("node:fs");
  const { runInNewContext } = await import("node:vm");
  const source = readFileSync(new URL("./board.js", import.meta.url), "utf8");
  const block = name => source.slice(source.indexOf(`  ${name}`), source.indexOf("\n  }", source.indexOf(`  ${name}`)) + 4);
  let request;
  const context = { Uint8Array, AbortSignal, window: {__J51NG: {connected: () => false}}, API_MODE: true,
    debugWrites: 0, pollPending: null, fetch: async (url, options) => {request = {url, options}; return {ok: true};} };
  const init = ["function buildFrame", "async function apiSend", "async function sendDebugFrame"].map(block).join("\n");
  const send = runInNewContext(`${init}\nsendDebugFrame`, context);
  const inner = openCommand(0x1234);
  await send(0x2c, inner);
  assert.equal(request.url, "/api/raw");
  assert.equal(request.options.method, "POST");
  const f = request.options.body;
  assert.deepEqual(Array.from(f.subarray(0, 5)), [0x53, 0xa2, 15, 0, 0x2c]);
  assert.deepEqual(f.subarray(5, -2), inner);
  assert.equal(f.at(-2) | f.at(-1) << 8, f.subarray(0, -2).reduce((a,b) => a+b, 0));
  assert.equal(context.debugWrites, 0);
  context.window.__J51NG = {connected: () => true, send: async (code, frame) => {request = {code, frame};}};
  await send(0x2c, inner);
  assert.equal(request.code, 0x2c);
  assert.deepEqual(request.frame, f);
});

test("panel keeps OPEN error visible and accepts matching READY", async () => {
  const { bindTunnelPanel } = await import("./dbg_tunnel_panel.mjs");
  let click, fail = true, sid;
  const status = {};
  const elements = {bdTunnel: {}, bdTunStatus: status, bdTunOpen: {addEventListener: (_, fn) => {click = fn;}}};
  const oldDoc = globalThis.document, oldInterval = globalThis.setInterval;
  globalThis.document = {getElementById: id => elements[id]}; globalThis.setInterval = () => 0;
  const tunnel = createTunnel();
  try {
    const { render } = bindTunnelPanel(tunnel, async (code, inner) => {
      assert.equal(code, 0x2c);
      assert.equal(inner[4], 0x11);
      sid = inner[5] | inner[6] << 8;
      if (fail) throw new Error("测试未连接");
    });
    await click(); render(); assert.match(status.textContent, /发送失败.*测试未连接/);
    fail = false; await click(); render(); assert.match(status.textContent, /等待主控 READY/);
    tunnel.push(makeFrame(T.READY, sid, 0, Uint8Array.of(1, 224))); render();
    assert.match(status.textContent, /调试中/);
  } finally { globalThis.document = oldDoc; globalThis.setInterval = oldInterval; }
});

test("preview keeps narrow peaks with at most 24 bars", async () => {
  const { previewMaxBuckets } = await import("./dbg_tunnel_panel.mjs");
  const samples = new Uint8Array(161); samples[159] = 250;
  const bins = previewMaxBuckets(samples);
  assert.equal(bins.length, 24);
  assert.equal(bins.at(-1).peak, 250);
  assert.equal(bins.at(-1).to, 161);
  assert.deepEqual(previewMaxBuckets([]), []);
});

test("panel does not rebuild unchanged or hidden measurement view", async () => {
  const { bindTunnelPanel } = await import("./dbg_tunnel_panel.mjs");
  const tunnel = createTunnel();
  let writes = 0, visible = true;
  const elements = {bdTunnel: {getClientRects: () => visible ? [1] : []}, bdTunStatus: {},
    bdTunTable: {set innerHTML(_) { writes++; }}};
  const oldDoc = globalThis.document, oldInterval = globalThis.setInterval;
  globalThis.document = {getElementById: id => elements[id]}; globalThis.setInterval = () => 0;
  try {
    const { render } = bindTunnelPanel(tunnel);
    render(); render(); assert.equal(writes, 1);
    tunnel.push(makeFrame(T.ALIVE, 1, 0, new Uint8Array(6))); render(); assert.equal(writes, 1);
    visible = false; tunnel.reset(); render(); assert.equal(writes, 1);
    visible = true; render(); assert.equal(writes, 2);
  } finally { globalThis.document = oldDoc; globalThis.setInterval = oldInterval; }
});

test("HIST_DS keeps all 128 points for the plot", () => {
  const tun = createTunnel();
  const pts = new Uint8Array(128); pts[40] = 200; pts[41] = 255;
  const payload = Uint8Array.of(7, 0, 0, 3, 0xA0, 0x03, 0x9F, 0x00, ...pts); /* + peakBin=928 distCm=159 */
  tun.push(makeFrame(T.HIST_DS, 0x1234, 0, payload));
  const g = tun.state.frames.get(7);
  assert.equal(g.hist.length, 128);
  assert.equal(g.histKind, "ds");
  assert.equal(Math.max(...g.hist), 255);
});


test("旧版 132 B 抽点包也保留全部 128 点", () => {
  const tun = createTunnel(), pts = Uint8Array.from({length: 128}, (_, i) => i);
  tun.push(makeFrame(T.HIST_DS, 0x1234, 0, Uint8Array.of(7, 0, 0, 1, ...pts)));
  assert.deepEqual(tun.frames.get(7).hist, pts);
});

test("面板在还没有任何一帧时也能渲染，不会因空帧抛异常", async () => {
  const { bindTunnelPanel } = await import("./dbg_tunnel_panel.mjs");
  const mk = () => ({ style:{}, textContent:"", disabled:false, appendChild(){}, addEventListener(){},
    getContext:()=>null, getBoundingClientRect:()=>({left:0,width:800}), closest:()=>null,
    getClientRects:()=>[1], contains:()=>true });
  const status = mk();
  const oldDoc = globalThis.document, oldI = globalThis.setInterval;
  globalThis.document = { hidden:false, createElement:mk,
    getElementById: (id) => (id === "bdTunnel" ? mk() : id === "bdTunStatus" ? status : mk()) };
  globalThis.setInterval = () => 0;
  try {
    const tun = createTunnel();
    const { render } = bindTunnelPanel(tun, async () => {});
    render(); render();                       /* 空表：这是原来抛 null.width 的场景 */
    tun.push(makeFrame(T.READY, 0x1234, 0, Uint8Array.of(1, 224, 128, 8, CAP_HIST, 0)));
    render();                                 /* 有会话、无图 */
    assert.equal(typeof status.textContent, "string");
  } finally { globalThis.document = oldDoc; globalThis.setInterval = oldI; }
});

test("面板只画收齐六段的 0–30 m 图，不回退到 128 点或局部图", async () => {
  const { bindTunnelPanel } = await import("./dbg_tunnel_panel.mjs");
  const labels = [];
  const ctx = new Proxy({ fillText: (s) => labels.push(String(s)), createLinearGradient: () => ({ addColorStop() {} }) }, {
    get: (target, key) => target[key] ?? (() => {}),
  });
  const mk = () => ({ style: {}, textContent: "", innerHTML: "", appendChild() {}, addEventListener() {},
    getContext: () => ctx, closest: () => null, getClientRects: () => [1], contains: () => true });
  const els = new Map();
  const oldDoc = globalThis.document, oldI = globalThis.setInterval, oldWin = globalThis.window;
  globalThis.document = { hidden: false, createElement: mk, getElementById(id) {
    if (!els.has(id)) els.set(id, mk()); return els.get(id);
  } };
  globalThis.window = { devicePixelRatio: 1 };
  globalThis.setInterval = () => 0;
  try {
    const tun = createTunnel();
    const { render, collectViews } = bindTunnelPanel(tun, async () => {});
    function ds(no, ppb, seg) {
      const p = new Uint8Array(144);
      p.set([no, 0, ppb, seg, 0, 0, 0, 0, 0, 0xa0, 1, 0]);
      p.fill(5, 16);
      tun.push(makeFrame(T.HIST_DS, 1, seg, p));
    }
    ds(7, 6, 0);
    for (const seg of [5, 0, 1, 1, 3, 4]) ds(7, 1, seg);
    render();
    const table = els.get("bdTunTable");
    assert.doesNotMatch(table.innerHTML, /tunRow/);
    assert.match(table.innerHTML, /收齐 6 段/);
    ds(7, 1, 2);
    ds(8, 6, 0);
    render();
    assert.equal((table.innerHTML.match(/tunRow/g) || []).length, 1);
    assert.match(table.innerHTML, /#7.*全图 0–30 m/);
    assert.doesNotMatch(table.innerHTML, /#8|B0|B1/);
    assert.ok(labels.includes("0") && labels.includes("30"));
    assert.equal(collectViews().find(v => v.full30).raw.length, 768);
    tun.frames.clear(); tun.updates.data++;
    render();
    assert.match(labels.at(-1), /等待完整全图/);
  } finally { globalThis.document = oldDoc; globalThis.setInterval = oldI; globalThis.window = oldWin; }
});

/* 结算包：id=1 + 28 B 批头 + 161 B 本批原图 + 34 B 结算（新布局）。 */
function finalPayload({ frame = 12, why = WHY.FB2, distCm = 932, libCm, softCm = 932, peakRaw = 7, peakVal = 900,
  snr = 309, gate = 250, jump = 4, ms = 612, endPhase = 5, done = 3, plan = 11, flags = 0x04,
  withRaw = true, bins = [[7, 500]] }) {
  const head = 28, tail = withRaw ? FINAL_BYTES : FINAL_BYTES;
  const p = new Uint8Array(head + (withRaw ? 161 : 0) + tail);
  const v = new DataView(p.buffer);
  if (libCm === undefined) libCm = why === WHY.LIB ? distCm : 0;
  v.setUint16(0, FINAL_ID, true);
  v.setUint16(2, frame, true);      /* 批头里的帧号 */
  v.setUint8(4, 52); v.setUint8(5, endPhase);
  v.setUint8(6, 5); v.setUint16(7, 0, true); v.setFloat32(9, 133.24, true);  /* RES5 */
  v.setUint16(13, 128, true); v.setUint16(15, 6656, true);
  v.setUint8(17, 0); v.setUint32(18, 0, true);
  v.setUint16(22, 0, true); v.setUint16(24, snr, true); v.setUint16(26, 36000, true);
  if (withRaw) {
    p[head + 1] = 0x00; p[head + 2] = 0xF8;      /* bin1_loc = 248 */
    for (const [bin, val] of bins) {
      const i = bin - 248;
      p[head + 3 + 2 * i] = val >> 8; p[head + 4 + 2 * i] = val & 0xff;
    }
  }
  const o = p.length - FINAL_BYTES;
  /* +0 why +1 段 +2 掩码 +3 标志 | +4 出数线 +6 跳线 | +8 峰位 +10 峰值
     +12 用时 +14 SNR | +16 最终 +20 库 +24 软件 +28 发数 | +32 已跑 +33 计划 */
  v.setUint8(o, why); v.setUint8(o + 1, endPhase); v.setUint8(o + 2, 1); v.setUint8(o + 3, flags);
  v.setUint16(o + 4, gate, true); v.setUint16(o + 6, jump, true);
  v.setUint16(o + 8, peakRaw, true); v.setUint16(o + 10, peakVal, true);
  v.setUint16(o + 12, ms, true); v.setUint16(o + 14, snr, true);
  v.setUint32(o + 16, distCm, true); v.setUint32(o + 20, libCm, true);
  v.setUint32(o + 24, softCm, true); v.setUint32(o + 28, 3072, true);
  v.setUint8(o + 32, done); v.setUint8(o + 33, plan);
  return p;
}

test("结算包：一帧一条，带本批原图，没收到的格不补零", () => {
  const tun = createTunnel();
  tun.push(makeFrame(T.READY, 0x55, 0, Uint8Array.of(1, 224, 128, 8, CAP_SWEEP_FINAL, 2)));
  tun.push(makeFrame(T.HIST_ACC, 0x55, 1, finalPayload({ frame: 12, peakRaw: 250, bins: [[250, 500], [252, 40]] })));
  const f = tun.state.frames.get(12);
  assert.equal(f.final.why, WHY.FB2);
  assert.equal(f.final.distCm, 932);
  assert.equal(f.final.snr, 309);
  assert.equal(f.final.gate, 250);
  assert.equal(f.final.jumpGate, 4);
  assert.equal(f.final.softCm, 932);
  assert.equal(f.final.done, 3);
  assert.equal(f.final.plan, 11);
  assert.equal(f.final.peakRaw, 250, "峰位原值照原样上报");
  assert.ok(f.final.sample, "带 161 B 时有波形");
  const bins = f.final.sample.points.map((p) => p.bin);
  assert.deepEqual(bins, Array.from({ length: 15 }, (_, i) => 248 + i), "只出现真正收到的那一个窗口");
  const at = (b) => f.final.sample.points.find((p) => p.bin === b).val;
  assert.equal(at(250), 500); assert.equal(at(252), 40);
  assert.equal(f.final.sample.points.filter((p) => p.val === 0).length, 13, "窗口内的 0 是真实计数，保留");
  assert.ok(!bins.includes(7) && !bins.includes(2047), "没收到的格不补零");
});

test("结算包：w=15 图峰兜底要能解析，不能当未知原因丢掉", () => {
  const tun = createTunnel();
  tun.push(makeFrame(T.READY, 0x55, 0, Uint8Array.of(1, 224, 192, 8, CAP_SWEEP_FINAL | CAP_HIST, 2)));
  tun.push(makeFrame(T.HIST_ACC, 0x55, 1, finalPayload({ frame: 31, why: WHY.GRAPH, distCm: 965, softCm: 965, peakRaw: 224, peakVal: 26 })));
  const f = tun.state.frames.get(31);
  assert.equal(f.final.why, WHY.GRAPH);
  assert.equal(f.final.distCm, 965);
  assert.ok(f.final.sample, "图峰兜底也要带样本");
});

test("结算包：没有波形时 sample 为空，也不拿上一帧顶替", () => {
  const tun = createTunnel();
  tun.push(makeFrame(T.READY, 0x55, 0, Uint8Array.of(1, 224, 128, 8, CAP_SWEEP_FINAL, 2)));
  tun.push(makeFrame(T.HIST_ACC, 0x55, 1, finalPayload({ frame: 13, why: WHY.FAULT, distCm: 0, softCm: 0, withRaw: false })));
  const f = tun.state.frames.get(13);
  assert.equal(f.final.why, WHY.FAULT);
  assert.equal(f.final.sample, null);
  assert.equal(f.final.distCm, 0);
});

test("结算帧一行：没出距离也留记录，并写明卡在哪", async () => {
  const { bindTunnelPanel } = await import("./dbg_tunnel_panel.mjs");
  const ctx = new Proxy({ fillText() {}, createLinearGradient: () => ({ addColorStop() {} }) }, { get: (t, k) => t[k] ?? (() => {}) });
  const mk = () => ({ style: {}, textContent: "", innerHTML: "", appendChild() {}, addEventListener() {},
    getContext: () => ctx, closest: () => null, getClientRects: () => [1], contains: () => true });
  const els = new Map();
  const oldDoc = globalThis.document, oldInt = globalThis.setInterval, oldWin = globalThis.window;
  globalThis.document = { hidden: false, createElement: mk, getElementById(id) { if (!els.has(id)) els.set(id, mk()); return els.get(id); } };
  globalThis.window = { devicePixelRatio: 1 }; globalThis.setInterval = () => 0;
  try {
    const tun = createTunnel();
    const { render } = bindTunnelPanel(tun, async () => {});
    tun.push(makeFrame(T.READY, 0x55, 0, Uint8Array.of(1, 224, 128, 8, CAP_SWEEP_FINAL, 2)));
    tun.push(makeFrame(T.HIST_ACC, 0x55, 1, finalPayload({ frame: 21, why: WHY.LOW_RAW, distCm: 0, softCm: 889, snr: 182, gate: 250 })));
    tun.push(makeFrame(T.HIST_ACC, 0x55, 2, finalPayload({ frame: 22, why: WHY.LIB, distCm: 879, libCm: 879, softCm: 856, snr: 260, gate: 10, jump: 10, withRaw: false })));
    render();
    const table = els.get("bdTunTable");
    assert.equal((table.innerHTML.match(/tunRow/g) || []).length, 2, "一次测量一行");
    assert.match(table.innerHTML, /#21.*有候选·SNR 不足.*未判距/);
    assert.match(table.innerHTML, /#22.*库判距.*8\.79 m/);
    assert.match(els.get("bdTunPlot") ? "" : "", /^$/);
    const box = els.get("bdTunPlot");
    assert.ok(box, "有绘图区");
  } finally { globalThis.document = oldDoc; globalThis.setInterval = oldInt; globalThis.window = oldWin; }
});
