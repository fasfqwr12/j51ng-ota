import { DBG_TUN_APP, openCommand, closeCommand, histCommand, classify, MF } from "./dbg_tunnel.mjs";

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

  function updateButtons() {
    const active = tunnel.state.active && tunnel.state.session === session;
    if (openBtn) openBtn.disabled = busy || !!deadline || active;
    if (closeBtn) closeBtn.disabled = busy || !!deadline || !active;
  }

  async function command(open) {
    if (busy || deadline) return;
    if (open) {
      if (tunnel.state.active && tunnel.state.session === session) return;
      tunnel.reset();
      session = (Math.random() * 0xffff) | 1;
    } else if (!tunnel.state.active || tunnel.state.session !== session) return;
    busy = true;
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
  histBtn?.addEventListener("click", () => {
    if (!tunnel.state.active) { feedback = "先进入调试再抓直方图"; render(); return; }
    sendFrame(DBG_TUN_APP, histCommand(session, 0, 0, 0))
      .then(() => { feedback = "已请求直方图，等这一发收尾"; render(); })
      .catch((e) => { feedback = `抓图失败：${e.message}`; render(); });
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
      const x = (e.clientX - r.left) * (cv.width / r.width);
      const d = lastDraw;
      const idx = Math.max(0, Math.min(d.pts.length - 1, Math.floor((x - d.pad.l) / d.bw)));
      const pt = d.pts[idx];
      drawHist(lastDraw.frame, idx);
      hoverBox.textContent = `bin ${pt.from}–${pt.to} · ${pt.peak}`
        + (d.cmPerBin > 0 ? ` · ${((pt.from + pt.to) / 2 * d.cmPerBin / 100).toFixed(2)} m` : "");
    });
    cv.addEventListener("mouseleave", () => { if (lastDraw) drawHist(lastDraw.frame, -1); });
    return true;
  }

  function drawHist(frame, hoverIdx = -1) {
    if (!frame || !ensureCanvas() || !ctx) return;
    const h = frame.hist;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const W = plotEl.clientWidth || 640, H = 340;
    cv.width = W * dpr; cv.height = H * dpr;
    cv.style.width = W + "px"; cv.style.height = H + "px";
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    const pad = { l: 42, r: 10, t: 18, b: 28 };
    if (!h || !h.length) {
      ctx.fillStyle = "#8ea1b5"; ctx.font = "13px sans-serif";
      ctx.fillText("这一发没有直方图：点「抓一次直方图」，再按一次 SHOT", pad.l, H / 2);
      lastDraw = null; return;
    }
    const ds = frame.histKind === "ds";
    const pts = ds ? Array.from(h, (v, i) => ({ from: i * 12, to: i * 12 + 11, peak: v }))
                   : previewMaxBuckets(h);
    const bpcm = ds && frame.distCm > 0 && frame.peakBin > 0 ? frame.peakBin / frame.distCm : 0;
    const cmPerBin = bpcm;
    const winCm = bpcm > 0 ? (pts.length * 12) / bpcm : 0;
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
      ctx.fillRect(X(i) + 0.5, y, Math.max(bw - 1, 0.8), H - pad.b - y);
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
      const label = cmPerBin > 0 ? ((pts[i].from * cmPerBin) / 100).toFixed(1) + "m" : `#${pts[i].from}`;
      ctx.fillText(label, Math.min(x - 10, W - pad.r - 26), H - pad.b + 17);
    }
    /* 峰标线 */
    const px = X(hi) + bw / 2;
    ctx.strokeStyle = "rgba(217,83,79,.55)"; ctx.setLineDash([4, 3]); ctx.beginPath();
    ctx.moveTo(px, pad.t); ctx.lineTo(px, H - pad.b); ctx.stroke(); ctx.setLineDash([]);
    ctx.fillStyle = "rgba(217,83,79,.92)";
    const label = cmPerBin > 0 ? `${((pts[hi].from + pts[hi].to) / 2 * cmPerBin / 100).toFixed(2)} m` : `bin ${pts[hi].from}`;
    ctx.fillText(label, Math.min(px + 4, W - pad.r - 46), pad.t + 10);
    /* 悬停十字线 */
    if (hoverIdx >= 0 && hoverIdx < pts.length) {
      const hx = X(hoverIdx) + bw / 2;
      ctx.strokeStyle = "rgba(60,80,100,.45)"; ctx.beginPath();
      ctx.moveTo(hx, pad.t); ctx.lineTo(hx, H - pad.b); ctx.stroke();
    }
    lastDraw = { frame, pts, bw, pad, cmPerBin };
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
    updateButtons();
    const message = feedback || (st.active && st.session === session
      ? `调试中 · 会话 0x${st.session.toString(16)} · 最近 ${st.frames.size} 发 · 丢 ${st.drops} B · 待发 ${st.pending} B${st.badFrames ? ` · 坏帧 ${st.badFrames}` : ""}`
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
        const ok = !!(best || f.hist);
        rows.push(`<div class="tunRow${f.frameNo === picked ? " sel" : ""}" data-no="${f.frameNo}" style="cursor:pointer;padding:3px 6px;border-radius:4px;${f.frameNo === picked ? "background:#eef3ff;font-weight:600" : ""}">`
          + `<b>#${f.frameNo}</b> ${any ? cm(any.distCm) : "—"} <span style="color:${ok ? "#2e7d32" : "#999"}">${ok ? "有峰" : "无峰"}</span>`
          + `${f.hist ? ' <span style="color:#3b65c8">图</span>' : ""}</div>`);
      }
      tableEl.innerHTML = rows.length ? rows.join("") : `<p class="hint">还没有批次记录：进入调试后按住 SHOT 扫一轮。</p>`;
    }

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
