/* 旗杆回波：逐页核对快照代号与帧号，不拼接不同轮次。 */
export const ECHO_READ = 0x2a, ECHO_DATA = 0x2b;
const META = 0xff, PAGE_SIZE = 32, PART_SIZE = 10, MAX_FRAMES = 41;
const windows = [0, 300, 1000, 2000];

const DIAG_META = 0xe2, DIAG_META3 = 0xe3, DIAG_FRAME = 0x80;

function decodePage(bytes, index, metaRules) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const [tag, at, , , , , status] = bytes;
  const extended = index !== META && status === DIAG_FRAME;
  const count = extended ? bytes[7] & 63 : bytes[7];
  if (tag !== 0xec || at !== index || count > MAX_FRAMES) throw new Error("主控回波页格式不匹配");
  if (status === 1) throw new Error("测距尚未结束，请松开 SHOT，等最后一发完成后再读。");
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
    return {index, generation, count, rules};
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
  return row;
}

export function createEchoReader(send, { timeoutMs = 2100, totalMs = 30000 } = {}) {
  let seq = Math.floor(Math.random() * 65536), waiting = null, active = false;
  function push(payload) {
    const w = waiting;
    if (!w || payload.length < 3 || (payload[0] | (payload[1] << 8)) !== w.id) return;
    const part = payload[2];
    if (part === 0xff && payload.length === 4) {
      w.finish(new Error(payload[3] === 2 ? "主控不支持回波读取，请更新主控固件。" : "副板等待主控回波超时，请重试。"));
      return;
    }
    const start = part * PART_SIZE;
    if (start >= PAGE_SIZE || payload.length !== 3 + Math.min(PART_SIZE, PAGE_SIZE - start)) return;
    if (w.mask & (1 << part)) {
      if (payload.subarray(3).some((b, i) => b !== w.page[start + i])) {
        w.finish(new Error("收到内容不一致的重复分片，请重新读取。"));
      }
      return;
    }
    w.page.set(payload.subarray(3), start);
    w.mask |= 1 << part;
    if (w.mask === 15) w.finish(null, w.page);
  }
  function request(index, deadline, rules) {
    const id = (seq = (seq + 1) & 65535), remain = deadline - Date.now();
    if (remain <= 0) throw new Error("整轮读取超时，请重新读取。");
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => finish(new Error("回波分片未收齐。请确认主控、副板均已更新，蓝牙仍连接。")), Math.min(timeoutMs, remain));
      function finish(err, page) {
        if (waiting?.id !== id) return;
        waiting = null;
        clearTimeout(timer);
        if (err) reject(err); else resolve(page);
      }
      waiting = { id, mask: 0, page: new Uint8Array(PAGE_SIZE), finish };
      Promise.resolve().then(() => send(Uint8Array.of(id & 255, id >> 8, index))).catch(finish);
    }).then(bytes => decodePage(bytes, index, rules));
  }
  async function read(progress = () => {}) {
    if (active) throw new Error("正在读取回波。");
    active = true;
    try {
      const deadline = Date.now() + totalMs;
      const meta = await request(META, deadline), frames = [];
      const check = row => {
        if (row.generation !== meta.generation || row.count !== meta.count) throw new Error("回波快照已变化，请松开 SHOT 后重新读取。");
      };
      progress(0, meta.count);
      for (let i = 0; i < meta.count; i++) {
        const row = await request(i, deadline, meta.rules);
        check(row);
        if (!!row.diag !== !!meta.rules) throw new Error("回波诊断版本不一致");
        if (i === 0 ? row.timeMs !== 0 : row.timeMs <= frames[i - 1].timeMs) throw new Error("回波时间顺序不合法");
        frames.push(row);
        progress(frames.length, meta.count);
      }
      if (frames.length) check(await request(META, deadline));
      return { generation: meta.generation, frames, rules: meta.rules };
    } finally { active = false; }
  }
  return { read, push };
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

export function echoCsv({ generation, frames, rules }) {
  const base = "generation,frame,time_ms,peak,distance_m,snr_raw,engy_raw,lock_window_ms";
  const extra = ",scan_ms,stages_mask,peak_source_stage,main_case,scan_stop";
  const candidates = !!rules?.candidateV, refined = rules?.candidateV === 2;
  const more = ",candidate_source_stage,candidate_raw_distance_m,candidate_snr_raw,candidate_engy_raw";
  const fine = ",s0_refine_decoded,s0_refine_raw_distance_m,s0_refine_snr_raw,s0_refine_engy_raw";
  const lines = [base + (rules ? extra : "") + (candidates ? more : "") + (refined ? fine : "")];
  for (const {index, timeMs, peaks, windowMs, diag, candidate, refine} of frames) {
    const prefix = `${generation},${index + 1},${timeMs}`;
    const suffix = (rules ? `,${diag.scanMs},${diag.stages},${diag.source},${diag.rangeCase},${diag.stop}` : "") +
      (candidates ? (candidate ? `,${candidate.stage},${(candidate.cm / 100).toFixed(2)},${candidate.snr},${candidate.engy}` : ",,,,") : "") +
      (refined ? (refine?.cm ? `,1,${(refine.cm / 100).toFixed(2)},${refine.snr},${refine.engy}` : refine ? ",1,,," : ",,,,") : "");
    if (!peaks.length) lines.push(`${prefix},,,,,${windowMs}${suffix}`);
    else peaks.forEach((p, i) => lines.push(`${prefix},${i + 1},${(p.cm / 100).toFixed(2)},${p.snr},${p.engy},${windowMs}${suffix}`));
  }
  return lines.join("\r\n") + "\r\n";
}
