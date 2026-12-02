import { DBG_TUN_APP, openCommand, closeCommand, rawCommand, CAP_HIST, CAP_SWEEP_FINAL, RAW161_BYTES, MF, WHY, CMD, cmdCommand } from "./dbg_tunnel.mjs?v=26";

/* 调试直通面板：按钮 + 文本日志 + 逐批表格 + 直方图原始字节。
 * 布局跟随既有「测距板」tab，不新开页面。 */
// 只对已收到的数据做显示聚合，不能把原始字节当作已经解码的 bin。
/* 只画 30 m 以内：整机只看这个量程。 */
export const MAX_M = 30;

export function previewMaxBuckets(samples, limit = 24) {
  const n = Math.min(samples.length, limit);
  return Array.from({ length: n }, (_, i) => {
    const from = Math.floor(i * samples.length / n);
    const to = Math.floor((i + 1) * samples.length / n);
    let peak = samples[from];
    for (let j = from + 1; j < to; j++) peak = Math.max(peak, samples[j]);
    return { from, to, peak };
  });
}

/* 画图与 CSV 共用接收端解码；没有可解码的点也保留原始字节。 */
function decodeLocalForExport(batch) {
  const raw = batch?.raw;
  if (raw?.length !== RAW161_BYTES) return null;
  const step = batch.step, offset = batch.startDelay * 32 * batch.tdcCm / 100;
  const bins = new Map(batch.points.filter((p) => p.m <= MAX_M).map((p) => [p.bin, p.val]));
  const hex = "0x" + Array.from(raw, (v) => v.toString(16).padStart(2, "0")).join("");
  return { bins, step, offset, hex };
}


/* 能量 -> 颜色（深蓝 -> 青 -> 黄 -> 红），t 归一化 0..1 */
function heatRGB(t) {
  const s = [[15, 23, 42], [30, 64, 175], [16, 185, 129], [250, 204, 21], [239, 68, 68]];
  const x = Math.max(0, Math.min(1, t)) * (s.length - 1);
  const i = Math.min(s.length - 2, Math.floor(x)), f = x - i;
  return [0, 1, 2].map((k) => Math.round(s[i][k] * (1 - f) + s[i + 1][k] * f));
}
const rownames = ["R0", "R1", "R2", "R3", "R4", "R5"];
const colnames = ["C0", "C1", "C2", "C3"];

