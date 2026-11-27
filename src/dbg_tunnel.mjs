/* ============================================================
 * dbg_tunnel.mjs —— 调试直通（BLE 透传主控日志 + 逐批测距 + 直方图）
 *
 * 链路：
 *   网页 --53A2 code=0x2C--> 副板 --原样--> 主控
 *   主控 --AA 55 44 47--> 副板 --包一层 54A1 code=0x2C--> 网页
 *
 * 本文件只做三件事：组命令帧、拆主控帧、按测距帧号归并。
 * 不猜直方图布局：全图分片按原始字节显示，布局定了再加解释。
 * ============================================================ */

export const DBG_TUN_APP = 0x2c;
export const RAW161_CAP = 0x02, RAW161_BYTES = 161;
export const CAP_HIST = 0x04, HB_BYTES = 26, ACC_BYTES = 2 + 26 + RAW161_BYTES;   /* 一批一条 = 189 B */

/* 类型只占 tv 的低 4 位——所以这里是 1..A，不是 0x11..0x1A。
 * 线上一字节仍是 (版本<<4)|类型：OPEN → 0x11、MEAS → 0x16。 */
export const T = {
  OPEN: 0x1, READY: 0x2, CLOSE: 0x3, ACK: 0x4, ALIVE: 0x5,
  MEAS: 0x6, TEXT: 0x7, HIST_REQ: 0x8, HIST_SEG: 0x9, HIST_END: 0xa, HIST_DS: 0xb, HIST_STATE: 0xc, HIST_ACC: 0xd,
};

export const MF = {
  INT_LOW: 0x01, SCAN_FAILED: 0x02, HAS_PEAK: 0x04,
  REJECTED: 0x08, HIT: 0x10, SAT: 0x20,
};

const MEAS_BYTES = 22;

function crc16(buf, start, len) {
  let crc = 0xffff;
  for (let i = 0; i < len; i++) {
    crc ^= buf[start + i];
    for (let b = 0; b < 8; b++) crc = (crc & 1) ? ((crc >>> 1) ^ 0xa001) : (crc >>> 1);
  }
  return crc & 0xffff;
}

/** 组一个主控侧帧：AA 55 44 47 | tv | sess(2) | seq(2) | len | payload | crc16 */
export function makeFrame(type, session = 0, seq = 0, payload = new Uint8Array(0)) {
  const n = payload.length;
  const out = new Uint8Array(10 + n + 2);
  out.set([0xaa, 0x55, 0x44, 0x47, (1 << 4) | (type & 0x0f)], 0);
  out[5] = session & 0xff;
  out[6] = (session >> 8) & 0xff;
  out[7] = seq & 0xff;
  out[8] = (seq >> 8) & 0xff;
  out[9] = n;
  out.set(payload, 10);
  const crc = crc16(out, 4, 6 + n);
  out[10 + n] = crc & 0xff;
  out[11 + n] = crc >> 8;
  return out;
}

/** 一条测距记录的判定分类，直接对应"卡在哪一步" */
export function classify(rec) {
  if (rec.flags & MF.SCAN_FAILED) return "采集失败";
  if (rec.flags & MF.HIT) return "命中";
  if (rec.flags & MF.REJECTED) return "有峰被拒";
  if (rec.flags & MF.HAS_PEAK) return "有峰";
  return "无峰";
}

function decodeMeas(p) {
  const u16 = (i) => p[i] | (p[i + 1] << 8);
  return {
    frameNo: u16(0), stage: p[2], batch: p[3], shots: u16(4),
    distCm: u16(6), engy: u16(8), snr: u16(10),
    flags: p[12], stop: p[13], bins: Array.from(p.slice(14, 22)),
  };
}

const textDecoder = (() => {
  try { return new TextDecoder("gb18030"); } catch { return new TextDecoder("utf-8"); }
})();

