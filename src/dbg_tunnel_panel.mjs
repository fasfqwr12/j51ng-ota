import { DBG_TUN_APP, openCommand, closeCommand, rawCommand, CAP_HIST, MF } from "./dbg_tunnel.mjs?v=20";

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

export function bindTunnelPanel(tunnel, sendFrame) {
  const box = document.getElementById("bdTunnel");
  if (!box) return;
  const $ = (id) => document.getElementById(id);
  const openBtn = $("bdTunOpen"), closeBtn = $("bdTunClose"), clearBtn = $("bdTunClear"), histBtn = $("bdTunHist");
  const status = $("bdTunStatus"), logEl = $("bdTunLog"), tableEl = $("bdTunTable"), plotEl = $("bdTunPlot");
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
    if (busy || deadline || !tunnel.state.active || tunnel.state.session !== session) return;
    const stopping = !!capture;
    const id = stopping ? capture.id : (requestId = (requestId % 0x7ffd) + 1);
    feedback = stopping ? "正在关闭抓图…" : "抓图请求发送中…"; render();
    try {
      await sendFrame(DBG_TUN_APP, rawCommand(session, id, stopping));
      if (stopping) { capture = null; feedback = "已关闭抓图（接单常驻已取消）"; }
      else { capture = { id, until: Date.now() + 8000, ack: false }; feedback = "请求已发，等待主控接单…"; }
    } catch (e) { feedback = `抓图命令发送失败：${e.message}`; }
    render();
  });

  /* 合并导出：一批一行，参数和图放同一行，Excel 里筛 frame 就能对上左栏 */
  const exportBtn = $("bdTunExport");
  exportBtn?.addEventListener("click", () => {
    const views = collectViews();
    if (!views.length) { feedback = "还没有数据可导出"; render(); return; }
    const hex = (arr) => Array.from(arr, (v) => (v & 0xff).toString(16).padStart(2, "0")).join("");
    const rows = [[
      "frame", "batch", "phase", "resolution", "start_delay", "tdc_cm_per_code", "shots", "added_shots",
      "valid", "dist_m", "engy", "snr", "vld_mv", "sum", "peak_bin", "peak_val", "peak_m", "points", "hist_hex",
    ].join(",")];
    for (const v of views) {
      rows.push([
        v.frameNo, v.batch, v.phase, v.res, v.startDelay, v.tdcCm, v.shots, v.addedShots,
        v.valid, v.distCm ? (v.distCm / 100).toFixed(2) : "", v.engy, v.snr, v.vldMv,
        v.sum, v.peakBin, v.peakVal, v.peakM.toFixed(2), v.points.length, hex(v.raw || []),
      ].join(","));
    }
    const a2 = document.createElement("a");
    a2.href = URL.createObjectURL(new Blob([rows.join("\n")], { type: "text/csv" }));
    a2.download = `hist_batches_${views.length}.csv`;
    a2.click();
    feedback = `已导出 ${views.length} 批（含每批 161 B 原图）`;
    render();
  });

  clearBtn?.addEventListener("click", () => {
    tunnel.log.length = 0;
    tunnel.frames.clear();
    tunnel.updates.status++; tunnel.updates.log++; tunnel.updates.data++;
    render();
  });

  const stageName = (s) => (s === 0 ? "S0" : s === 1 ? "S1" : "S2");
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
  const keyOf = (v) => `${v.frameNo}:${v.batch}`;

  /* 左栏一行 = 一个批次的整图；旧版 161 B 单图也兼容成一条 */
  function collectViews() {
    const out = [];
    for (const f of tunnel.state.frames.values()) {
      if (f.histSegs && f.histSegs.length) {
        /* 逐格原图：0~32 m，每格 4.16 cm（RES0），128 格一帧拼起来 */
        const res = f.histRes || 0, tdc = f.histTdc || 0.0416378, sd = f.histSd || 0;
        const points = [];
        for (let s = 0; s < f.histSegs.length; s++) {
          const seg = f.histSegs[s];
          if (!seg) continue;
          for (let i = 0; i < seg.length; i++) {
            const bin = s * 128 + i;
            /* 固件做过开方压缩（×1.583），这里平方还原成计数 */
            const val = Math.round(Math.pow(seg[i] * 0.6318, 2));
            points.push({ bin, val, m: ((bin * Math.pow(2, res)) + sd * 32) * tdc / 100 });
          }
        }
        const peak = points.reduce((a, b) => (b.val > a.val ? b : a), points[0]);
        out.push({ frameNo: f.frameNo, batch: 0, ds: true, phase: 0, res,
          startDelay: sd, tdcCm: tdc, shots: 0, addedShots: 0, valid: f.histDist ? 1 : 0,
          distCm: f.histDist || 0, engy: 0, snr: 0, vldMv: 0, raw: f.hist, points,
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
      if (f.batches && f.batches.length) {
        for (const b of f.batches) out.push({ frameNo: f.frameNo, ...b });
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
      const idx = Math.max(0, Math.min(d.pts.length - 1, Math.floor((x - d.pad.l) / d.bw)));
      drawFigure(d.view, idx);
      hoverBox.textContent = `${d.pts[idx].from.toFixed(2)} m · bin ${d.pts[idx].bin} · 计数 ${d.pts[idx].peak}`;
    });
    cv.addEventListener("mouseleave", () => { if (lastDraw) drawFigure(lastDraw.view, -1); });
    return true;
  }

  /* 同一发各批的趋势：横轴批号，红=峰值，蓝=总能量 */
  let accCv = null, accCtx = null;
  function drawTrend(view) {
    const series = [...(tunnel.state.frames.get(view.frameNo)?.batches || [])].sort((a, b) => a.batch - b.batch);
    if (!plotEl) return;
    if (!accCv) {
      accCv = document.createElement("canvas");
      accCv.style.cssText = "width:100%;height:150px;display:block;margin-bottom:8px;background:#fff;border:1px solid #e8eef5;border-radius:6px";
      if (typeof plotEl.insertBefore === "function") plotEl.insertBefore(accCv, plotEl.firstChild);
      else if (typeof plotEl.appendChild === "function") plotEl.appendChild(accCv);
      else return;
      accCtx = accCv.getContext && accCv.getContext("2d");
    }
    if (!accCtx) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const W = plotEl.clientWidth || 640, H = 150;
    if (accCv.width !== Math.round(W * dpr)) accCv.width = Math.round(W * dpr);
    if (accCv.height !== Math.round(H * dpr)) accCv.height = Math.round(H * dpr);
    accCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    accCtx.clearRect(0, 0, W, H);
    const pad = { l: 46, r: 10, t: 14, b: 20 };
    if (series.length < 2) {
      accCtx.fillStyle = "#8ea1b5"; accCtx.font = "12px sans-serif";
      accCtx.fillText(series.length ? "本帧只有 1 批" : "还没有批次数据：点「开始抓图」，再长按一次 SHOT", pad.l, H / 2);
      return;
    }
    const n = series.length, plotW = W - pad.l - pad.r, plotH = H - pad.t - pad.b;
    const mxP = Math.max(1, ...series.map((s) => s.peakVal));
    const mxE = Math.max(1, ...series.map((s) => s.engy));
    const X = (i) => pad.l + (i * plotW) / (n - 1);
    const line = (get, mx, color) => {
      accCtx.beginPath(); accCtx.strokeStyle = color; accCtx.lineWidth = 1.6;
      series.forEach((s, i) => { const y = pad.t + plotH - (get(s) / mx) * plotH; i ? accCtx.lineTo(X(i), y) : accCtx.moveTo(X(i), y); });
      accCtx.stroke();
      series.forEach((s, i) => { const y = pad.t + plotH - (get(s) / mx) * plotH; accCtx.fillStyle = color; accCtx.fillRect(X(i) - 1.5, y - 1.5, 3, 3); });
    };
    accCtx.strokeStyle = "#e8eef5";
    for (let g = 0; g <= 3; g++) { const y = pad.t + (plotH / 3) * g; accCtx.beginPath(); accCtx.moveTo(pad.l, y); accCtx.lineTo(W - pad.r, y); accCtx.stroke(); }
    line((s) => s.engy, mxE, "rgba(59,101,200,.85)");
    line((s) => s.peakVal, mxP, "rgba(217,83,79,.95)");
    accCtx.fillStyle = "#8ea1b5"; accCtx.font = "11px sans-serif";
    accCtx.fillText(`#${view.frameNo} · ${n} 批 · 峰(红)≤${mxP} · 能量(蓝)≤${mxE}`, pad.l, H - 6);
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
    const all = view?.points;
    const pts0 = all && all.length ? (all.filter((q) => q.m <= MAX_M).length ? all.filter((q) => q.m <= MAX_M) : all) : all;
    if (!pts0 || !pts0.length) {
      ctx.fillStyle = "#8ea1b5"; ctx.font = "13px sans-serif";
      ctx.fillText("没有已收齐的图：点「开始抓图」，再长按 SHOT", pad.l, H / 2);
      hoverBox.textContent = ""; lastDraw = null; return;
    }
    const pts = pts0.map((q) => ({ from: q.m, peak: q.val, bin: q.bin }));
    if (hoverIdx < 0) {
      const dist = view.distCm ? `${(view.distCm / 100).toFixed(2)} m` : "没解出";
      hoverBox.textContent = `帧 #${view.frameNo} · 第 ${view.batch} 批 · 阶段 ${view.phase} · RES${view.res}`
        + ` · 峰 bin${view.peakBin}(${view.peakM.toFixed(2)} m)=${view.peakVal} · 芯片判距 ${dist}`
        + (view.ds ? " · 全图抽点（无 engy/snr）" : ` · 发数 ${view.shots} · 能量 ${view.engy} · SNR ${view.snr}`)
        + ` · 只画 ≤${MAX_M} m`;
    }
    const top = Math.max(1, ...pts.map((p) => p.peak)) * 1.1;
    const plotW = W - pad.l - pad.r, plotH = H - pad.t - pad.b;
    const bw = plotW / pts.length;
    const X = (i) => pad.l + i * bw;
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
    pts.forEach((p, i) => {
      const y = Y(p.peak);
      ctx.fillStyle = i === hi ? "rgba(217,83,79,.9)" : grad;
      ctx.fillRect(X(i) + 0.5, y, Math.max(bw - 0.5, 0.5), H - pad.b - y);
    });
    ctx.strokeStyle = "#c9d6e3"; ctx.beginPath();
    ctx.moveTo(pad.l, H - pad.b); ctx.lineTo(W - pad.r, H - pad.b); ctx.stroke();
    ctx.fillStyle = "#8ea1b5";
    const ticks = 10;
    for (let g = 0; g <= ticks; g++) {
      const i = Math.round((pts.length - 1) * g / ticks);
      const x = X(i);
      ctx.beginPath(); ctx.moveTo(x, H - pad.b); ctx.lineTo(x, H - pad.b + 4); ctx.stroke();
      ctx.fillText(pts[i].from.toFixed(1), Math.min(x - 8, W - pad.r - 24), H - pad.b + 17);
    }
    const px = X(hi) + bw / 2;
    ctx.strokeStyle = "rgba(217,83,79,.55)"; ctx.setLineDash([4, 3]); ctx.beginPath();
    ctx.moveTo(px, pad.t); ctx.lineTo(px, H - pad.b); ctx.stroke(); ctx.setLineDash([]);
    ctx.fillStyle = "rgba(217,83,79,.92)";
    const dist = view.distCm ? `${(view.distCm / 100).toFixed(2)}m` : "-";
    ctx.fillText(`${pts[hi].from.toFixed(2)} m · 芯片 ${dist}`, Math.min(px + 4, W - pad.r - 110), pad.t + 10);
    if (hoverIdx >= 0 && hoverIdx < pts.length) {
      const hx = X(hoverIdx) + bw / 2;
      ctx.strokeStyle = "rgba(60,80,100,.45)"; ctx.beginPath();
      ctx.moveTo(hx, pad.t); ctx.lineTo(hx, H - pad.b); ctx.stroke();
    }
    /* 轴标题：横轴距离(m)，纵轴该距离格的计数 */
    ctx.fillStyle = "#6b7f94"; ctx.font = "11px sans-serif"; ctx.textAlign = "right";
    ctx.fillText("距离 (m)", W - 6, H - 3);
    ctx.textAlign = "left"; ctx.fillText("计数", 4, 11); ctx.textAlign = "left";
    lastDraw = { view, pts, bw, pad, width: W, hoverIdx };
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
      else if (c?.id === capture.id) {
        capture.ack = true;
        if (c.code === 3) { feedback = "抓图已停止"; capture = null; }
        else if (c.code === 2) feedback = `本帧 #${c.frame} ${c.batches} 批已传完`;
        else if (c.code === 1) feedback = "抓图中（常驻）：每批都会推整图，再点一次停止";
      } else if (!capture.ack && Date.now() >= capture.until) {
        feedback = "未收到主控接单，请确认 M 为逐批图版本";
        capture = null;
      }
    }
    updateButtons();
    const message = feedback || (st.active && st.session === session
      ? `调试中 · 会话 0x${st.session.toString(16)} · 收到 ${collectViews().length} 批 · 丢 ${st.drops} B${st.caps & CAP_HIST ? "" : " · 当前 M 不支持逐批图"}${st.badFrames ? ` · 坏帧 ${st.badFrames}` : ""}`
      : (st.ready && st.session === session ? "会话已结束" : "空闲（未进入调试）"));
    if (disableChanged || status.textContent !== message) status.textContent = message;

    if (logEl && changed("log")) {
      logEl.textContent = tunnel.log.slice(-200).join("\n");
      logEl.scrollTop = logEl.scrollHeight;
    }

    if (!changed("data")) return;
    const allViews = collectViews().reverse();
    /* 列表只保留「全图 0~32 m」一种行，其余（批次窗口/抽点图）只在导出里 */
    const views = allViews.filter((v) => v.ds);
    if (!picked && views.length) picked = keyOf(views[0]);
    if (tableEl) {
      const rows = [];
      for (const v of views.slice(0, 80)) {
        const ok = !!v.distCm;
        const dist = v.distCm ? `${(v.distCm / 100).toFixed(2)} m` : "—";
        rows.push(`<div class="tunRow${keyOf(v) === picked ? " sel" : ""}" data-key="${keyOf(v)}" style="cursor:pointer;padding:3px 6px;border-radius:4px;${keyOf(v) === picked ? "background:#eef3ff;font-weight:600" : ""}">`
          + `<b>#${v.frameNo}</b> B${v.batch} ${dist} <span style="color:${ok ? "#2e7d32" : "#999"}">${ok ? "有峰" : "无峰"}</span>`
          + ` <span style="color:#3b65c8">峰${v.peakVal}</span>`
          + ` <span style="color:#999">${v.shots}发</span>`
          + ` <span style="color:${v.sum >= 100 ? "#2e7d32" : "#c0392b"}">Σ${v.sum}</span>`
          + (v.ds ? "" : ` <span style="color:#8e6bbf">E${v.engy}</span> <span style="color:#c26a00">S${v.snr}</span>`)
          + ` <span style="color:#1565c0">全图 ${v.points.length} 点 · ${v.res === 0 ? "4.16 cm/格" : "?"}</span>` + `</div>`);
      }
      tableEl.innerHTML = rows.length ? rows.join("") : `<p class="hint">还没有批次记录：进入调试后按住 SHOT 扫一轮。</p>`;
    }

    let view = views.find((v) => keyOf(v) === picked);
    if (!view) view = views[0];
    if (!view) view = allViews[0];
    if (plotEl && view) { drawTrend(view); drawFigure(view); }
  }

  if (tableEl && typeof tableEl.addEventListener === "function") tableEl.addEventListener("click", (e) => {
    const row = e.target.closest?.(".tunRow");
    if (!row) return;
    picked = row.dataset.key || "";
    seen.data = -1;
    render();
  });
  /* 用户没手动选时，自动跟最新一批；手动选过就钉住不动 */
  let autoFollow = true;
  if (tableEl && typeof tableEl.addEventListener === "function") tableEl.addEventListener("click", () => { autoFollow = false; });
  setInterval(() => {
    if (!autoFollow) { render(); return; }
    const views = collectViews();
    if (views.length) {
      const k = keyOf(views[views.length - 1]);
      if (k !== picked) { picked = k; seen.data = -1; }
    }
    render();
  }, 400);
  render();
  return { render, collectViews };
}
