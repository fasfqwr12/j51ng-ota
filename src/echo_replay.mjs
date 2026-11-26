/* 旗杆回波：逐页核对快照代号与帧号，不拼接不同轮次。 */
export const ECHO_READ = 0x2a, ECHO_DATA = 0x2b;
const META = 0xff, PAGE_SIZE = 32, PART_SIZE = 10, MAX_FRAMES = 41;
const windows = [0, 300, 1000, 2000];
const TWO_PT_DIAG = 0x29, TWO_PT_RAW = 0x2a, FLAG_DIAG = 0x2b;

function decodeRawPage(bytes, index) {
  if (bytes.length !== PAGE_SIZE || bytes[0] !== 0xec || bytes[1] !== index ||
      (index === FLAG_DIAG && bytes[2] !== 1)) throw new Error("测距原始诊断页格式或版本不匹配");
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const f = at => { const x = v.getFloat32(at); return Number.isFinite(x) ? x : null; };
  if (index === FLAG_DIAG) {
    if (!(bytes[3] & 0x80)) return null;
    const ok = !!(bytes[3] & 1);
    const meas = ok ? [f(8), f(12)] : null;
    return { seq:v.getUint16(4), failures:v.getUint16(6), ok, locked:!!(bytes[3] & 2), dip:!!(bytes[3] & 4), meas,
      ui:[0, 2].map((shift, i) => {
        const state = (bytes[16] >> shift) & 3;
        return {state, value:state === 3 ? meas?.[i] ?? null : null};
      }) };
  }
  const seq = v.getUint16(2);
  if (!seq) return null;
  const a = [4, 8, 12].map(f), b = [16, 20, 24].map(f);
  let recalc = null;
  if ([...a, ...b].every(x => x !== null)) {
    const rad = Math.PI / 180, ha = a[0] * Math.cos(a[1]*rad), hb = b[0] * Math.cos(b[1]*rad);
    const yaw = (b[2] - a[2]) * rad, h = b[0]*Math.sin(b[1]*rad) - a[0]*Math.sin(a[1]*rad);
    /* 坐标差直接求模，避免两个大数相减；不替换主控结果。 */
    const hd = Math.hypot(ha - hb*Math.cos(yaw), hb*Math.sin(yaw));
    recalc = {distance:Math.hypot(hd,h), h, angle:Math.atan2(h,hd)/rad};
  }
  return {seq, a, b, horizontalSq:f(28), recalc};
}

export function decodeTwoPtDiag(bytes) {
  if (bytes.length !== PAGE_SIZE || bytes[0] !== 0xec || bytes[1] !== TWO_PT_DIAG || bytes[2] !== 1) {
    throw new Error("两点距诊断页格式或版本不匹配");
  }
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const m = at => {
    const cm = (bytes[at] << 16) | v.getUint16(at + 1);
    return cm === 0x800000 ? null : (cm & 0x800000 ? cm - 0x1000000 : cm) / 100;
  };
  const stack = at => v.getUint16(at) === 0xffff ? null : v.getUint16(at);
  const measSeq = v.getUint16(4), uiSeq = v.getUint16(6);
  const states = [0, 2, 4].map(shift => (bytes[3] >> shift) & 3);
  const uiSeen = !!(bytes[3] & 0x80);
  return {
    measSeq, uiSeq, uiSeen, same: !!measSeq && uiSeen && measSeq === uiSeq,
    legMismatch: !!(bytes[30] & 1),
    meas: measSeq ? [8, 11, 14].map(m) : null,
    ui: uiSeen ? states.map((state, i) => ({state, value: state === 3 ? m(17 + 3 * i) : null})) : null,
    stackBytes: [stack(26), stack(28)]
  };
}

const DIAG_META = 0xe2, DIAG_META3 = 0xe3, DIAG_FRAME = 0x80;
const error = (code, message) => Object.assign(new Error(message), { code });
const retryable = new Set(["MAIN_BUSY", "BRIDGE_TIMEOUT", "BLE_PARTS", "BLE_CONFLICT", "DIAG_LAYOUT"]);
const hex = b => `0x${b.toString(16).padStart(2, "0").toUpperCase()}`;
const tooLong = () => error("READ_TIMEOUT", "整轮回读超时，请确认蓝牙连接后重试。");

