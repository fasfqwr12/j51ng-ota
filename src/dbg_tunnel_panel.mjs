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

    if (plotEl) {
      const hf = frames.find((f) => f.frameNo === picked) || frames.find((f) => f.hist && f.hist.length) || last;
      const h = hf?.hist;
      if (!h || !h.length) {
        plotEl.innerHTML = `<p class="hint">${frames.some((f) => f.hist && f.hist.length) ? `第 ${hf?.frameNo ?? "?"} 发没有直方图（这一发没抓到）。` : `还没收到过任何直方图：点「抓一次直方图」，再按一次 SHOT；日志里应出现 [HIST] req / [HIST] sent。`}</p>`;
      } else {
        const ds = hf.histKind === "ds";
        /* 用同批的 peakBin / distCm 反算 cm/bin，再把 30 m 标尺画出来 */
        const bpcm = ds && hf.distCm > 0 && hf.peakBin > 0 ? hf.peakBin / hf.distCm : 0;
        const winCm = bpcm > 0 ? Math.round((128 * 12) / bpcm) : 0;
        const m30 = bpcm > 0 ? (3000 * bpcm) / (128 * 12) * 100 : 0;
        const pts = ds ? Array.from(h, (v, i) => ({ from: i * 48, to: i * 48 + 47, peak: v }))
                       : previewMaxBuckets(h);
        const top = Math.max(1, ...pts.map((p) => p.peak));
        let hi = 0;
        pts.forEach((p, i) => { if (p.peak > pts[hi].peak) hi = i; });
        const bw = 100 / pts.length;
        const bars = pts.map((p, i) => {
          const hh = Math.max(1, (p.peak / top) * 88);
          return `<rect x="${(i * bw).toFixed(3)}%" y="${(96 - hh).toFixed(2)}%" width="${Math.max(bw * 0.86, 0.2).toFixed(3)}%" height="${hh.toFixed(2)}%"`
            + ` fill="${i === hi ? "#d9534f" : "#3b65c8"}"><title>${ds ? `bin ${p.from}–${p.to}` : `字节 ${p.from}–${p.to - 1}`}：${p.peak}</title></rect>`;
        }).join("");
        const grid = [0, 25, 50, 75, 100].map((v) =>
          `<line x1="0" y1="${96 - v * 0.88}%" x2="100%" y2="${96 - v * 0.88}%" stroke="#e6e6e6" stroke-width="0.4"/>`).join("");
        plotEl.innerHTML =
          `<div class="histHead"><b>第 ${hf.frameNo} 发</b> · ${stageName(hf.histStage ?? 0)} 第 ${hf.histBatch ?? 0} 批 · `
          + (ds ? `抽点直方图 ${pts.length} 点（每点=48 bin 峰值）` : `局部原始 ${hf.histLen} B`)
          + ` · 峰值 ${top}${ds ? ` @ bin ${pts[hi].from}–${pts[hi].to}` : ""}</div>`
          + `<svg viewBox="0 0 100 100" preserveAspectRatio="none" style="width:100%;height:320px;background:#fff">${grid}${bars}`
          + `<line x1="0" y1="96%" x2="100%" y2="96%" stroke="#999" stroke-width="0.5"/>`
          + (m30 > 0 && m30 < 100 ? `<line x1="${m30.toFixed(2)}%" y1="6%" x2="${m30.toFixed(2)}%" y2="96%" stroke="#e67e22" stroke-width="0.6" stroke-dasharray="2 2"/>` : "")
          + `</svg>`
          + `<div class="meta">峰 bin ${hf.peakBin ?? "—"} · 距离 ${cm(hf.distCm)} · 窗口 ${winCm > 0 ? (winCm / 100).toFixed(1) + " m" : "未标定"}</div>`
          + `<div class="histAxis"><span>0 m</span><span>${winCm > 0 ? `${(winCm / 100).toFixed(1)} m（窗口）` : "窗口右端"}</span></div>`
          + (m30 > 0 && m30 < 100 ? `<div class="hint">橙线 = 30 m</div>` : "");
      }
    }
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
