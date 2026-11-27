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
        plotEl.innerHTML = `<p class="hint">${last ? `第 ${last.frameNo} 发未提供可显示的直方图。` : ""}</p>`;
      } else {
        const points = (last.histKind === "ds" ? Array.from(h, (v, i) => ({from: i * 48, to: i * 48 + 47, peak: v})) : previewMaxBuckets(h));
        const w = 100 / points.length;
        const bars = points.map(({ from, to, peak: v }, i) => {
          const hh = Math.max(1, Math.round((v / 255) * 90));
          return `<rect x="${(i * w).toFixed(2)}%" y="${100 - hh}" width="${Math.max(w * 0.8, 0.3).toFixed(2)}%" height="${hh}" fill="#3b65c8"><title>${last.histKind === "ds" ? `bin ${from}–${to}` : `字节 ${from}–${to - 1}`}：${v}</title></rect>`;
        }).join("");
        plotEl.innerHTML = `<svg viewBox="0 0 100 100" preserveAspectRatio="none" style="width:100%;height:120px">${bars}</svg>`
          + `<p class="meta">第 ${last.frameNo} 发 · ${stageName(last.histStage ?? 0)} 第 ${last.histBatch ?? 0} 批 · ${last.histKind === "ds" ? `${points.length} 点抽点直方图（每点=48 bin 的峰值）` : `局部原始 ${last.histLen} B → ${points.length} 组取最大值`}</p>`;
      }
    }
  }

  setInterval(render, 400);
  render();
  return { render };
}