/**
 * 收字节 → 拆帧 → 按测距帧号归并。
 * push() 可以喂任意长度的数据：内部自己拼包、自己找帧头重同步。
 */
export function createTunnel() {
  const updates = { status: 0, log: 0, data: 0 };
  let buf = new Uint8Array(0);
  const frames = new Map();       /* frameNo → {frameNo, records[], text, hist} */
  const log = [];                 /* 全局文本行 */
  let suppressUntil = 0;          /* 手动退出后这段时间不再"认领"设备的会话 */
  const state = {
    session: 0, ready: false, active: false, drops: 0, pending: 0,
    badFrames: 0, lastAlive: null, lastFrame: 0, caps: 0, capture: null, frames,
  };

  /* 容量：有图的留 50 发；不带图的只在最末尾留 3 发，给在途的图一个落脚机会，
   * 再往后就丢——左栏只剩真正有图的帧。 */
  const KEEP_IMG = 50, KEEP_PLAIN = 3;   /* 不带图的只留最近 3 发（等在途的图落地），其余直接丢 */
  const hasData = (f) => !!(f.hist || (f.batches && f.batches.length));
  function trim() {
    const img = [...frames.values()].filter(hasData);
    if (img.length > KEEP_IMG) for (const f of img.slice(0, img.length - KEEP_IMG)) frames.delete(f.frameNo);
    const plain = [...frames.values()].filter((f) => !hasData(f));
    if (plain.length > KEEP_PLAIN) for (const f of plain.slice(0, plain.length - KEEP_PLAIN)) frames.delete(f.frameNo);
  }

  function frameOf(no) {
    let f = frames.get(no);
    if (!f) {
      f = { frameNo: no, records: [], text: [], hist: null, histLen: 0 };
      frames.set(no, f);
      trim();
    }
    return f;
  }

  function onFrame(f) {
    const type = f[4] & 0x0f;
    const plen = f[9];
    const p = f.slice(10, 10 + plen);
    const session = f[5] | (f[6] << 8);
    state.lastFrame = Date.now();
    if (state.ready && type !== T.READY && session !== state.session) return;
    updates.status++;
    switch (type) {
      case T.READY:
        state.ready = true; state.active = true;
        state.session = session;
        state.caps = p[4] || 0;
        state.capture = null;
        updates.log++;
        log.push(`[READY] 会话 0x${state.session.toString(16)} · 单片 ${p[1] ?? 0} B · 文本环 ${p[2] ?? 0} B · 记录环 ${p[3] ?? 0}`);
        break;
      case T.ALIVE:
        state.pending = (p[0] | (p[1] << 8));
        state.drops = (p[2] | (p[3] << 8));
        state.lastAlive = Date.now();
        /* 页面刷新后主控可能还在调试会话里：谁在发帧就认谁的会话，界面自动复活。 */
        if (Date.now() > suppressUntil && (!state.active || !state.session)) {
          state.active = true; state.session = session;
        }
        break;
      case T.MEAS:
        if (p.length >= MEAS_BYTES) {
          const rec = decodeMeas(p);
          const records = frameOf(rec.frameNo).records;
          if (records.length >= 64) records.shift();
          records.push(rec);
          updates.data++;
        }
        break;
      case T.TEXT: {
        const s = textDecoder.decode(p).replace(/\r/g, "").replace(/\n$/, "");
        if (s) {
          updates.log++;
          log.push(s);
          if (log.length > 400) log.shift();
          // TEXT has no frame ID; keep it in the session log.
        }
        break;
      }
      case T.HIST_DS: {
        if (plen !== 144 && plen !== 140 && plen !== 132 && plen !== 136) break;
        const no = p[0] | (p[1] << 8);
        const g = frameOf(no);
        if (plen === 144) {
          /* 新版：12 B 头 + 4 B 满量程 + 128 个 8 位缩放点（真实值 = 点 × 满量程 / 255）。 */
          g.histPpb = p[2] || 1;
          g.histBatch = p[3];
          g.histPeak = p[4] | (p[5] << 8);
          g.histDist = p[6] | (p[7] << 8);
          g.histRes = p[8];
          g.histTdc = (p[9] | (p[10] << 8)) / 100;
          g.histSd = p[11];
          g.histScale = (p[12] | (p[13] << 8) | (p[14] << 16) | (p[15] << 24)) >>> 0;
          if (g.histPpb === 1) {
            /* 逐格原图：按段拼，seg 段覆盖 bin [seg*128, seg*128+128) */
            if (!g.histSegs) g.histSegs = [];
            g.histSegs[g.histBatch] = p.slice(16);
            g.histSegMax = g.histSegMax || [];
            g.histSegMax[g.histBatch] = g.histScale;
          }
          g.hist = p.slice(16);
        } else if (plen === 140) {
          /* 新版：每点 bin 数、分辨率、tdc、起始延时都带上，米轴可直接算。 */
          g.histPpb = p[2] || 1;
          g.histBatch = p[3];
          g.histPeak = p[4] | (p[5] << 8);
          g.histDist = p[6] | (p[7] << 8);
          g.histRes = p[8];
          g.histTdc = (p[9] | (p[10] << 8)) / 100;
          g.histSd = p[11];
          g.hist = p.slice(12);
        } else {
          g.histStage = p[2]; g.histBatch = p[3];
          g.hist = p.slice(plen === 136 ? 8 : 4);
        }
        g.histLen = g.hist.length;
        g.histKind = "ds";
        if (plen === 140) {
          updates.log++;
          log.push(`[全图] 帧#${no} ${g.hist.length} 点 · 每点 ${g.histPpb} bin · RES${g.histRes} · 峰 bin${g.histPeak}(${(g.histPeak * Math.pow(2, g.histRes) * g.histTdc / 100).toFixed(2)} m)`);
        }
        updates.data++;
        break;
      }
      case T.HIST_STATE: {
        /* 请求号(2) 码(1) 帧号(2) 本帧批数(1) 队里剩(1) 队列深(1) 停止位(1) */
        if (!state.active || !(state.caps & CAP_HIST) || plen !== 9) break;
        const id = p[0] | (p[1] << 8);
        if (id) state.capture = {
          id, code: p[2], frame: p[3] | (p[4] << 8),
          batches: p[5], queued: p[6], depth: p[7], stop: p[8],
        };
        updates.status++;
        break;
      }
      case T.HIST_ACC: {
        /* 一批一条：请求号(2) + 参数(26) + 原始 161 B。
         * 161 B = 1 B 头 + 5 段 × (bin1_loc(2,大端) + 15 × u16 大端)。
         * 绝对 bin = (bin1_loc + i) & 2047；米 = (bin<<res + start_delay*32) * tdc_cm / 100。 */
        if (!state.active || !(state.caps & CAP_HIST) || plen !== ACC_BYTES) break;
        const view = new DataView(p.buffer, p.byteOffset, p.byteLength);
        const frameNo = view.getUint16(2, true);
        const res = view.getUint8(6), startDelay = view.getUint16(7, true);
        const tdcCm = view.getFloat32(9, true);
        const raw = p.slice(2 + HB_BYTES);
        const pts = new Map();
        for (let k = 0; k < 5; k++) {
          const o = 1 + 32 * k;
          const loc = (raw[o] << 8) | raw[o + 1];
          for (let i = 0; i < 15; i++) {
            const v = (raw[o + 2 + 2 * i] << 8) | raw[o + 3 + 2 * i];
            const bin = (loc + i) & 2047;
            if (v > (pts.get(bin) || 0)) pts.set(bin, v);
          }
        }
        const points = [...pts.entries()].map(([bin, val]) => ({
          bin, val, m: (bin * (1 << res) + startDelay * 32) * tdcCm / 100,
        })).sort((a, b) => a.m - b.m);
        const peak = points.reduce((a, b) => (b.val > a.val ? b : a), { bin: 0, val: 0, m: 0 });
        const g = frameOf(frameNo);
        g.batches = g.batches || [];
        g.batches.push({
          batch: view.getUint8(4), phase: view.getUint8(5), res, startDelay, tdcCm,
          shots: view.getUint16(13, true), addedShots: view.getUint16(15, true),
          valid: view.getUint8(17), distCm: view.getUint32(18, true),
          engy: view.getUint16(22, true), snr: view.getUint16(24, true),
          vldMv: view.getUint16(26, true),
          raw, points, peakBin: peak.bin, peakVal: peak.val, peakM: peak.m,
          sum: points.reduce((a, q) => a + q.val, 0),
        });
        trim();
        updates.data++;
        break;
      }
      case T.HIST_SEG: {
        if (!state.active || !(state.caps & CAP_HIST) || plen !== 6 + RAW161_BYTES) break;
        const g = frameOf(p[2] | (p[3] << 8));
        g.hist = p.slice(6);
        g.histLen = RAW161_BYTES;
        g.histKind = "raw";
        g.histBatch = p[4];
        trim();
        g.histRes = p[5];
        g.histStage = 0;
        updates.data++;
        break;
      }
      case T.CLOSE:
        state.active = false;
        updates.log++;
        log.push("[CLOSE] 会话结束");
        break;
      default:
        break;
    }
  }

  function push(u8) {
    const merged = new Uint8Array(buf.length + u8.length);
    merged.set(buf, 0); merged.set(u8, buf.length);
    buf = merged;
    let i = 0;
    while (i + 12 <= buf.length) {
      if (!(buf[i] === 0xaa && buf[i + 1] === 0x55 && buf[i + 2] === 0x44 && buf[i + 3] === 0x47)) { i++; continue; }
      const plen = buf[i + 9];
      const total = 10 + plen + 2;
      if ((buf[i + 4] >> 4) !== 1 || plen > 224) { i++; continue; }
      if (i + total > buf.length) break;                     /* 半帧：等后续 */
      const crc = crc16(buf, i + 4, 6 + plen);
      if ((buf[i + 10 + plen] | (buf[i + 11 + plen] << 8)) !== crc) {
        state.badFrames++; updates.status++; i++; continue;                    /* 校验不过：跳过重找 */
      }
      onFrame(buf.slice(i, i + total));
      i += total;
    }
    buf = buf.slice(i);
  }

  /* 设备重启/掉线：一段时间没有任何帧就认为会话已失效，避免界面卡在"调试中"。 */
  function markStale() {
    state.active = false; state.ready = false; state.capture = null;
  }

  /* 手动退出：本地立即视为断开，10 s 内不自动接回（设备自己 5 s 空闲就会退出）。 */
  function markClosed() {
    suppressUntil = Date.now() + 10000;
    state.active = false; state.ready = false; state.capture = null;
  }

  function reset() {
    updates.status++; updates.log++; updates.data++;
    buf = new Uint8Array(0);
    frames.clear(); log.length = 0;
    state.session = 0; state.ready = false; state.active = false;
    state.drops = 0; state.pending = 0; state.badFrames = 0;
    state.caps = 0; state.capture = null;
  }

  return { push, reset, state, log, frames, updates };
}

/** 打开/关闭会话的命令帧（网页 → 副板） */
export function openCommand(session = 0x1234) { return makeFrame(T.OPEN, session, 0); }
export function closeCommand(session = 0x1234) { return makeFrame(T.CLOSE, session, 0); }
export function rawCommand(session, requestId, stop = false) {
  return makeFrame(T.HIST_REQ, session, stop ? (requestId | 0x8000) : (requestId & 0x7fff));
}
export function histCommand(session, stage, batch, offset = 0) {
  return makeFrame(T.HIST_REQ, session, 0, new Uint8Array([stage, batch, offset & 0xff, (offset >> 8) & 0xff]));
}
