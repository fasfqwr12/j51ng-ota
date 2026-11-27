import { DBG_TUN_APP, openCommand, closeCommand, rawCommand, RAW161_CAP, MF } from "./dbg_tunnel.mjs?v=4";

/* 调试直通面板：按钮 + 文本日志 + 逐批表格 + 直方图原始字节。
 * 布局跟随既有「测距板」tab，不新开页面。 */
// 只对已收到的数据做显示聚合，不能把原始字节当作已经解码的 bin。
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
  let requestId = 0, capture = null;

  function updateButtons() {
    const active = tunnel.state.active && tunnel.state.session === session;
    if (openBtn) openBtn.disabled = busy || !!deadline || active;
    if (closeBtn) closeBtn.disabled = busy || !!deadline || !active;
    if (histBtn) { histBtn.disabled = busy || !!deadline || !active || !(tunnel.state.caps & RAW161_CAP);
      histBtn.textContent = capture ? "停止抓图" : "开始抓图"; }
  }

  async function command(open) {
    if (busy || deadline) return;
    if (open) {
      if (tunnel.state.active && tunnel.state.session === session) return;
      tunnel.reset();
      session = (Math.random() * 0xffff) | 1;
    } else if (!tunnel.state.active || tunnel.state.session !== session) return;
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
        feedback = "CLOSE 已发送，等待回执…";
        deadline = Date.now() + 2500;
      }
    } catch (e) {
      feedback = `发送失败：${e.message}`;
    } finally {
      busy = false;
      render();
    }
  }

  openBtn?.addEventListener("click", () => command(true));
  closeBtn?.addEventListener("click", () => command(false));
  histBtn?.addEventListener("click", async () => {
    if (busy || deadline || !tunnel.state.active || tunnel.state.session !== session) return;
    const stopping = !!capture;
    const id = stopping ? capture.id : (requestId = requestId % 0xffff + 1);
    feedback = stopping ? "正在关闭抓图…" : "抓图请求发送中…"; render();
    try {
      await sendFrame(DBG_TUN_APP, rawCommand(session, id));
      if (stopping) { capture = null; feedback = "已关闭抓图（接单常驻已取消）"; }
      else { capture = { id, until: Date.now() + 8000, ack: false }; feedback = "请求已发，等待主控接单…"; }
    } catch (e) { feedback = `抓图命令发送失败：${e.message}`; }
    render();
  });

  /* 合并导出：一发一行 + 每批一行 + 整图一行，同一个 CSV 里带上全部信息 */
  const exportBtn = $("bdTunExport");
  exportBtn?.addEventListener("click", () => {
    const all = [...tunnel.state.frames.values()].sort((x, y) => x.frameNo - y.frameNo);
    if (!all.length) { feedback = "还没有数据可导出"; render(); return; }
    const hex = (arr) => Array.from(arr, (v) => (v & 0xff).toString(16).padStart(2, "0")).join("");
    const rows = [[
      "kind", "frame", "stage", "batch", "shots", "dist_m", "engy", "snr", "flags",
      "peak_bin", "peak_val", "res", "hist_len", "hist_hex", "acc32_hex",
    ].join(",")];
    for (const f of all) {
      const best = f.records.filter((r) => r.flags & MF.HAS_PEAK).pop() || f.records[0];
      rows.push([
        "frame", f.frameNo, f.histStage ?? "", "", best?.shots ?? "", best ? (best.distCm / 100).toFixed(2) : "",
        best?.engy ?? "", best?.snr ?? "", best?.flags ?? "", f.peakBin ?? "", "", f.histRes ?? "",
        f.hist?.length ?? "", f.hist ? hex(f.hist) : "", "",
      ].join(","));
      for (const s of (f.acc || [])) {
        rows.push([
          "acc", f.frameNo, f.histStage ?? "", s.batch, s.shots, "", s.engy, "", "",
          s.peakBin, s.peakVal, f.histRes ?? "", 32, "", hex(s.bins),
        ].join(","));
      }
    }
    const a2 = document.createElement("a");
    a2.href = URL.createObjectURL(new Blob([rows.join("\n")], { type: "text/csv" }));
    a2.download = `hist_all_${all.length}frames.csv`;
    a2.click();
    feedback = `已导出 ${all.length} 发（含每批记录）到下载目录`;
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
  let picked = 0;

  const seen = { status: -1, log: -1, data: -1 };
  const changed = (key) => {
    const now = tunnel.updates[key];
    if (seen[key] === now) return false;
    seen[key] = now;
    return true;
  };
  /* 直方图：照 tofscope 的画法——canvas、网格、峰值标线、悬停读数 */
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
      const pt = d.pts[idx];
      drawHist(lastDraw.frame, idx);
      hoverBox.textContent = `${d.axis} ${pt.from} · ${pt.peak}`;
    });
    cv.addEventListener("mouseleave", () => { if (lastDraw) drawHist(lastDraw.frame, -1); });
    return true;
  }

  /* 累加曲线：横轴=批号，红线=峰值，蓝线=每批总能量 */
  let accCv = null, accCtx = null;
  function drawAcc(frame) {
    const series = frame?.acc;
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
    const pad = { l: 42, r: 10, t: 14, b: 20 };
    if (!series || !series.length) {
      accCtx.fillStyle = "#8ea1b5"; accCtx.font = "12px sans-serif";
      accCtx.fillText("还没有累加批次数据：点「开始抓图」，再长按一次 SHOT", pad.l, H / 2);
      return;
    }
    const n = series.length, plotW = W - pad.l - pad.r, plotH = H - pad.t - pad.b;
    const mxP = Math.max(1, ...series.map((s) => s.peakVal));
    const mxE = Math.max(1, ...series.map((s) => s.engy));
    const X = (i) => pad.l + (n === 1 ? plotW / 2 : (i * plotW) / (n - 1));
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
    accCtx.fillText(`${n} 批 · 峰(红)≤${mxP} · 能量(蓝)≤${mxE}`, pad.l, H - 6);
    series.forEach((s, i) => { if (i % Math.ceil(n / 8) === 0) accCtx.fillText(`B${s.batch}`, X(i) - 6, H - 6 + 0); });
  }

  /* 没有 161 B 整图时，用该帧最强批的 32 点缩略顶上，保证每发都有图 */
  function bestAccBins(frame) {
    const acc = frame?.acc;
    if (!acc || !acc.length) return null;
    const best = acc.reduce((a, b) => (b.peakVal > a.peakVal ? b : a));
    const arr = Uint8Array.from(best.bins);
    arr.batch = best.batch;
    return arr;
  }

  function drawHist(frame, hoverIdx = -1) {
    if (!ensureCanvas() || !ctx) return;
    const h = frame?.hist || bestAccBins(frame);
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const W = plotEl.clientWidth || 640, H = 340;
    if (cv.width !== Math.round(W * dpr)) cv.width = Math.round(W * dpr);
    if (cv.height !== Math.round(H * dpr)) cv.height = Math.round(H * dpr);
    /* frame 可能是 undefined（还没收到任何一条），这里必须整体判空：
     * 否则 undefined === undefined 成立，接着读 lastDraw.width 就抛异常，
     * render() 被中断，界面就永远停在上一句"正在发送 OPEN…"。 */
    if (hoverIdx < 0 && lastDraw && frame && lastDraw.frame === frame &&
        lastDraw.width === W && lastDraw.hoverIdx < 0) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    const pad = { l: 42, r: 10, t: 18, b: 28 };
    if (!h || !h.length) {
      ctx.fillStyle = "#8ea1b5"; ctx.font = "13px sans-serif";
      ctx.fillText("没有已收齐的图：点「抓下一发」，接单后长按 SHOT", pad.l, H / 2);
      hoverBox.textContent = ""; lastDraw = null; return;
    }
    const raw = frame.histKind === "raw" || !frame.hist;
    if (!frame.hist && h.batch !== undefined) frame = { ...frame, histBatch: h.batch, histRes: frame.acc?.find((s) => s.batch === h.batch)?.res };
    const axis = raw ? "字节" : "分组";
    const pts = Array.from(h, (v, i) => ({ from: i, peak: v }));
    if (hoverIdx < 0) hoverBox.textContent = raw
      ? `帧 #${frame.frameNo} · S0 第 ${frame.histBatch} 批 · 档位 RES${frame.histRes ?? "?"} · ${frame.hist ? h.length + " B" : "32 点缩略"} · 横轴：` + (frame.hist ? "字节位置" : "缩略组")
      : "旧版抽点图 · 横轴：分组";
    const top = Math.max(1, ...pts.map((p) => p.peak)) * 1.1;
    const plotW = W - pad.l - pad.r, plotH = H - pad.t - pad.b;
    const bw = plotW / pts.length;
    const X = (i) => pad.l + i * bw;
    const Y = (v) => pad.t + plotH - (v / top) * plotH;
    /* 网格 + Y 轴刻度 */
    ctx.strokeStyle = "#e8eef5"; ctx.fillStyle = "#8ea1b5"; ctx.font = "11px sans-serif"; ctx.lineWidth = 1;
    for (let g = 0; g <= 4; g++) {
      const v = (top / 4) * g, y = Y(v);
      ctx.beginPath(); ctx.moveTo(pad.l, y); ctx.lineTo(W - pad.r, y); ctx.stroke();
      ctx.fillText(String(Math.round(v)), 6, y + 3);
    }
    /* 柱 */
    const grad = ctx.createLinearGradient(0, pad.t, 0, H - pad.b);
    grad.addColorStop(0, "rgba(59,101,200,.95)");
    grad.addColorStop(1, "rgba(59,101,200,.35)");
    let hi = 0; pts.forEach((p, i) => { if (p.peak > pts[hi].peak) hi = i; });
    pts.forEach((p, i) => {
      const y = Y(p.peak);
      ctx.fillStyle = i === hi ? "rgba(217,83,79,.9)" : grad;
      ctx.fillRect(X(i) + 0.5, y, Math.max(bw - 0.5, 0.5), H - pad.b - y);
    });
    /* X 轴：标米 */
    ctx.strokeStyle = "#c9d6e3"; ctx.beginPath();
    ctx.moveTo(pad.l, H - pad.b); ctx.lineTo(W - pad.r, H - pad.b); ctx.stroke();
    ctx.fillStyle = "#8ea1b5";
    const ticks = 6;
    for (let g = 0; g <= ticks; g++) {
      const i = Math.round((pts.length - 1) * g / ticks);
      const x = X(i);
      ctx.beginPath(); ctx.moveTo(x, H - pad.b); ctx.lineTo(x, H - pad.b + 4); ctx.stroke();
      const label = String(pts[i].from);
      ctx.fillText(label, Math.min(x - 10, W - pad.r - 26), H - pad.b + 17);
    }
    /* 峰标线 */
    const px = X(hi) + bw / 2;
    ctx.strokeStyle = "rgba(217,83,79,.55)"; ctx.setLineDash([4, 3]); ctx.beginPath();
    ctx.moveTo(px, pad.t); ctx.lineTo(px, H - pad.b); ctx.stroke(); ctx.setLineDash([]);
    ctx.fillStyle = "rgba(217,83,79,.92)";
    const label = `${axis} ${pts[hi].from}`;
    ctx.fillText(label, Math.min(px + 4, W - pad.r - 46), pad.t + 10);
    /* 悬停十字线 */
    if (hoverIdx >= 0 && hoverIdx < pts.length) {
      const hx = X(hoverIdx) + bw / 2;
      ctx.strokeStyle = "rgba(60,80,100,.45)"; ctx.beginPath();
      ctx.moveTo(hx, pad.t); ctx.lineTo(hx, H - pad.b); ctx.stroke();
    }
    lastDraw = { frame, pts, bw, pad, axis, width: W, hoverIdx };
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
        if (c.code === 2) feedback = `本帧 ${c.batches} 批已传${c.drops ? `（丢 ${c.drops}）` : ""} · 最强批 B${c.bestBatch}`;
        else if (c.code === 1) feedback = "抓图中（常驻）：每次长按都会逐批回传";
      } else if (!capture.ack && Date.now() >= capture.until) {
        feedback = "未收到主控接单，请确认 M/S 均为流式版";
        capture = null;
      }
    }
    updateButtons();
    const message = feedback || (st.active && st.session === session
      ? `调试中 · 会话 0x${st.session.toString(16)} · 最近 ${st.frames.size} 发 · 丢 ${st.drops} B · 待发 ${st.pending} B${st.caps & RAW161_CAP ? "" : " · 当前 M 不支持原样抓图"}${st.badFrames ? ` · 坏帧 ${st.badFrames}` : ""}`
      : (st.ready && st.session === session ? "会话已结束" : "空闲（未进入调试）"));
    if (disableChanged || status.textContent !== message) status.textContent = message;

    if (logEl && changed("log")) {
      logEl.textContent = tunnel.log.slice(-200).join("\n");
      logEl.scrollTop = logEl.scrollHeight;
    }

    if (!changed("data")) return;
    const frames = [...st.frames.values()].reverse();
    const last = frames[0];
    if (tableEl) {
      const rows = [];
      for (const f of frames.slice(0, 40)) {
        const best = f.records.filter((r) => r.flags & MF.HAS_PEAK).pop();
        const any = best || f.records[0];
        const ok = !!best;
        rows.push(`<div class="tunRow${f.frameNo === picked ? " sel" : ""}" data-no="${f.frameNo}" style="cursor:pointer;padding:3px 6px;border-radius:4px;${f.frameNo === picked ? "background:#eef3ff;font-weight:600" : ""}">`
          + `<b>#${f.frameNo}</b> ${any ? cm(any.distCm) : "—"} <span style="color:${ok ? "#2e7d32" : "#999"}">${ok ? "有峰" : "无峰"}</span>`
          + `${f.hist ? ' <span style="color:#3b65c8">图</span>' : (f.acc?.length ? ' <span style="color:#7a8ba0">缩</span>' : "")}`
          + `${f.acc?.length ? ` <span style="color:#999">${f.acc.length}批</span>` : ""}</div>`);
      }
      tableEl.innerHTML = rows.length ? rows.join("") : `<p class="hint">还没有批次记录：进入调试后按住 SHOT 扫一轮。</p>`;
    }

    if (plotEl) drawAcc(frames.find((f) => f.frameNo === picked) || frames.find((f) => f.acc?.length));
    if (plotEl) drawHist(frames.find((f) => f.frameNo === picked) || frames.find((f) => f.hist && f.hist.length) || last);
  }

  if (tableEl && typeof tableEl.addEventListener === "function") tableEl.addEventListener("click", (e) => {
    const row = e.target.closest?.(".tunRow");
    if (!row) return;
    picked = Number(row.dataset.no) || 0;
    seen.data = -1;
    render();
  });
  /* 抓到新图时自动选中那一发 */
  let lastHistNo = 0;
  setInterval(() => {
    const frames = [...tunnel.state.frames.values()];
    const f = frames.reverse().find((x) => x.hist && x.hist.length);
    if (f && f.frameNo !== lastHistNo) { lastHistNo = f.frameNo; picked = f.frameNo; seen.data = -1; }
    render();
  }, 400);
  render();
  return { render };
}
