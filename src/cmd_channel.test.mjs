import test from "node:test";
import assert from "node:assert/strict";
import { T, CMD, makeFrame, createTunnel, cmdCommand } from "./dbg_tunnel.mjs";

test("cmdCommand 借 HIST_REQ 承载，载荷 [0xEE][cmd][0][0]", () => {
  const f = cmdCommand(0x1234, CMD.SPAD);
  assert.equal(f[4] & 0x0f, T.HIST_REQ);
  assert.equal(f[9], 4);
  assert.equal(f[10], 0xee);
  assert.equal(f[11], 2);
});

test("SPAD 回包被解出 24 像素 x 6 字节", () => {
  const tun = createTunnel();
  const p = new Uint8Array(1 + 24 * 6);
  p[0] = CMD.SPAD | 0x80;
  for (let i = 0; i < 24; i++) {
    const o = 1 + i * 6;
    p[o] = 0; p[o + 1] = i + 1;      /* engy */
    p[o + 2] = 10;                    /* snr */
    p[o + 3] = 0x04; p[o + 4] = 0xD2; /* dist 1234 cm */
    p[o + 5] = i;                     /* idx */
  }
  tun.push(makeFrame(T.HIST_STATE, 0x1234, 1, p));
  assert.equal(tun.state.cmd.code, CMD.SPAD);
  assert.equal(tun.state.cmd.data.length, 144);
  assert.equal((tun.state.cmd.data[0] << 8) | tun.state.cmd.data[1], 1);
});

test("HIST 回包按片号拼起来", () => {
  const tun = createTunnel();
  for (let s = 0; s < 2; s++) {
    const p = new Uint8Array(16 + 128);
    p[0] = CMD.HIST | 0x80; p[1] = s;
    p[2] = 0; p[3] = 128;
    p[4] = 3; p[5] = 4; p[6] = 22;   /* res=3, tdc=4.22 -> 0x0416 */
    p[7] = 0;
    for (let i = 0; i < 128; i++) p[16 + i] = (s * 128 + i) % 256;
    tun.push(makeFrame(T.HIST_STATE, 0x1234, s + 1, p));
  }
  assert.equal(tun.state.cmd.code, CMD.HIST);
  assert.equal(tun.state.histCmdSlices[0].length, 128);
  assert.equal(tun.state.histCmdSlices[1].length, 128);
  assert.equal(tun.state.histCmd.res, 3);
});

test("INFO 回包 12 字节，发数按 16 位解", () => {
  const tun = createTunnel();
  const p = new Uint8Array([CMD.INFO | 0x80, 3, 0x04, 0x16, 0, 0x75, 0x30, 0x80, 0x00, 9, 0, 0]);
  tun.push(makeFrame(T.HIST_STATE, 0x1234, 1, p));
  assert.equal(tun.state.cmd.code, CMD.INFO);
  assert.equal(tun.state.cmd.data[0], 3);
  assert.equal((tun.state.cmd.data[6] | (tun.state.cmd.data[7] << 8)), 0x80);
});

test("面板把 11 种图案重建成 6x4 光斑图", async () => {
  const { bindTunnelPanel } = await import("./dbg_tunnel_panel.mjs");
  const els = {}; const mk = (id) => (els[id] = els[id] || { style: {}, innerHTML: "", textContent: "", disabled: false,
    appendChild() {}, addEventListener(_, fn) { this.click = fn; }, getContext: () => null,
    getBoundingClientRect: () => ({ left: 0, width: 800 }), closest: () => null, getClientRects: () => [1], contains: () => true });
  const oldDoc = globalThis.document, oldInt = globalThis.setInterval;
  globalThis.document = { hidden: false, createElement: () => mk("c"), getElementById: (id) => mk(id) };
  globalThis.setInterval = () => 0;
  try {
    const tun = createTunnel();
    const api = bindTunnelPanel(tun, async () => {});
    tun.push(makeFrame(T.READY, 0x1234, 0, Uint8Array.of(1, 224, 128, 8, 0, 2)));
    const q = new Uint8Array(2 + 11 * 4);
    q[0] = CMD.SPAD | 0x80; q[1] = 5;
    const put = (i, e, d2) => { q[2 + i * 4] = e >> 8; q[3 + i * 4] = e & 0xff; q[4 + i * 4] = d2 >> 8; q[5 + i * 4] = d2 & 0xff; };
    put(0, 24000, 900);                       /* 全开 */
    for (let r = 0; r < 6; r++) put(1 + r, 3000 + r * 500, 900);   /* 行 */
    for (let c = 0; c < 4; c++) put(7 + c, 5000 + c * 700, 900);   /* 列 */
    tun.push(makeFrame(T.HIST_STATE, 0x1234, 1, q));
    api.render();
    const h = els.bdSpotGrid.innerHTML;
    assert.match(els.bdTunSpotView.innerHTML, /全开能量 24000/);
    assert.match(h, /R0/); assert.match(h, /R5/); assert.match(h, /C0/); assert.match(h, /C3/);
    assert.equal((h.match(/spotCell/g) || []).length, 24);   /* 真的是 6x4=24 格 */
  } finally { globalThis.document = oldDoc; globalThis.setInterval = oldInt; }
});