function decodePage(bytes, index, metaRules) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const [tag, at, , , , , status] = bytes;
  const extended = index !== META && status === DIAG_FRAME;
  const count = extended ? bytes[7] & 63 : bytes[7];
  if (tag !== 0xec || at !== index || count > MAX_FRAMES) throw new Error("主控回波页格式不匹配");
  if (status === 1) throw error("MAIN_BUSY", "主控仍在测距，请松开 SHOT，等最后一发完成后再读。");
  if (status !== 0 && !extended) throw new Error("回波快照已变化，请松开 SHOT 后重新读取。");
  const generation = v.getUint32(2);
  const timeMs = extended ? v.getUint16(8) & 0x7ff : v.getUint16(8);
  const windowMs = windows[extended ? bytes[10] & 3 : bytes[10]];
  if (timeMs > 2000 || windowMs === undefined || (index !== META && index >= count)) {
    throw new Error("回波页的时间或索引不合法");
  }
  if (index === META) {
    let rules = null;
    if (bytes[11] === DIAG_META3) {
      rules = { kind:"3stage",
        nearCm:v.getUint16(12), nearEngy:v.getUint16(14),
        stageT:[v.getUint16(16), v.getUint16(18), v.getUint16(20)],
        stageCap:[v.getUint16(22), v.getUint16(24), v.getUint16(26)],
        s1Vld:v.getUint16(28), div:bytes[30] };
      if (bytes[31] === 1 || bytes[31] === 2) rules.candidateV = bytes[31];
    } else if (bytes[11] === DIAG_META) {
      rules = { kind:"pilot",
        nearCm:v.getUint16(12), nearEngy:v.getUint16(14), minShots:v.getUint16(16),
        strongSnr:v.getUint16(18), snrNear:v.getUint16(20), snrFar:v.getUint16(22),
        splitM:v.getUint16(24), sweepMs:v.getUint16(26), enhanceM:v.getUint16(28), pilotPeaks:bytes[30] };
    }
    return {index, generation, count, rules, diagTag:bytes[11]};
  }
  let bits = extended ? (bytes[10] >> 2) | ((bytes[8] >> 3) << 6) | ((bytes[7] >> 6) << 11) : 0;
  const peaks = [];
  for (let i = 11, n = 0; i < PAGE_SIZE; i += 7, ++n) {
    if (extended) bits |= (bytes[i] >> 4) << (13 + 4 * n);
    const cm = (extended ? bytes[i] & 15 : bytes[i]) * 65536 + v.getUint16(i + 1);
    if (cm) peaks.push({ cm, snr: v.getUint16(i + 3), engy: v.getUint16(i + 5) });
  }
  const diag = extended ? {
    stages:bits & 63, source:(bits >> 6) & 7, rangeCase:(bits >> 9) & 7,
    stop:(bits >> 12) & 7, scanMs:bits >> 15
  } : null;
  const row = { index, generation, count, timeMs, windowMs, peaks, diag };
  if (metaRules?.candidateV === 1 && extended && !peaks.length && bytes[28] >= 1 && bytes[28] <= 3) {
    const cm = v.getUint32(14);
    if (cm) row.candidate = { cm, snr:v.getUint16(21), engy:v.getUint16(23), stage:bytes[28] };
  }
  if (metaRules?.candidateV === 2 && extended && !peaks.length) {
    const entry = v.getUint16(14), fine = v.getUint16(23);
    const stage = entry >> 14, cm = entry & 0x3fff;
    if (stage && cm) row.candidate = { cm, stage, snr:v.getUint16(16), engy:v.getUint16(21) };
    if (fine & 0x8000) row.refine = { cm:fine & 0x3fff, snr:v.getUint16(28), engy:v.getUint16(30) };
  }
  /* E3 可选摘要：仅成功 S1 帧，第三峰必须为空；原始实峰永远优先。 */
  if (metaRules?.kind === "3stage" && extended && diag.stop === 2 && diag.rangeCase === 2 &&
      (diag.stages & 8) && peaks.length && !(bytes[25] & 15) && !v.getUint16(26) && (bytes[28] & 0x80)) {
    const s0Batches = (bytes[28] >> 4) & 7, hitBatch = bytes[28] & 15;
    const startMs = v.getUint16(29), elapsedMs = bytes[31];
    if (s0Batches <= 6 && hitBatch >= 1 && hitBatch <= 8 && startMs + elapsedMs <= diag.scanMs)
      row.s1Timing = {s0Batches, hitBatch, startMs, elapsedMs};
  }
  return row;
}

