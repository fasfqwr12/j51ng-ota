import { echoCsv, echoStages, echoStageName, echoStopName, echoS1Summary, echoLockLabel } from "./echo_replay.mjs?v=11";

/* 测距板既有布局不动；状态、散点和表格都来自一次完整快照。 */
export function bindEchoPanel(reader) {
  const $ = id => document.getElementById(`bdEcho${id}`);
  const button = $("Read"), csv = $("Csv"), status = $("Status"), field = $("Field");
  if (!button) return;
  let trace = null;
  const colors = ["#168a67", "#3b65c8", "#ac5522"];
  const meters = p => (p.cm / 100).toFixed(2);
  function plot() {
    const frames = trace?.frames || [], key = field.value;
    if (!frames.length) { $("Plot").replaceChildren(); return; }
    const value = p => key === "cm" ? p.cm / 100 : p[key];
    const values = frames.flatMap(f => f.peaks.map(value));
    const last = frames.at(-1).timeMs, lo = values.length ? Math.min(...values) : 0;
    const hi = Math.max(lo + 1, ...values), x = t => 59 + 537 * t / Math.max(1, last);
    const y = v => 110 - 84 * (v - lo) / (hi - lo);
    const grid = [lo, (lo + hi) / 2, hi].map(v => {
      const py = y(v), text = v.toFixed(key === "cm" ? 2 : 0);
      return `<path d="M59 ${py}H596" stroke="currentColor" opacity=".22"/><text x="54" y="${py+4}" text-anchor="end">${text}</text>`;
    }).join("");
    const dots = frames.map(f => {
      const px = x(f.timeMs);
      const mark = f.lock || f.windowMs ? `<path d="M${px} 18V116" stroke="#ac5522" stroke-dasharray="4 3"><title>${f.timeMs} ms · ${echoLockLabel(f)}</title></path>` : "";
      if (!f.peaks.length) return `${mark}<circle cx="${px}" cy="120" r="3" fill="currentColor" opacity=".5"><title>${f.timeMs} ms ${f.candidate || f.refine ? "采测诊断见表" : "空帧"}</title></circle>`;
      return mark + f.peaks.map((p, i) => `<circle cx="${px}" cy="${y(value(p))}" r="4" fill="${colors[i]}"><title>${f.timeMs} ms · 峰${i+1} · ${meters(p)} m · SNR ${p.snr} · Engy ${p.engy}</title></circle>`).join("");
    }).join("");
    $("Plot").innerHTML = `<svg viewBox="0 0 640 150" role="img" aria-label="逐帧回波散点图"><g fill="currentColor" font-size="12">${grid}${dots}<text x="59" y="138">0 ms</text>${last ? `<text x="596" y="138" text-anchor="end">${last} ms</text>` : ""}</g></svg>`;
  }
  function diagCells(f, source) {
    const d = f.diag;
    if (!d) return "<td>—</td>".repeat(4);
    const rules = trace?.rules;
    const hit = f.s1HitBatch ?? f.s1Timing?.hitBatch;
    const stop = rules?.kind === "3stage" && d.stop === 2 && d.rangeCase >= 1 && d.rangeCase <= 3
      ? `S${d.rangeCase - 1}${d.rangeCase === 2 && hit ? ` 第${hit}批` : ""} 达标`
      : `${rules?.kind !== "3stage" && d.rangeCase ? `档 ${d.rangeCase} · ` : ""}${echoStopName(d.stop, rules)}`;
    const echo = source ?? (f.s1PeakBatch ? `4 S1 第${f.s1PeakBatch}批` : echoStageName(d.source, rules));
    return `<td>${d.scanMs === 1023 ? "≥1023" : d.scanMs}</td><td>${echoStages(d.stages, rules)}</td><td>${echo}</td><td>${stop}</td>`;
  }
  /* 排查版每批能量：带 * 的是该批见到有效峰。 */
  function s0BatchText(s) {
    const cells = s.engy.slice(0, s.n).map((e, i) => `${i + 1}${s.vld & (1 << i) ? "*" : ""}:${e}`);
    return `S0×${s.n} · ${cells.join(" ")}${s.cm ? ` · 近峰 ${(s.cm / 100).toFixed(2)} m` : ""}`;
  }
  function tableRows(f) {
    const rules = trace?.rules;
    const entries = f.peaks.map((p, i) => ({p, label:i+1}));
    if (f.candidate) entries.push({p:f.candidate, label:rules?.candidateV === 2 && f.candidate.stage === 3 ? "S0 预扫候选" : "候选（本帧无结果）", source:echoStageName(f.candidate.stage, rules)});
    if (f.refine) entries.push({p:f.refine, label:f.refine.cm ? "S0 复测候选" : "S0 未解出峰（原始能量）", source:f.refine.cm ? "3 S0 复测" : "3 S0 无峰诊断"});
    if (!entries.length) entries.push({p:null, label:"空"});
    return entries.map(({p,label,source}) => `<tr><td>${f.index+1}</td><td>${f.timeMs}</td><td>${label}</td><td>${p && p.cm ? meters(p) : "—"}</td><td>${p?.snr ?? "—"}</td><td>${p?.engy ?? "—"}</td><td>${echoLockLabel(f)}</td>${diagCells(f, source)}<td>${f.s0Batches ? s0BatchText(f.s0Batches) : echoS1Summary(f.s1Timing)}</td></tr>`).join("");
  }
  function render() {
    const frames = trace?.frames || [], all = frames.flatMap(f => f.peaks);
    const range = (key, div = 1) => {
      if (!all.length) return "—";
      const v = all.map(p => p[key] / div), digits = div === 1 ? 0 : 2;
      return `${Math.min(...v).toFixed(digits)}–${Math.max(...v).toFixed(digits)}`;
    };
    const rules = trace?.rules;
    $("Rules").hidden = !rules;
    $("RulesText").textContent = !rules ? "" : rules.kind === "3stage" ?
      `长按三段跳扫：` + (rules.stageT[0] === 0 ? `S0 无屏蔽预扫 2×256 发${rules.candidateV === 2 ? "，峰不足按需补扫后按 TOF 选近档复测" : "，近档复测"}（30 V，上限 ${rules.stageCap[0]} 发）→ ` : `S0 阈值 ${rules.stageT[0]}／${rules.stageCap[0]} 发（160 m，16 V）→ `) +
      `S1 阈值 ${rules.stageT[1]}／${rules.stageCap[1]} 发（650 m，${rules.s1Vld / 1000} V）→ ` +
      `S2 阈值 ${rules.stageT[2]}／${rules.stageCap[2]} 发（1500 m，36 V）。每段 ${rules.div} 批，` +
      `按 SNR 判定的段达标即结束；有跳段闸门的段，第 2、4 批判弱则跳段。未达标不代表没有候选峰。` +
      `近探 ${rules.nearCm / 100} m 内且 Engy > ${rules.nearEngy} 直接出结果。` +
      `短按仍是原来的预扫＋五档主扫，并保留复扫／增强。` +
      (rules.candidateV ? `无结果帧的候选为未补偿真峰，只供排查，不参与锁旗。` : "") :
      `1 近探：距离 < ${rules.nearCm / 100} m 且 Engy > ${rules.nearEngy} → 2 近距细扫。` +
      `3 预扫：峰数门槛 ≥ ${rules.pilotPeaks}；长按到预扫预算即进主扫。` +
      `4 主扫：多峰（≥ ${rules.pilotPeaks}）或首峰 SNR > ${rules.strongSnr}；` +
      `逐峰 SNR 在 ${rules.splitM} m 内（不含）≥ ${rules.snrNear}、其余 ≥ ${rules.snrFar}，` +
      `且累计 ≥ ${rules.minShots} 脉冲；否则扫到脉冲预算。长按预算参数 ${rules.sweepMs} ms，不是实测用时。` +
      `主扫选档（TOF 原码）：1 <2000；2 <16000 或 TOF≤32000 且 SNR≥150；3 其余 <32000；` +
      `4 有峰的剩余档；5 预扫无峰。5 复扫／6 增强：长按关闭，短按仍按原规则（增强距离门槛 ${rules.enhanceM} m）。`;
    $("Table").hidden = !frames.length;
    csv.disabled = !frames.length;
    $("Stats").textContent = frames.length ? `${frames.length} 帧 · ${frames.filter(f=>!f.peaks.length && !f.candidate && !f.refine).length} 空帧 · ${all.length} 结果峰${rules?.candidateV ? ` · ${frames.filter(f=>f.candidate || f.refine).length} 诊断帧` : ""} · ${frames.some(f=>f.lock || f.windowMs) ? "有锁定" : "未锁定"}｜距离 ${range("cm", 100)} m · SNR ${range("snr")} · Engy ${range("engy")}` : "";
    $("Rows").innerHTML = frames.map(tableRows).join("");
    plot();
  }
  field.addEventListener("change", plot);
  csv.addEventListener("click", () => {
    if (!trace?.frames.length) return;
    const a = document.createElement("a");
    const url = URL.createObjectURL(new Blob(["\uFEFF", echoCsv(trace)], { type:"text/csv;charset=utf-8" }));
    a.href = url;
    a.download = `flag_echo_${trace.generation}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });
  button.addEventListener("click", async () => {
    button.disabled = true;
    csv.disabled = true;
    status.textContent = "正在读取主控回波摘要…";
    try {
      trace = await reader.read((n, count, activity) => {
        const at = count == null ? "读取快照头" : `读取 ${n}/${count} 帧`;
        status.textContent = activity ? `${at}：${activity}` : `${at}…`;
      });
      status.textContent = trace.frames.length
        ? `读取完成 · 快照 ${trace.generation} · 三色为帧内峰序，虚线为锁定，底部灰点为空帧${trace.rules ? "；表格右侧可看阶段与采测用时" : "；此固件未提供阶段诊断"}`
        : "没有连测记录，请按住 SHOT 扫一轮再松手。";
      if (trace.diagnosticWarning) status.textContent += `；${trace.diagnosticWarning}，已保留基础峰值和锁定窗，未解析阶段诊断。`;
      render();
    } catch (e) {
      status.textContent = e.message + (trace?.frames.length ? ` 已保留上次快照 ${trace.generation}，仍可导出。` : "");
    } finally {
      csv.disabled = !trace?.frames.length;
      button.disabled = false;
    }
  });
}
