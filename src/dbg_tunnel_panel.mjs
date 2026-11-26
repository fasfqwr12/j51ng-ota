import { DBG_TUN_APP, createTunnel, openCommand, closeCommand, histCommand, classify, MF } from "./dbg_tunnel.mjs";

/* 调试直通面板：按钮 + 文本日志 + 逐批表格 + 直方图原始字节。
 * 布局跟随既有「测距板」tab，不新开页面。 */
export function bindTunnelPanel(tunnel, api) {
  const box = document.getElementById("bdTunnel");
  if (!box) return;
  const $ = (id) => document.getElementById(id);
  const openBtn = $("bdTunOpen"), closeBtn = $("bdTunClose"), clearBtn = $("bdTunClear"), histBtn = $("bdTunHist");
  const status = $("bdTunStatus"), logEl = $("bdTunLog"), tableEl = $("bdTunTable"), plotEl = $("bdTunPlot");
  let session = 0x1234;

  function send(frame) {
    if (!api?.connected()) { status.textContent = "未连接设备"; return; }
    api.send(DBG_TUN_APP, frame).catch((e) => { status.textContent = e.message; });
  }

  openBtn?.addEventListener("click", () => {
    tunnel.reset();
    session = (Math.random() * 0xffff) | 1;
    send(openCommand(session));
    status.textContent = "已发 OPEN，等主控 READY…";
  });
  closeBtn?.addEventListener("click", () => {
    send(closeCommand(session));
    status.textContent = "已发 CLOSE";
  });
  clearBtn?.addEventListener("click", () => { tunnel.reset(); render(); });
  histBtn?.addEventListener("click", () => {
    /* 全图 6.1 KB 只在帧尾发，且需要主控 CFG_STG_FULL_HIST_EN=1 */
    send(histCommand(session, 0, 0, 0));
    status.textContent = "已请求全图：等下一条测距帧收尾时发回";
  });

  const stageName = (s) => (s === 0 ? "S0" : s === 1 ? "S1" : "S2");
  const cm = (v) => (v ? (v / 100).toFixed(2) + " m" : "—");

  function render() {
    const st = tunnel.state;
    const frames = [...st.frames.values()].sort((a, b) => b.frameNo - a.frameNo);
    const last = frames[0];
    status.textContent = st.active
      ? `调试中 · 会话 0x${st.session.toString(16)} · 已收 ${frames.length} 发 · 丢 ${st.drops} B · 待发 ${st.pending} B${st.badFrames ? ` · 坏帧 ${st.badFrames}` : ""}`
      : (st.ready ? "会话已结束" : "空闲（未进入调试）");

    if (logEl) {
      logEl.textContent = tunnel.log.slice(-200).join("\n");
      logEl.scrollTop = logEl.scrollHeight;
    }

    if (tableEl) {
      const rows = [];
      for (const f of frames.slice(0, 12)) {
        for (const r of f.records) {
          const kind = classify(r);
          rows.push(`<tr class="${r.flags & MF.HIT ? "ok" : r.flags & MF.HAS_PEAK ? "warn" : "bad"}">`
            + `<td>${r.frameNo}</td><td>${stageName(r.stage)}</td><td>${r.batch}</td><td>${r.shots}</td>`
            + `<td>${cm(r.distCm)}</td><td>${r.engy}</td><td>${r.snr}</td><td>${kind}</td></tr>`);
        }
      }
      tableEl.innerHTML = rows.length
        ? `<table><thead><tr><th>发</th><th>段</th><th>批</th><th>发数</th><th>距离</th><th>能量</th><th>SNR</th><th>判定</th></tr></thead><tbody>${rows.join("")}</tbody></table>`
        : `<p class="hint">还没有批次记录：进入调试后按住 SHOT 扫一轮。</p>`;
    }

    if (plotEl) {
      const h = last?.hist;
      if (!h || !h.length) {
        plotEl.innerHTML = `<p class="hint">${last ? `第 ${last.frameNo} 发没有全图分片（默认只在请求后抓一次）。` : ""}</p>`;
      } else {
        const w = 100 / h.length;
        const bars = Array.from(h).map((v, i) => {
          const hh = Math.max(1, Math.round((v / 255) * 90));
          return `<rect x="${(i * w).toFixed(2)}%" y="${100 - hh}" width="${Math.max(w * 0.8, 0.3).toFixed(2)}%" height="${hh}" fill="#3b65c8"><title>${i}: ${v}</title></rect>`;
        }).join("");
        plotEl.innerHTML = `<svg viewBox="0 0 100 100" preserveAspectRatio="none" style="width:100%;height:120px">${bars}</svg>`
          + `<p class="meta">第 ${last.frameNo} 发 · ${stageName(last.histStage ?? 0)} 第 ${last.histBatch ?? 0} 批 · 原始 ${last.histLen} B（布局未定，按字节直显）</p>`;
      }
    }
  }

  setInterval(render, 400);
  render();
  return { render };
}