export function createEchoReader(send, { timeoutMs = 3500, totalMs = 45000, retryMs = [350, 650] } = {}) {
  let seq = Math.floor(Math.random() * 65536), waiting = null, active = false;
  function push(payload) {
    const w = waiting;
    if (!w || payload.length < 3 || (payload[0] | (payload[1] << 8)) !== w.id) return;
    const part = payload[2];
    if (part === 0xff && payload.length === 4) {
      w.finish(payload[3] === 2
        ? error("UNSUPPORTED", "主控不支持回波读取，请更新主控固件。")
        : error("BRIDGE_TIMEOUT", "副板等待主控回波页超时。"));
      return;
    }
    const start = part * PART_SIZE;
    if (start >= PAGE_SIZE || payload.length !== 3 + Math.min(PART_SIZE, PAGE_SIZE - start)) return;
    if (w.mask & (1 << part)) {
      if (payload.subarray(3).some((b, i) => b !== w.page[start + i])) {
        w.finish(error("BLE_CONFLICT", "回波分片内容不一致。"));
      }
      return;
    }
    w.page.set(payload.subarray(3), start);
    w.mask |= 1 << part;
    if (w.mask === 15) w.finish(null, w.page);
  }
  function request(index, deadline, rules) {
    const id = (seq = (seq + 1) & 65535), remain = deadline - Date.now();
    if (remain <= 0) throw tooLong();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => finish(remain <= timeoutMs ? tooLong() : error("BLE_PARTS", "回波分片未收齐，请检查蓝牙连接。")), Math.min(timeoutMs, remain));
      function finish(err, page) {
        if (waiting?.id !== id) return;
        waiting = null;
        clearTimeout(timer);
        if (err) reject(err); else resolve(page);
      }
      waiting = { id, mask: 0, page: new Uint8Array(PAGE_SIZE), finish };
      Promise.resolve().then(() => send(Uint8Array.of(id & 255, id >> 8, index))).catch(finish);
    }).then(bytes => {
      if (index === TWO_PT_DIAG) return decodeTwoPtDiag(bytes);
      if (index === TWO_PT_RAW || index === FLAG_DIAG) return decodeRawPage(bytes, index);
      return decodePage(bytes, index, rules);
    });
  }
  async function fetchPage(index, deadline, rules, waitingStatus, validate = () => {}) {
    for (let attempt = 0; ; ++attempt) {
      try {
        const row = await request(index, deadline, rules);
        validate(row, attempt === retryMs.length);
        return row;
      } catch (e) {
        if (!retryable.has(e.code) || attempt >= retryMs.length) throw e;
        const delay = retryMs[attempt];
        if (Date.now() + delay >= deadline) throw tooLong();
        waitingStatus(e, attempt + 1);
        await new Promise(resolve => setTimeout(resolve, delay));
      }
    }
  }
  async function read(progress = () => {}) {
    if (active) throw new Error("正在读取回波。");
    active = true;
    const frames = [];
    let count = null;
    try {
      const deadline = Date.now() + totalMs;
      const page = (index, rules, validate) => fetchPage(index, deadline, rules, (e, attempt) =>
        progress(frames.length, count, `${e.message}（重试 ${attempt}/${retryMs.length}）`), validate);
      const meta = await page(META);
      count = meta.count;
      const check = row => {
        if (row.generation !== meta.generation || row.count !== count) throw new Error("回波快照已变化，请松开 SHOT 后重新读取。");
      };
      let diagnosticWarning = meta.diagTag && !meta.rules ? `不识别诊断头 ${hex(meta.diagTag)}` : "";
      progress(0, count);
      for (let i = 0; i < count; i++) {
        const row = await page(i, meta.rules, (frame, lastAttempt) => {
          check(frame);
          if (i === 0 ? frame.timeMs !== 0 : frame.timeMs <= frames[i - 1].timeMs) throw new Error("回波时间顺序不合法");
          if (!diagnosticWarning && !!frame.diag !== !!meta.rules) {
            const message = `诊断头 ${hex(meta.diagTag)} 与第 ${i + 1} 帧格式不一致`;
            if (!lastAttempt) throw error("DIAG_LAYOUT", message);
            diagnosticWarning = message;
          }
        });
        frames.push(row);
        progress(frames.length, count);
      }
      if (frames.length) await page(META, undefined, tail => {
        check(tail);
        if (tail.diagTag !== meta.diagTag || JSON.stringify(tail.rules) !== JSON.stringify(meta.rules)) {
          throw new Error("回波诊断头在读取期间变化，请重新读取。");
        }
      });
      /* 仅放弃可选诊断；每帧基础数据仍必须通过帧号、快照、时间及首尾校验。 */
      if (diagnosticWarning) {
        for (const frame of frames) { frame.diag = null; delete frame.candidate; delete frame.refine; }
        return { generation: meta.generation, frames, rules:null, diagnosticWarning };
      }
      return { generation: meta.generation, frames, rules: meta.rules };
    } catch (e) {
      if (e.code && e.code !== "UNSUPPORTED") {
        const where = count == null ? "读取快照头" : frames.length < count ? `读取第 ${frames.length + 1}/${count} 帧` : "校验快照尾";
        e.message = `${where}：${e.message}`;
      }
      throw e;
    } finally { active = false; }
  }
  async function readDiag(index, raw = false) {
    if (active) throw new Error("正在读取诊断或回波，请等本次读取结束。");
    active = true;
    try {
      const deadline = Date.now() + totalMs;
      const page = i => fetchPage(i, deadline, undefined, () => {});
      const result = await page(index);
      if (raw && result.measSeq) {
        try {
          const input = await page(TWO_PT_RAW);
          if (input?.seq === result.measSeq) result.input = input;
          else result.inputWarning = input ? "读回期间轮次变化，未拼接原始值" : "这一轮没有配对的 A/B 原始输入";
        } catch (e) { result.inputWarning = e.message; }
      }
      return result;
    } finally { active = false; }
  }
  return { read, readTwoPt: (raw = false) => readDiag(TWO_PT_DIAG, raw), readFlag: () => readDiag(FLAG_DIAG), push };
}