/* 直方图画布：按当前缩放画柱，可选对数纵轴 */
function drawHistCanvas(id, pts, zoomM, logY) {
  const cv = document.getElementById(id);
  if (!cv) return;
  const W = cv.clientWidth || 640, H = cv.clientHeight || 260;
  cv.width = W; cv.height = H;
  const ctx = typeof cv.getContext === "function" ? cv.getContext("2d") : null;
  if (!ctx) return;
  ctx.fillStyle = "#0f172a"; ctx.fillRect(0, 0, W, H);
  const vis = zoomM > 0 ? pts.filter((q) => q.m <= zoomM) : pts;
  if (!vis.length) return;
  let maxV = 1;
  for (const q of vis) if (q.v > maxV) maxV = q.v;
  const top = logY ? Math.log10(maxV + 1) : maxV;
  const yOf = (v) => logY ? (1 - Math.log10(v + 1) / top) : (1 - v / top);
  const L = 52, R = 12, T = 12, B = 26;
  const pw = W - L - R, ph = H - T - B;
  const xMin = vis[0].m, xMax = vis[vis.length - 1].m || 1;
  const xOf = (m) => L + ((m - xMin) / Math.max(1e-6, xMax - xMin)) * pw;
  /* 网格 + 纵轴刻度 */
  ctx.strokeStyle = "rgba(255,255,255,.12)"; ctx.fillStyle = "#94a3b8";
  ctx.font = "11px system-ui"; ctx.textAlign = "right";
  for (let k = 0; k <= 4; k++) {
    const y = T + (ph * k) / 4;
    ctx.beginPath(); ctx.moveTo(L, y); ctx.lineTo(W - R, y); ctx.stroke();
    const v = logY ? Math.pow(10, top * (1 - k / 4)) - 1 : top * (1 - k / 4);
    ctx.fillText(Math.round(v) >= 1000 ? (v / 1000).toFixed(1) + "k" : String(Math.round(v)), L - 6, y + 4);
  }
  /* 柱 */
  const bw = Math.max(1, pw / vis.length * 0.9);
  ctx.fillStyle = "#38bdf8";
  for (const q of vis) {
    const y = T + ph * yOf(q.v);
    ctx.fillRect(xOf(q.m) - bw / 2, y, bw, T + ph - y);
  }
  /* 最高三根标字 */
  const top3 = [...vis].sort((a, b) => b.v - a.v).slice(0, 3);
  ctx.fillStyle = "#fca5a5"; ctx.textAlign = "center"; ctx.font = "11px system-ui";
  for (const q of top3) ctx.fillText(q.m.toFixed(2) + "m", Math.min(W - 30, Math.max(L + 20, xOf(q.m))), T + 12);
  /* 横轴刻度 */
  ctx.fillStyle = "#94a3b8"; ctx.textAlign = "center";
  for (let k = 0; k <= 6; k++) {
    const m = xMin + ((xMax - xMin) * k) / 6;
    ctx.fillText(m.toFixed(1) + "m", L + (pw * k) / 6, H - 8);
  }
}
export function bindTunnelPanel(tunnel, sendFrame) {
  const box = document.getElementById("bdTunnel");
  if (!box) return;
  const $ = (id) => document.getElementById(id);
  const openBtn = $("bdTunOpen"), closeBtn = $("bdTunClose"), clearBtn = $("bdTunClear"), histBtn = $("bdTunHist");
  const status = $("bdTunStatus"), logEl = $("bdTunLog"), tableEl = $("bdTunTable"), plotEl = $("bdTunPlot");
  const infoBox = $("bdTunSpadBox"), spotBox = $("bdTunSpotView"), histBox = $("bdTunHistView");
  let histZoom = 10, histLog = false;

  const qsa = (sel) => {
    try { return typeof document.querySelectorAll === "function" ? Array.from(document.querySelectorAll(sel) || []) : []; }
    catch (_) { return []; }
  };

  /* tab 切换 */
  for (const btn of qsa("#bdTunTabs button")) {
    btn.addEventListener("click", () => {
      for (const b2 of qsa("#bdTunTabs button")) b2.classList.toggle("on", b2 === btn);
      for (const pane of qsa("#bdTunnel .tunPane"))
        pane.hidden = pane.dataset.pane !== btn.dataset.tun;
      renderCmd();
    });
  }
  for (const btn of qsa(".tunZoom")) {
    btn.addEventListener("click", () => {
      const z = btn.dataset.z;
      if (z === "log-y") { histLog = !histLog; btn.classList.toggle("on", histLog); }
      else {
        histZoom = Number(z);
        for (const b2 of qsa(".tunZoom")) if (b2.dataset.z !== "log-y") b2.classList.toggle("on", b2 === btn);
      }
      renderCmd();
    });
  }
  let session = 0;
  let busy = false, deadline = 0, feedback = "";
  /* 记住"要进调试"：刷新页面后自动重连，主控还占着旧会话时按 1.2 s 重试，直到 READY。 */
  const ARMED_KEY = "dbgTunArmed";
  let armed = false;
  try { armed = localStorage.getItem(ARMED_KEY) === "1"; } catch (_) { armed = false; }
  const setArmed = (v) => { armed = v; try { v ? localStorage.setItem(ARMED_KEY, "1") : localStorage.removeItem(ARMED_KEY); } catch (_) {} };
  let requestId = 0, capture = null;

  function updateButtons() {
    const active = tunnel.state.active && tunnel.state.session === session;
    /* 进入/退出都由人工决定：两个按钮常亮，不再自动禁用。 */
    if (openBtn) openBtn.disabled = false;
    if (closeBtn) closeBtn.disabled = false;
    if (histBtn) { histBtn.disabled = busy || !!deadline || !active || !(tunnel.state.caps & CAP_HIST);
      histBtn.textContent = capture ? "停止抓图" : "开始抓图"; }
  }

  async function command(open) {
    if (busy) return;
    deadline = 0;                       /* 手动点击即打断上一次等待 */
    if (open) {
      const st0 = tunnel.state;
      const fresh = st0.lastFrame && (Date.now() - st0.lastFrame < 3000);
      if (st0.active && st0.session === session && fresh) {
        feedback = "已在这个调试会话里（3 s 内收到过设备帧）"; render(); return;
      }
      tunnel.reset();
      session = (Math.random() * 0xffff) | 1;
      setArmed(true);
    } else {
      if (!tunnel.state.active) { feedback = "当前没有调试会话，无需退出"; render(); return; }
      if (tunnel.state.session) session = tunnel.state.session;
    }
    busy = true;
    capture = null;
    feedback = open ? "正在发送 OPEN…" : "正在发送 CLOSE…";
    render();
    try {
      await sendFrame(DBG_TUN_APP, open ? openCommand(session) : closeCommand(session));
      if (open) {
        feedback = "OPEN 已发送，等待主控 READY…";
        deadline = Date.now() + 2500;
      } else {
        /* 不等回执：本地立即退出，避免"退不出来"的观感。 */
        tunnel.markClosed?.();
        feedback = "已退出调试（本地断开；设备 5 s 空闲后自行关闭）";
        deadline = 0;
      }
    } catch (e) {
      feedback = `发送失败：${e.message}`;
    } finally {
      busy = false;
      render();
    }
  }

  openBtn?.addEventListener("click", () => command(true));
  closeBtn?.addEventListener("click", () => { setArmed(false); command(false); });
  /* 页面刷新/切回来时：设备还在调试就直接接管会话；还没进就自动重连。 */
  /* 3 s 没有设备帧 = 会话已失效（固件重启/掉线），界面自动回到空闲。 */
  setInterval(() => {
    const st = tunnel.state;
    if (st.active && st.lastFrame && Date.now() - st.lastFrame > 3000) {
      tunnel.markStale?.();
      feedback = "设备 3 s 无帧，已判定会话结束";
      render();
    }
  }, 1000);
  let retries = 0;
  setInterval(() => {
    if (busy || deadline) return;
    const st = tunnel.state;
    if (st.active) { session = st.session; retries = 0; return; }
    if (!armed || retries >= 15) return;
    retries++;
    command(true);
  }, 1200);
  histBtn?.addEventListener("click", async () => {
    if (busy || deadline || !tunnel.state.active || tunnel.state.session !== session || !(tunnel.state.caps & CAP_HIST)) return;
    const stopping = !!capture;
    const id = stopping ? capture.id : (requestId = (requestId % 0x7ffd) + 1);
    busy = true;
    feedback = stopping ? "正在关闭抓图…" : "抓图请求发送中…"; render();
    try {
      await sendFrame(DBG_TUN_APP, rawCommand(session, id, stopping));
      if (stopping) { capture = null; feedback = "已关闭抓图（接单常驻已取消）"; }
      else { capture = { id, until: Date.now() + 8000, ack: false }; feedback = "请求已发，等待主控接单…"; }
    } catch (e) { feedback = `抓图命令发送失败：${e.message}`; }
    finally { busy = false; render(); }
  });

  /* ---------------- 免会话命令：SPAD 6x4 光斑 / 直方图 / 参数 ---------------- */

  const HEAT = ["#ffffff", "#dbeafe", "#93c5fd", "#3b82f6", "#1d4ed8", "#1e3a8a"];

  let cmdPending = null;
  async function sendCmd(code) {
    if (!tunnel.state.active) { feedback = "先点“进入调试”，再发命令"; render(); return; }
    try {
      if (code === CMD.HIST) tunnel.state.histCmdSlices = null;
      await sendFrame(DBG_TUN_APP, cmdCommand(session || tunnel.state.session, code));
      const waitMs = code === CMD.INFO ? 2000 : code === CMD.SPAD ? 4000 : 12000;
      cmdPending = { code, at: Date.now(), waitMs };
      feedback = code === CMD.SPAD ? "光斑扫描中（24 格，约 0.2 s）…"
               : code === CMD.HIST ? "直方图采集中（4 片逐片回）…" : "命令已发，等回包…";
    } catch (e) { feedback = `命令发送失败：${e.message}`; }
    render();
  }
  $("bdTunSpad")?.addEventListener("click", () => sendCmd(CMD.SPAD));
  $("bdTunHistCmd")?.addEventListener("click", () => sendCmd(CMD.HIST));
  $("bdTunInfo")?.addEventListener("click", () => sendCmd(CMD.INFO));

  function renderCmd() {
    const cmd = tunnel.state.cmd;
    if (cmdPending) {
      if (cmd && cmd.at >= cmdPending.at) cmdPending = null;
      else if (Date.now() - cmdPending.at > cmdPending.waitMs) {
        feedback = `未收到应答（超时 ${((Date.now() - cmdPending.at) / 1000).toFixed(1)} s）`;
        cmdPending = null;
      }
    }
    if (!cmd || !cmd.data) return;
    const d = cmd.data;
    if (cmd.code === CMD.SPAD && d.length >= 45 && spotBox) {
      /* d = p.slice(1)：d[0]=res，d[1..4]=全开(e,d)，d[5..8]=R0，…，d[29..]=C0 */
      const all = (d[1] << 8) | d[2];
      const rows = [], cols = [];
      for (let r = 0; r < 6; r++) rows[r] = (d[5 + r * 4] << 8) | d[6 + r * 4];
      for (let c = 0; c < 4; c++) cols[c] = (d[5 + (6 + c) * 4] << 8) | d[6 + (6 + c) * 4];
      let mx = 1;
      const grid = [];
      for (let r = 0; r < 6; r++) for (let c = 0; c < 4; c++) {
        const v = all > 0 ? Math.round((rows[r] * cols[c]) / all) : 0;   /* 行×列/全开 估能量 */
        grid[r * 4 + c] = v; if (v > mx) mx = v;
      }
      spotBox.innerHTML =
        `<p class="hint">全开能量 ${all} · 最大值 ${mx}（行×列÷全开 估计单格）</p>
         <div class="spotWrap"><canvas id="bdSpotCv" style="width:360px;height:270px;border-radius:10px"></canvas>
         <div><div class="spotGrid" id="bdSpotGrid"></div>
         <p class="hint" style="margin-top:10px">实测行 / 列能量</p>
         <div id="bdSpotBars" style="font-size:12px;font-variant-numeric:tabular-nums"></div></div></div>`;
      const cv = $("bdSpotCv");
      const ctx0 = cv && typeof cv.getContext === "function" ? cv.getContext("2d") : null;
      if (cv && ctx0) {
        const W = 360, H = 270, SW = 4, SH = 6;
        cv.width = W; cv.height = H;
        const ctx = ctx0, img = ctx.createImageData(W, H);
        for (let y = 0; y < H; y++) {
          for (let x = 0; x < W; x++) {
            const fx = (x / (W - 1)) * (SW - 1), fy = (y / (H - 1)) * (SH - 1);
            const x0 = Math.floor(fx), y0 = Math.floor(fy);
            const x1 = Math.min(SW - 1, x0 + 1), y1 = Math.min(SH - 1, y0 + 1);
            const ax = fx - x0, ay = fy - y0;
            const v = grid[y0 * 4 + x0] * (1 - ax) * (1 - ay) + grid[y0 * 4 + x1] * ax * (1 - ay) +
                      grid[y1 * 4 + x0] * (1 - ax) * ay + grid[y1 * 4 + x1] * ax * ay;
            const t = Math.min(1, v / mx);
            const [r0, g0, b0] = heatRGB(t);
            const o = (y * W + x) * 4;
            img.data[o] = r0; img.data[o + 1] = g0; img.data[o + 2] = b0; img.data[o + 3] = 255;
          }
        }
        ctx.putImageData(img, 0, 0);
      }
      const gEl = $("bdSpotGrid");
      if (gEl) {
        let html = `<div></div>` + [0, 1, 2, 3].map((c) => `<div class="spotLbl">C${c}</div>`).join("");
        for (let r = 0; r < 6; r++) {
          html += `<div class="spotLbl">R${r}</div>`;
          for (let c = 0; c < 4; c++) {
            const v = grid[r * 4 + c], t = Math.min(1, v / mx);
            const [rr, gg, bb] = heatRGB(t);
            html += `<div class="spotCell" style="background:rgb(${rr},${gg},${bb});color:${t > 0.55 ? "#fff" : "#0b1220"}"><b>${v}</b></div>`;
          }
        }
        gEl.innerHTML = html;
      }
      const bEl = $("bdSpotBars");
      if (bEl) {
        const bar = (name, v) => {
          const t = Math.min(1, v / Math.max(1, Math.max(...rows, ...cols)));
          const [rr, gg, bb] = heatRGB(t);
          return `<div style="display:flex;align-items:center;gap:6px;margin:2px 0"><span style="width:26px;color:#6b7280">${name}</span>` +
            `<span style="flex:1;height:8px;border-radius:4px;background:#eef1f6;overflow:hidden"><i style="display:block;height:8px;width:${(t * 100).toFixed(0)}%;background:rgb(${rr},${gg},${bb})"></i></span>` +
            `<span style="width:52px;text-align:right">${v}</span></div>`;
        };
        bEl.innerHTML = rownames.map((n, r) => bar(n, rows[r])).join("") + colnames.map((n, c) => bar(n, cols[c])).join("");
      }
      feedback = "光斑已收到";
    }
    if (cmd.code === CMD.INFO && d.length >= 7 && infoBox) {
      const tdc = ((d[1] << 8) | d[2]) / 100;
      const shots = (d[6] | (d[7] << 8));
      infoBox.innerHTML = `<p class="hint">当前档位：RES${d[0]} · TDC ${tdc.toFixed(4)} cm/格 · StartDelay ${d[3]} · 电压 ${(d[4] << 8) | d[5]} mV · 每批 ${shots} 发 · 帧 ${(d[8] | (d[9] << 8))}</p>`;
      feedback = "参数已收到";
    }
    if (cmd.code === CMD.HIST && histBox) {
      const slices = tunnel.state.histCmdSlices;
      if (!slices || !slices.some(Boolean)) { histBox.innerHTML = `<p class="hint">等直方图回包…</p>`; return; }
      const g = tunnel.state.histCmd || { res: 0, tdcCm: 4.16378, sd: 0 };
      const step = Math.pow(2, g.res) * g.tdcCm / 100, off = g.sd * 32 * g.tdcCm / 100;
      const pts = [];
      for (let s = 0; s < 4; s++) {
        const bu = slices[s]; if (!bu) continue;
        for (let i = 0; i < bu.length; i++) {
          if (!bu[i]) continue;
          const bin = (s * 128 + i) * 4;
          pts.push({ p: s * 128 + i, m: bin * step + off, v: Math.round(Math.pow(bu[i] * 0.6318, 2)), b8: bu[i] });
        }
      }
      if (!pts.length) { histBox.innerHTML = `<p class="hint">直方图全 0（这一帧没有回波？）</p>`; return; }
      const spanM = 512 * 4 * step;
      histBox.innerHTML =
        `<canvas id="bdHistCv" class="histCv"></canvas>
         <div class="histLegend"><span>每点 ${(step * 400).toFixed(1)} cm</span><span>量程 ${spanM.toFixed(0)} m</span>
         <span id="bdHistPeaks"></span></div>
         <details style="margin-top:8px"><summary class="hint">数值表（点号 / 距离 / 计数）</summary>
         <div style="max-height:260px;overflow:auto"><table class="echo-table"><thead><tr><th>点号</th><th>距离 m</th><th>计数</th></tr></thead><tbody>` +
        pts.map((q) => `<tr><td>${q.p}</td><td>${q.m.toFixed(2)}</td><td>${q.v}</td></tr>`).join("") +
        `</tbody></table></div></details>`;
      drawHistCanvas("bdHistCv", pts, histZoom, histLog);
      const top = [...pts].sort((a, b) => b.v - a.v).slice(0, 3);
      const pk = $("bdHistPeaks");
      if (pk) pk.innerHTML = "峰值：" + top.map((q) => `${q.m.toFixed(2)} m(${q.v})`).join(" · ");
    }
  }

  /* 全图和局部图一起导出，同帧同段同批只留一份；缺失的格留空。 */
  $("bdTunExport")?.addEventListener("click", () => {
    const all = collectViews(), full = all.filter((v) => v.full30);
    const key = (no, b) => `${no}:${b.phase}:${b.batch}`;
    const has = new Set(full.filter((v) => v.batchMeta).map((v) => key(v.frameNo, v.batchMeta)));
    const locals = all.filter((v) => {
      if (!v.localOnly || v.raw?.length !== RAW161_BYTES) return false;
      const k = key(v.frameNo, v);
      if (has.has(k)) return false;
      has.add(k); return true;
    });
    const views = full.concat(locals).sort((a, b) => a.frameNo - b.frameNo);
    if (!views.length) { feedback = "还未收到可导出的波形；有结算记录不等于收到波形"; render(); return; }
    const names = views.map((v) => {
      const base = `frame_${v.frameNo}`;
      if (!views.some((x) => x !== v && x.frameNo === v.frameNo)) return base;
      return `${base}_${v.full30 ? "full" : `p${v.phase}_b${v.batch}`}`;
    });
    const rows = [["bin", "distance_m", ...names]];
    const meta = (name, get) => rows.push([name, "", ...views.map(get)]);
    const pick = (v, k) => (v.full30 ? v.batchMeta?.[k] : v[k]) ?? "";
    meta("kind", (v) => v.full30 ? "full_0_30m" : v.final ? "final_window" : "batch_window");
    meta("dist_m", (v) => v.distCm ? (v.distCm / 100).toFixed(2) : "");
    meta("why", (v) => v.final ? (WHY_TXT[v.final.why] || "") : "");
    for (const [name, attr] of [["phase", "phase"], ["batch", "batch"], ["resolution", "res"],
      ["start_delay", "startDelay"], ["valid_num", "valid"], ["engy", "engy"], ["snr", "snr"],
      ["shots", "shots"], ["vld_mv", "vldMv"]]) meta(name, (v) => pick(v, attr));
    meta("tdc_cm_per_bin", (v) => v.tdcCm);
    if (full.length) {
      meta("clipped_bins", (v) => v.clipped ?? "");
      const axis = full.every((v) => v.tdcCm === full[0].tdcCm) ? full[0] : null;
      for (let bin = 0; bin < 768; bin++) {
        const m = axis?.points[bin].m;
        const values = views.map((v) => {
          const point = v.full30 ? v.points[bin] : null;
          return !point || point.m > MAX_M ? "" : point.clipped ? "CLIPPED" : point.val;
        });
        if (values.some((v) => v !== "")) rows.push([bin, m?.toFixed(4) ?? "", ...values]);
      }
    }
    const local = views.map((v) => decodeLocalForExport(v.full30 ? v.batchMeta : v));
    rows.push([], ["local_bin", "distance_m", ...names]);
    rows.push(["local_hist_hex", "", ...local.map((l) => l?.hex ?? "")]);
    const grid = local.find(Boolean);
    const commonGrid = grid && local.every((l) => !l || (l.step === grid.step && l.offset === grid.offset));
    const localBins = [...new Set(local.flatMap((l) => l ? [...l.bins.keys()] : []))].sort((a, b) => a - b);
    for (const bin of localBins) {
      const m = commonGrid ? (bin * grid.step + grid.offset).toFixed(4) : "";
      rows.push([bin, m, ...local.map((l) => l?.bins.get(bin) ?? "")]);
    }
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([rows.map((r) => r.join(",")).join("\n")], { type: "text/csv" }));
    link.download = `hist_waveforms_${views.length}.csv`;
    link.click();
    const url = link.href;
    setTimeout(() => URL.revokeObjectURL?.(url), 1000);
    feedback = `已导出 ${views.length} 列波形（${full.length} 全图 / ${locals.length} 局部图）`;
    render();
  });

  clearBtn?.addEventListener("click", () => {
    tunnel.log.length = 0;
    tunnel.frames.clear();
    tunnel.updates.status++; tunnel.updates.log++; tunnel.updates.data++;
    render();
  });

  const stageName = (phase) => phase >= 3 && phase <= 5 ? `S${phase - 3}` : phase ? `阶段 ${phase}` : "—";
  /* 一帧最多一行：同帧重复结算只覆盖不追加。 */
  /* 结算原因只说事实：谁出的数、卡在哪一道门槛。 */
  const WHY_TXT = {
    [WHY.LIB]: "库判距", [WHY.FB2]: "S2 软件兜底", [WHY.LOW_RAW]: "有候选·SNR 不足",
    [WHY.SHAPE]: "有候选·峰形不合格", [WHY.LOW_LIB]: "库有峰·SNR 不足",
    [WHY.LIMIT]: "未判距·到上限", [WHY.FAULT]: "采集失败",
    [WHY.NO_SAMPLE]: "没取到样本", [WHY.OFFSET]: "补偿后为 0",
    [WHY.SOFT]: "软件峰出数", [WHY.NO_PEAK]: "过线·没找到峰位",
    [WHY.TIMEOUT]: "全帧超时", [WHY.NO_LIB]: "过线·库没给距离", [WHY.LOW_SNR]: "SNR 低于跳线", [WHY.GRAPH]: "图峰兜底",
  };
  const okWhY = (w) => w === WHY.LIB || w === WHY.FB2 || w === WHY.SOFT || w === WHY.GRAPH;
  const m2 = (cm) => (cm ? `${(cm / 100).toFixed(2)} m` : "—");
  /* 本帧的数值行：哪一段第几批、库与软件峰并排、判定 SNR 和两条线。 */
  function finalDetail(fn) {
    const p = [`阶段 ${stageName(fn.endPhase)}`];
    if (fn.done && fn.plan) p.push(`第 ${fn.done}/${fn.plan} 批`);
    if (fn.distCm && fn.libCm && fn.softCm && fn.libCm === fn.distCm) {
      const d = (fn.softCm - fn.libCm) / 100;
      p.push(`库 ${m2(fn.libCm)} · 软件 ${m2(fn.softCm)} · 差 ${d >= 0 ? "+" : ""}${d.toFixed(2)} m`);
    } else if (fn.libCm) {
      p.push(`库 ${m2(fn.libCm)}${fn.softCm ? ` · 软件 ${m2(fn.softCm)}` : ""}`);
    } else if (fn.softCm) {
      p.push(`软件峰 ${m2(fn.softCm)}`);
    }
    if (fn.snr || fn.gate) p.push(`SNR ${fn.snr}${fn.gate || fn.jumpGate ? ` / 门槛 ${fn.gate}${fn.jumpGate !== undefined ? `·${fn.jumpGate}` : ""}` : ""}`);
    if (fn.flags & 0x08) p.push(`峰位 ${fn.peakRaw}${fn.peakVal ? `·${fn.peakVal}` : ""}`);
    if (fn.why === WHY.GRAPH) p.push(`图峰 SNR ${fn.peakVal}`);
    if (fn.ms) p.push(`${fn.ms} ms`);
    return p.join(" · ");
  }
  const cm = (v) => (v ? (v / 100).toFixed(2) + " m" : "—");
  const BLOCKS = "▁▂▃▄▅▆▇█";
  const spark = (bins) => {
    if (!bins || !bins.length) return "";
    const top = Math.max(1, ...bins);
    return bins.map((v) => BLOCKS[Math.min(7, Math.round((v / top) * 7))]).join("");
  };

  /* 左：帧列表；右：大图 + 详情（照搬旧上位机的布局） */
  if (tableEl && plotEl && !document.getElementById("bdTunPanels")) {
    const wrap = document.createElement("div");
    wrap.id = "bdTunPanels";
    wrap.style.cssText = "display:flex;gap:12px;align-items:flex-start;margin-top:8px";
    tableEl.parentNode.insertBefore(wrap, tableEl);
    wrap.appendChild(tableEl);
    wrap.appendChild(plotEl);
    tableEl.style.cssText = "flex:0 0 250px;max-height:440px;overflow:auto";
    plotEl.style.cssText = "flex:1 1 auto;min-width:0";
  }
  let picked = "";                  /* "帧号:批号"，默认跟最新一批 */
  const keyOf = (v) => String(v.frameNo);
  const fullViews = () => collectViews().filter((v) => v.full30);
  /* 结算行优先：这一帧到底出了什么、卡在哪。没有结算包才回退旧的全图行。 */
  function finalView(f) {
    const s = f.final && f.final.sample;
    if (!s) return null;
    return { frameNo: f.frameNo, batch: s.batch, phase: s.phase, res: s.res, startDelay: s.startDelay,
      tdcCm: s.tdcCm, step: s.step, shots: s.shots, addedShots: s.addedShots, valid: s.valid,
      distCm: f.final.distCm, engy: s.engy, snr: s.snr, vldMv: s.vldMv, raw: s.raw, points: s.points,
      peakBin: s.peakBin, peakVal: s.peakVal, peakM: s.peakM, sum: s.sum, localOnly: true, final: f.final };
  }

  /* 左栏一行 = 一个批次的整图；旧版 161 B 单图也兼容成一条 */
  function collectViews() {
    const out = [];
    for (const f of tunnel.state.frames.values()) {
      const complete = f.histRes === 0 && f.histSd === 0 && Number.isFinite(f.histTdc) &&
        f.histTdc > 0 && 767 * f.histTdc / 100 >= MAX_M &&
        Array.from({ length: 6 }, (_, i) => f.histSegs?.[i]?.length === 128).every(Boolean);
      if (complete) {
        /* 逐格原图：0~32 m，每格 4.16 cm（RES0），128 格一帧拼起来 */
        const res = f.histRes || 0, tdc = f.histTdc || 0.0416378, sd = f.histSd || 0;
        const points = [];
        for (let s = 0; s < 6; s++) {
          const seg = f.histSegs[s];
          if (!seg) continue;
          for (let i = 0; i < seg.length; i++) {
            const bin = s * 128 + i;
            /* 固件做过开方压缩（×1.583），这里平方还原成计数 */
            const val = Math.round(Math.pow(seg[i] * 0.6318, 2));
            points.push({ bin, val, clipped: seg[i] === 255, m: bin * tdc / 100 });
          }
        }
        const raw = new Uint8Array(768);
        for (let s = 0; s < 6; s++) raw.set(f.histSegs[s], s * 128);
        const peak = points.filter((q) => q.m <= MAX_M).reduce((a, b) => (b.val > a.val ? b : a), points[0]);
        const batchMeta = f.batches?.length === 1 && f.batches[0].batch === 1 &&
          f.batches[0].res === res && f.batches[0].startDelay === sd ? f.batches[0] : null;
        const clipped = points.filter((q) => q.m <= MAX_M && q.clipped).length;
        out.push({ frameNo: f.frameNo, batch: 0, ds: true, full30: true, batchMeta, clipped, phase: 0, res,
          startDelay: sd, tdcCm: tdc, shots: 0, addedShots: 0, valid: f.histDist ? 1 : 0,
          distCm: f.histDist || 0, engy: 0, snr: 0, vldMv: 0, raw, points,
          peakBin: peak.bin, peakVal: peak.val, peakM: peak.m,
          sum: points.reduce((a, q) => a + q.val, 0) });
      }
      if (f.hist && f.hist.length && f.histPpb > 1) {
        /* 全图抽点：0~10.6 m 一条连续曲线（每点 histPpb 个 bin）。 */
        const ppb = f.histPpb, res = f.histRes || 0, tdc = f.histTdc || 0.0416378, sd = f.histSd || 0;
        const scale = f.histScale ? f.histScale / 255 : 1;
        const points = Array.from(f.hist, (raw, i) => {
          const bin = i * ppb;
          const val = f.histScale ? Math.round(raw * scale) : raw;
          return { bin, val, m: ((bin * Math.pow(2, res)) + sd * 32) * tdc / 100 };
        });
        const peak = points.reduce((a, b) => (b.val > a.val ? b : a), points[0]);
        out.push({ frameNo: f.frameNo, batch: 0, ds: true, phase: f.histBatch || 0, res,
          startDelay: sd, tdcCm: tdc, shots: 0, addedShots: 0, valid: f.histDist ? 1 : 0,
          distCm: f.histDist || 0, engy: 0, snr: 0, vldMv: 0, raw: f.hist, points,
          peakBin: peak.bin, peakVal: peak.val, peakM: peak.m,
          sum: points.reduce((a, q) => a + q.val, 0) });
      }
      if (f.final) { const v = finalView(f); if (v) out.push(v); }
      if (f.batches && f.batches.length) {
        for (const b of f.batches) out.push({ frameNo: f.frameNo, ...b, localOnly: true });
      } else if (f.hist && f.hist.length && !f.histPpb) {
        const points = Array.from(f.hist, (val, bin) => ({ bin, val, m: bin }));
        const peak = points.reduce((a, b) => (b.val > a.val ? b : a), points[0]);
        out.push({ frameNo: f.frameNo, batch: f.histBatch ?? 0, phase: 0, res: f.histRes ?? 0,
          startDelay: 0, tdcCm: 0, shots: 0, addedShots: 0, valid: 0, distCm: 0, engy: 0,
          snr: 0, vldMv: 0, raw: f.hist, points, peakBin: peak.bin, peakVal: peak.val, peakM: peak.m,
          sum: points.reduce((a, q) => a + q.val, 0) });
      }
    }
    return out.sort((a, b) => (a.frameNo - b.frameNo) || (a.batch - b.batch));
  }

  const seen = { status: -1, log: -1, data: -1 };
  const changed = (key) => {
    const now = tunnel.updates[key];
    if (seen[key] === now) return false;
    seen[key] = now;
    return true;
  };
  /* 直方图：canvas、网格、峰值标线、悬停读数（照 tofscope 的画法） */
  let cv = null, ctx = null, hoverBox = null, lastDraw = null;
  function ensureCanvas() {
    if (cv && plotEl.contains(cv)) return true;
    if (!plotEl || typeof document.createElement !== "function") return false;
    plotEl.innerHTML = "";
    cv = document.createElement("canvas");
    cv.style.cssText = "width:100%;height:340px;display:block;background:#fff;border:1px solid #e8eef5;border-radius:6px";
    plotEl.appendChild(cv);
    hoverBox = document.createElement("div");
    hoverBox.className = "meta";
    hoverBox.textContent = "把鼠标移到图上可读数";
    plotEl.appendChild(hoverBox);
    ctx = cv.getContext && cv.getContext("2d");
    cv.addEventListener("mousemove", (e) => {
      if (!lastDraw || !ctx) return;
      const r = cv.getBoundingClientRect();
      const x = (e.clientX - r.left) * (lastDraw.width / r.width);
      const d = lastDraw;
      const dist = Math.max(0, Math.min(MAX_M, (x - d.pad.l) / (d.plotW / MAX_M)));
      let idx = 0;
      d.pts.forEach((q, i) => { if (Math.abs(q.from - dist) < Math.abs(d.pts[idx].from - dist)) idx = i; });
      drawFigure(d.view, idx);
      const q = d.pts[idx];
      hoverBox.textContent = `${q.from.toFixed(2)} m · bin ${q.bin} · ${q.clipped ? "计数封顶（真实值未知）" : `近似计数 ${q.peak}`}`;
    });
    cv.addEventListener("mouseleave", () => { if (lastDraw) drawFigure(lastDraw.view, -1); });
    return true;
  }

  function drawFigure(view, hoverIdx = -1) {
    if (!ensureCanvas() || !ctx) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const W = plotEl.clientWidth || 640, H = 340;
    if (cv.width !== Math.round(W * dpr)) cv.width = Math.round(W * dpr);
    if (cv.height !== Math.round(H * dpr)) cv.height = Math.round(H * dpr);
    if (hoverIdx < 0 && lastDraw && view && lastDraw.view === view &&
        lastDraw.width === W && lastDraw.hoverIdx < 0) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    const pad = { l: 46, r: 10, t: 18, b: 28 };
    const pts0 = view?.points.filter((q) => q.m <= MAX_M);
    if (!pts0 || !pts0.length) {
      ctx.fillStyle = "#8ea1b5"; ctx.font = "13px sans-serif";
      const far = view?.points?.length ? Math.min(...view.points.map((q) => q.m)) : 0;
      const msg = !view ? "等待完整全图或单帧波形"
        : view.points?.length ? `已收到的点在 30 m 以外（最近 ${far.toFixed(1)} m）`
        : view.raw?.length === RAW161_BYTES ? "已收到 161 B，本批无可解码的窗口，仍可导出原始字节"
        : "本帧未收到波形数据";
      ctx.fillText(msg, pad.l, H / 2);
      hoverBox.textContent = view?.final ? `${msg} · ${finalDetail(view.final)}` : msg; lastDraw = null; return;
    }
    const pts = pts0.map((q) => ({ from: q.m, peak: q.val, bin: q.bin, clipped: q.clipped }));
    if (hoverIdx < 0) {
      const fn = view.final;
      const head = fn ? `#${view.frameNo} ${WHY_TXT[fn.why] || ""}` : `帧 #${view.frameNo}`;
      const source = view.localOnly ? `图源 ${stageName(view.phase)} 第 ${view.batch} 批·原始计数（空白不是 0）` : "全图 0–30 m·压缩计数";
      hoverBox.textContent = `${head} · ${m2(view.distCm)} · ${pts.length} 格 · ${source}${fn ? ` · ${finalDetail(fn)}` : ""}${view.clipped ? ` · ${view.clipped} 格封顶` : ""}`;
    }
    const top = Math.max(1, ...pts.map((p) => p.peak)) * 1.1;
    const plotW = W - pad.l - pad.r, plotH = H - pad.t - pad.b;
    const bw = Math.max(1, plotW * (view.step || view.tdcCm / 100) / MAX_M);
    const xAt = (m) => pad.l + m / MAX_M * plotW;
    const X = (m) => xAt(m);
    const Y = (v) => pad.t + plotH - (v / top) * plotH;
    ctx.strokeStyle = "#e8eef5"; ctx.fillStyle = "#8ea1b5"; ctx.font = "11px sans-serif"; ctx.lineWidth = 1;
    for (let g = 0; g <= 4; g++) {
      const v = (top / 4) * g, y = Y(v);
      ctx.beginPath(); ctx.moveTo(pad.l, y); ctx.lineTo(W - pad.r, y); ctx.stroke();
      ctx.fillText(String(Math.round(v)), 6, y + 3);
    }
    const grad = ctx.createLinearGradient(0, pad.t, 0, H - pad.b);
    grad.addColorStop(0, "rgba(59,101,200,.95)");
    grad.addColorStop(1, "rgba(59,101,200,.35)");
    let hi = 0; pts.forEach((p, i) => { if (p.peak > pts[hi].peak) hi = i; });
    /* 按真实距离落柱：局部窗口之间有缺口就直接留空，绝不补零连成一片。 */
    pts.forEach((p, i) => {
      const x = X(p.from), y = Y(p.peak);
      if (x > xAt(MAX_M)) return;
      ctx.fillStyle = i === hi ? "rgba(217,83,79,.9)" : grad;
      ctx.fillRect(x, y, Math.min(bw, W - pad.r - x), H - pad.b - y);
    });
    ctx.strokeStyle = "#c9d6e3"; ctx.beginPath();
    ctx.moveTo(pad.l, H - pad.b); ctx.lineTo(W - pad.r, H - pad.b); ctx.stroke();
    ctx.fillStyle = "#8ea1b5";
    const ticks = 10;
    for (let g = 0; g <= ticks; g++) {
      const m = MAX_M * g / ticks;
      const x = xAt(m);
      ctx.beginPath(); ctx.moveTo(x, H - pad.b); ctx.lineTo(x, H - pad.b + 4); ctx.stroke();
      ctx.fillText(String(m), Math.min(x - 4, W - pad.r - 12), H - pad.b + 17);
    }
    const px = X(pts[hi].from) + bw / 2;
    ctx.strokeStyle = "rgba(217,83,79,.55)"; ctx.setLineDash([4, 3]); ctx.beginPath();
    ctx.moveTo(px, pad.t); ctx.lineTo(px, H - pad.b); ctx.stroke(); ctx.setLineDash([]);
    ctx.fillStyle = "rgba(217,83,79,.92)";
    const dist = view.distCm ? `${(view.distCm / 100).toFixed(2)}m` : "-";
    ctx.fillText(`${pts[hi].from.toFixed(2)} m${pts[hi].clipped ? "（封顶）" : ""} · 芯片 ${dist}`, Math.min(px + 4, W - pad.r - 110), pad.t + 10);
    if (hoverIdx >= 0 && hoverIdx < pts.length) {
      const hx = X(hoverIdx) + bw / 2;
      ctx.strokeStyle = "rgba(60,80,100,.45)"; ctx.beginPath();
      ctx.moveTo(hx, pad.t); ctx.lineTo(hx, H - pad.b); ctx.stroke();
    }
    /* 轴标题：横轴距离(m)，纵轴该距离格的计数 */
    ctx.fillStyle = "#6b7f94"; ctx.font = "11px sans-serif"; ctx.textAlign = "right";
    ctx.fillText("距离 (m)", W - 6, H - 3);
    ctx.textAlign = "left"; ctx.fillText("计数", 4, 11); ctx.textAlign = "left";
    lastDraw = { view, pts, bw, pad, width: W, plotW, hoverIdx };
  }

  function render() {
    if (box.closest?.('[hidden]') || box.getClientRects?.().length === 0 || document.hidden) return;
    const st = tunnel.state;
    const disableChanged = changed("status");
    if (deadline) {
      const closing = feedback.startsWith("CLOSE");
      if (st.session === session && (closing ? !st.active : st.active)) {
        deadline = 0;
        feedback = "";
      } else if (Date.now() >= deadline) {
        deadline = 0;
        feedback = closing ? "CLOSE 已发送，但未收到回执" : "OPEN 已发送，但未收到 READY；请核对 M/S 调试固件";
      }
    }
    if (capture) {
      const c = st.capture;
      if (!st.active) { feedback = "会话已结束，抓图关闭"; capture = null; }
      else if (c?.id === capture.id && c !== capture.lastState) {
        capture.lastState = c;
        capture.ack = true;
        if (c.code === 3) { feedback = "抓图已停止"; capture = null; }
        else if (c.code === 2) feedback = `本帧 #${c.frame} 已发送 ${c.batches} 批局部图`;
        else if (c.code === 1) feedback = "主控已接单；接下来的测量会尝试上传逐批局部图，拥塞时让结算优先";
      } else if (!capture.ack && Date.now() >= capture.until) {
        feedback = "未收到主控接单，请确认 M 为逐批图版本";
        capture = null;
      }
    }
    updateButtons();
    const message = feedback || (st.active && st.session === session
      ? `调试中 · 会话 0x${st.session.toString(16)} · 收到 ${collectViews().length} 批 · 丢 ${st.drops} B${st.caps & 0x08 ? "" : " · 当前 M 不是结算监测版"}${st.finalDrops ? ` · 结算包丢弃 ${st.finalDrops}` : ""}${st.badFrames ? ` · 坏帧 ${st.badFrames}` : ""}`
      : (st.ready && st.session === session ? "会话已结束" : "空闲（未进入调试）"));
    if (disableChanged || status.textContent !== message) status.textContent = message;

    if (logEl && changed("log")) {
      logEl.textContent = tunnel.log.slice(-200).join("\n");
      logEl.scrollTop = logEl.scrollHeight;
    }

    if (!changed("data")) return;
    const views = fullViews();
    const byFrame = new Map(views.map((v) => [String(v.frameNo), v]));
    /* 一帧一行：出了数就写谁出的，没出就写卡在哪；与有没有收齐全图无关。 */
    const rows = [...tunnel.state.frames.values()]
      .filter((f) => f.final || byFrame.has(String(f.frameNo)) || ((st.caps & CAP_SWEEP_FINAL) && f.batches?.length))
      .sort((a, b) => b.frameNo - a.frameNo).slice(0, 50);
    if (autoFollow || !rows.some((f) => String(f.frameNo) === picked)) picked = rows[0] ? String(rows[0].frameNo) : "";
    if (tableEl) {
      tableEl.innerHTML = rows.map((f) => {
        const key = String(f.frameNo), selected = key === picked, fn = f.final;
        const cm = fn ? fn.distCm : (byFrame.get(key)?.distCm || 0);
        const full = byFrame.has(key);
        const label = fn ? (WHY_TXT[fn.why] || "结算") : full ? "全图 0–30 m" : "局部抓图·未收到结算";
        const tone = fn && okWhY(fn.why) ? "#127c3a" : "#b34700";
        return `<div class="tunRow${selected ? " sel" : ""}" data-key="${key}" style="cursor:pointer;padding:3px 6px;${selected ? "background:#eef3ff;font-weight:600" : ""}"><b>#${key}</b> · <span style="color:${tone}">${label}</span> · ${cm ? m2(cm) : "未判距"}${fn && !fn.sample && !full && !f.batches?.length ? " · 未收到波形" : ""}</div>`;
      }).join("") || `<p class="hint">还没有结算记录：需要同一帧收齐 6 段或收到结算包。</p>`;
    }
    if (plotEl) {
      const fnv = tunnel.state.frames.get(Number(picked));
      const local = fnv ? finalView(fnv) : null;
      const raw = fnv?.batches?.findLast((b) => b.points.some((p) => p.m <= MAX_M)) ?? fnv?.batches?.at(-1);
      const backup = raw && { ...raw, frameNo: fnv.frameNo, distCm: fnv.final?.distCm ?? raw.distCm,
        final: fnv.final, localOnly: true };
      const full = byFrame.get(picked);
      drawFigure(local?.points.some((p) => p.m <= MAX_M) ? local : full ?? backup ?? local ??
        (fnv?.final ? { final: fnv.final, points: [] } : null));
    }
    renderCmd();
  }

  let autoFollow = true;
  tableEl?.addEventListener?.("click", (e) => {
    const row = e.target.closest?.(".tunRow");
    if (!row) return;
    autoFollow = false;
    picked = row.dataset.key || "";
    seen.data = -1;
    render();
  });
  setInterval(render, 400);
  render();
  return { render, collectViews };
}