const stageNamesOld = ["—", "1 近探", "2 近距细扫", "3 预扫", "4 主扫", "5 复扫", "6 增强"];
const stageNames3   = ["—", "1 近探", "2 近距细扫", "3 S0", "4 S1", "5 S2", "6 增强"];
function stageTable(rules) { return rules && rules.kind === "3stage" ? stageNames3 : stageNamesOld; }
export function echoStageName(stage, rules) { return stageTable(rules)[stage] || "—"; }
export function echoStages(mask, rules) {
  const names = stageTable(rules);
  return names.slice(1).filter((_, i) => mask & (1 << i)).join(" → ") || "—";
}
export function echoStopName(stop, rules) {
  const names = rules && rules.kind === "3stage"
    ? ["—", "近距命中", "某段达标", "未达段阈值", "雷达故障"]
    : ["—", "近距命中", "主扫达标", "脉冲预算用完", "雷达故障"];
  return names[stop] || "—";
}

export function echoS1Summary(t) {
  if (!t) return "—";
  return `S0×${t.s0Batches} · S1 第${t.hitBatch}批 @${t.startMs}+${t.elapsedMs === 255 ? "≥" : ""}${t.elapsedMs} ms`;
}

export function echoCsv({ generation, frames, rules }) {
  const base = "generation,frame,time_ms,peak,distance_m,snr_raw,engy_raw,lock_window_ms";
  const extra = ",scan_ms,stages_mask,peak_source_stage,main_case,scan_stop";
  const candidates = !!rules?.candidateV, refined = rules?.candidateV === 2;
  const more = ",candidate_source_stage,candidate_raw_distance_m,candidate_snr_raw,candidate_engy_raw";
  const fine = ",s0_refine_decoded,s0_refine_raw_distance_m,s0_refine_snr_raw,s0_refine_engy_raw";
  const hasTiming = frames.some(f => !!f.s1Timing);
  const lines = [base + (rules ? extra : "") + (candidates ? more : "") + (refined ? fine : "") + (hasTiming ? ",s1_timing" : "")];
  for (const {index, timeMs, peaks, windowMs, diag, candidate, refine, s1Timing} of frames) {
    const prefix = `${generation},${index + 1},${timeMs}`;
    const suffix = (rules ? `,${diag.scanMs},${diag.stages},${diag.source},${diag.rangeCase},${diag.stop}` : "") +
      (candidates ? (candidate ? `,${candidate.stage},${(candidate.cm / 100).toFixed(2)},${candidate.snr},${candidate.engy}` : ",,,,") : "") +
      (refined ? (refine?.cm ? `,1,${(refine.cm / 100).toFixed(2)},${refine.snr},${refine.engy}` : refine ? ",1,,," : ",,,,") : "");
    const timing = hasTiming ? `,${s1Timing ? echoS1Summary(s1Timing) : ""}` : "";
    if (!peaks.length) lines.push(`${prefix},,,,,${windowMs}${suffix}${timing}`);
    else peaks.forEach((p, i) => lines.push(`${prefix},${i + 1},${(p.cm / 100).toFixed(2)},${p.snr},${p.engy},${windowMs}${suffix}${timing}`));
  }
  return lines.join("\r\n") + "\r\n";
}
