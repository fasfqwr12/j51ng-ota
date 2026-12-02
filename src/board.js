import { ECHO_READ, ECHO_DATA, createEchoReader } from "./echo_replay.mjs?v=12";
import { bindEchoPanel } from "./echo_panel.mjs?v=12";
import { DBG_TUN_APP, createTunnel } from "./dbg_tunnel.mjs?v=26";
import { bindTunnelPanel } from "./dbg_tunnel_panel.mjs?v=46";

/* ============================================================
 * board.js —— 「测距板」tab：实时监控 + 下发
 *
 * 只依赖 app.js 暴露的 window.__J51NG：
 *   .send(cmd, bytes)   发一帧 53A2
 *   .onApp(cb)          订阅 54A1 帧
 *   .connected()        当前是否已连接
 *
 * 副板上报的 54A1 帧（code 见 docs/06-protocol-frames.md）：
 *   0x03 球速(8B)  0x06 电量(1B)  0x07 距离/两点距(2B)
 *   0x08 坡度(2B)  0x09 垂直高度(2B)  0x0a 推荐杆(2B)
 *   0x0b 雷达(1B)  0x0c 模式(1B, 0=flag 1=2pt)  0x13 版本(4B)
 *
 * 所有 2 字节数值都是**小端**（和 Ble_Data_Pcak 的 memcpy 一致）。
 * ============================================================ */
(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);

  /* 推荐杆映射：和副板 app_logic.c 的 case 0x09 一一对应。
   * value 就是下发给副板的杆号字节。 */
  const CLUBS = [
    [0x00, "W1"], [0x01, "W3"], [0x02, "W5"], [0x03, "W7"],
    [0x04, "H3"], [0x05, "H4"], [0x06, "H5"], [0x07, "H6"],
    [0x08, "I3"], [0x09, "I4"], [0x0a, "I5"], [0x0b, "I6"],
    [0x0c, "I7"], [0x0d, "I8"], [0x0e, "I9"],
    [0x0f, "PW"], [0x10, "AM GW"], [0x11, "SW"], [0x12, "LW"],
    [0x13, "AW"], [0x14, "Pt"],
    [0xef, "无推荐"],
  ];
  const CLUB_NAME = new Map(CLUBS);

  /* 最近一次收到的值，null = 还没收到 */
  const st = {
    mode: null,      /* 0=flag 1=2pt */
    dist: null,      /* dm */
    slope: null,     /* dm */
    vd: null,        /* dm */
    bat: null,
    lidar: null,
    speed: null,
    club: null,
    ver: null,
  };

  let logEl, logCount = 0;

  /* ---------- 工具 ---------- */
  const dm2m = (dm) => (dm / 10).toFixed(2) + " m";
  const hex = (u8) => [...u8].map((b) => b.toString(16).padStart(2, "0").toUpperCase()).join(" ");

  function setTail(txt) {
    const el = $("bdTail");
    if (el) el.textContent = txt;
  }

  /* ---------- 渲染 ---------- */
  function render() {
    /* 主显：距离 / 两点距 共用 0x07，标题由模式决定 */
    const modeEl = $("bdModeTag");
    const valEl = $("bdMainVal");
    const subEl = $("bdMainSub");

    if (modeEl) {
      if (st.mode === null) {
        modeEl.textContent = "模式 —";
        modeEl.className = "bdtag";
      } else if (st.mode === 1) {
        modeEl.textContent = "两点距";
        modeEl.className = "bdtag two";
      } else {
        modeEl.textContent = "距离";
        modeEl.className = "bdtag";
      }
    }

    if (valEl) valEl.textContent = st.dist === null ? "—" : (st.dist / 10).toFixed(2);

    if (subEl) {
      if (st.dist === null) {
        subEl.textContent = "还没收到测距数据";
      } else if (st.mode === 1) {
        subEl.textContent = "两点模式：这个数是从 A 点到 B 点的直线距离";
      } else {
        subEl.textContent = "单点模式：这一点的直线距离";
      }
    }

    const put = (id, v) => { const e = $(id); if (e) e.textContent = v; };
    put("bdSlope", st.slope === null ? "—" : dm2m(st.slope));
    put("bdVd", st.vd === null ? "—" : (st.vd === 0 ? "0 m（单点无高差）" : dm2m(st.vd)));
    put("bdBat", st.bat === null ? "—" : `${st.bat} / 4`);
    put("bdLidar", st.lidar === null ? "—" : (st.lidar ? "开" : "关"));
    put("bdSpeed", st.speed === null ? "—" : st.speed);
    put("bdClub", st.club === null ? "—" : (CLUB_NAME.get(st.club) || `未知(0x${st.club.toString(16)})`));
  }

  function addLog(cmd, payload, raw, bad) {
    if (!logEl) return;
    const t = new Date().toLocaleTimeString("zh-CN", { hour12: false });
    const div = document.createElement("div");
    div.className = "ln" + (bad ? " bad" : "");
    div.innerHTML =
      `<span class="t">${t}</span><span class="c">${cmd}</span> ${payload}`;
    logEl.appendChild(div);
    /* 只留最近 300 行，避免长时间跑爆内存 */
    if (++logCount > 300) { logEl.removeChild(logEl.firstChild); logCount--; }
    logEl.scrollTop = logEl.scrollHeight;
  }

  /* ---------- 收到一帧 54A1 ---------- */
  function onFrame(cmd, payload) {
    const u8 = payload instanceof Uint8Array ? payload : new Uint8Array(payload);
    if (cmd === ECHO_DATA) { echoReader.push(u8); return; }
    if (cmd === DBG_TUN_APP) { tunnel.push(u8); return; }
    const le16 = () => (u8.length >= 2 ? (u8[0] | (u8[1] << 8)) : null);

    switch (cmd) {
      case 0x03:
        /* 球速 8 字节：格式未确认，先原样显示 hex，确认后再解析 */
        st.speed = hex(u8);
        break;
      case 0x06: st.bat = u8[0] ?? null; break;
      case 0x07: st.dist = le16(); break;
      case 0x08: st.slope = le16(); break;
      case 0x09: st.vd = le16(); break;
      case 0x0a: st.club = le16(); break;
      case 0x0b: st.lidar = u8[0] ?? null; break;
      case 0x0c: st.mode = u8[0] ?? null; break;
      case 0x13: st.ver = hex(u8); break;
      default: break;
    }
    addLog("0x" + cmd.toString(16).padStart(2, "0").toUpperCase(), hex(u8), u8, false);
    setTail("收到 " + new Date().toLocaleTimeString("zh-CN", { hour12: false }));
    render();
  }

  /* ---------- 下发 ----------
   * 【2026-11-18 修正两处】
   * 1) 原来把 [cmd, ...data] 直接当特征值写出去，缺 53 A2 / len / sum 封装，
   *    副板只认 53 A2 开头，所以任何下发都被丢弃。现在统一走 buildFrame()。
   * 2) 本地 API 模式下 BLE 连接归后端所有，浏览器拿不到 notify，
   *    api.connected() 永远是 false。这种模式下改走后端 /api/raw + /api/rx。 */
  let API_MODE = ["127.0.0.1", "localhost", "[::1]", "::1"].includes(location.hostname);
  let apiRxSince = 0;
  /* 后端可达性探测（2026-11-21）：
   * Web Bluetooth 只在 https / localhost 这类安全上下文里存在，局域网 http 打开时
   * navigator.bluetooth 是 undefined —— 网页版"连不上"就是这个原因。
   * 但只要能打开这个页面，就能访问同一台机器上的 /api/*，蓝牙归后端所有即可，
   * 和 127.0.0.1 打开完全同一条路。探测到后端就把本地模式打开。 */
  if (!API_MODE) {
    fetch("/api/status", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => { if (j && j.ble) API_MODE = true; })
      .catch(() => {});
  }


  function buildFrame(cmd, data) {
    const pl = new Uint8Array(data || []);
    const api = window.__J51NG;
    if (api && typeof api.frame === "function") return api.frame(cmd, pl);
    const n = pl.length + 3;
    const f = new Uint8Array(4 + 1 + pl.length + 2);
    f[0] = 0x53; f[1] = 0xA2; f[2] = n & 0xFF; f[3] = (n >> 8) & 0xFF; f[4] = cmd;
    f.set(pl, 5);
    let sum = 0; for (let i = 0; i < 5 + pl.length; i++) sum += f[i];
    f[5 + pl.length] = sum & 0xFF; f[6 + pl.length] = (sum >> 8) & 0xFF;
    return f;
  }

  const cmdText = (cmd) => "0x" + cmd.toString(16).padStart(2, "0").toUpperCase();

  async function apiSend(frame, signal) {
    const r = await fetch("/api/raw", { method: "POST", body: frame, signal });
    if (!r.ok) throw new Error("HTTP " + r.status + " " + (await r.text()).slice(0, 100));
  }

  let pollPending = null, debugWrites = 0;
  async function pollApiRx() {
    if (!API_MODE || pollPending || debugWrites) return;
    let done;
    pollPending = new Promise(resolve => { done = resolve; });
    try {
      const r = await fetch("/api/rx?since=" + apiRxSince, { cache: "no-store", signal: AbortSignal.timeout(1000) });
      if (!r.ok) return;
      const j = await r.json();
      if (typeof j.next === "number") apiRxSince = j.next;
      for (const h of (j.frames || [])) {
        const bytes = Uint8Array.from(h.match(/../g).map((x) => parseInt(x, 16)));
        if (!bytes.length) continue;
        onFrame(bytes[0], bytes.slice(1));
      }
    } catch (_) { /* 后端忙或未启动：静默重试 */ }
    finally { pollPending = null; done(); }
  }

  function send(cmd, data) {
    const api = window.__J51NG;
    const frame = buildFrame(cmd, data);

    if (api && api.connected()) {
      api.send(cmd, frame)
        .then(() => setTail("已发送 " + cmdText(cmd)))
        .catch((e) => setTail("发送失败：" + e.message));
      return true;
    }
    if (API_MODE) {
      apiSend(frame)
        .then(() => setTail("已发送 " + cmdText(cmd) + "（本地 API）"))
        .catch((e) => setTail("发送失败：" + e.message));
      return true;
    }
    setTail("未连接设备");
    return false;
  }

  /* 调试直通：主控推上来的 AA554447 帧，只归并、不解释直方图布局 */
  const tunnel = createTunnel();
  /* 会话活动期间置位：让 OTA 的扫板卡循环让路（这条 BLE 通道只有一个） */
  setInterval(() => { window.__J51NG_TUNNEL = !!tunnel.state.active; }, 500);

  async function sendDebugFrame(cmd, payload) {
    const api = window.__J51NG, frame = buildFrame(cmd, payload);
    if (api?.connected()) return api.send(cmd, frame);
    if (!API_MODE) throw new Error("未连接设备，请先连接蓝牙。");
    debugWrites++;
    try { await pollPending; await apiSend(frame, AbortSignal.timeout(1700)); }
    finally { debugWrites--; }
  }
  const echoReader = createEchoReader(payload => sendDebugFrame(ECHO_READ, payload));

  /* ---------- 初始化 ---------- */
  function init() {
    logEl = $("bdLog");
    bindEchoPanel(echoReader);
    bindTunnelPanel(tunnel, sendDebugFrame);
    const diagBtn = $("bdTwoPtDiag"), diagOut = $("bdTwoPtResult");
    diagBtn?.addEventListener("click", async () => {
      diagBtn.disabled = true;
      diagOut.textContent = "正在读取两点距诊断…";
      const fmt = m => m === null ? "无效" : `${m.toFixed(2)} m`;
      const stk = n => n === null ? "不可用" : `${n} B`;
      try {
        const r = await echoReader.readTwoPt(true);
        const u = x => x.state === 3 ? fmt(x.value) : ["熄灭", "空白", "----"][x.state];
        const fields = ["两点距", "坡度", "高差"];
        diagOut.textContent = [
          !r.measSeq ? "尚无 B 定稿" : r.same ? `同一轮 #${r.measSeq}` :
            `不可直接比较：定稿 #${r.measSeq}，${r.uiSeen ? `UI #${r.uiSeq}` : "UI 尚未进入 DONE"}`,
          ...(r.legMismatch ? ["注意：解算阶段与定稿阶段不一致"] : []),
          ...fields.map((f, i) => `${f}：定稿 ${r.meas ? fmt(r.meas[i]) : "—"} ｜ UI ${r.ui ? u(r.ui[i]) : "—"}`),
          `任务历史最小余栈：测距 ${stk(r.stackBytes[0])} ｜ GUI ${stk(r.stackBytes[1])}`,
          ...(r.input ? [
            ...[r.input.a, r.input.b].map(([d,p,y],i) => `${i ? "B" : "A"} 原始输入：${fmt(d)}，俯仰 ${p ?? "无效"}°，偏航 ${y ?? "无效"}°`),
            `主控水平距开方前：${r.input.horizontalSq ?? "非有限"} m²${r.input.horizontalSq < 0 ? "（负数）" : ""}`,
            ...(r.input.recalc ? [`网页重算：两点距 ${fmt(r.input.recalc.distance)}，高差 ${fmt(r.input.recalc.h)}，连线仰角 ${r.input.recalc.angle.toFixed(2)}°`] : [])
          ] : r.inputWarning ? [`原始输入未读到：${r.inputWarning}`] : [])
        ].join("\n");
      } catch (e) {
        diagOut.textContent = `诊断读取失败（需要支持此页的主控及蓝牙 App）：${e.message}`;
      } finally { diagBtn.disabled = false; }
    });

    const flagBtn = $("bdFlagDiag");
    flagBtn?.addEventListener("click", async () => {
      flagBtn.disabled = true;
      diagOut.textContent = "正在读取旗杆诊断…";
      const fmt = m => m === null ? "无效" : `${m.toFixed(2)} m`;
      try {
        const r = await echoReader.readFlag();
        if (!r) { diagOut.textContent = "尚未记录旗杆结果"; return; }
        const u = x => x.state === 3 ? fmt(x.value) : ["熄灭", "空白", "----"][x.state];
        diagOut.textContent = [
          `旗杆最近已绘制帧 #${r.seq}：${r.ok ? "有效" : "失败"} ｜ ${r.locked ? "已锁定" : "未锁定"} ｜ DIP ${r.dip ? "开" : "关"}`,
          `本次按住期间 UI 收到的失败帧：${r.failures}`,
          `直线距离：测距 ${r.meas ? fmt(r.meas[0]) : "无回波结果"} ｜ UI ${u(r.ui[0])}`,
          `坡度距离：测距 ${r.meas ? fmt(r.meas[1]) : "无回波结果"} ｜ UI ${u(r.ui[1])}`
        ].join("\n");
      } catch (e) { diagOut.textContent = `旗杆诊断读取失败：${e.message}`; }
      finally { flagBtn.disabled = false; }
    });

    /* 推荐杆下拉 */
    const sel = $("bdClubSel");
    if (sel) {
      sel.innerHTML = CLUBS.map(([v, n]) =>
        `<option value="${v}">${n}${v === 0xef ? "" : `（0x${v.toString(16)}）`}</option>`).join("");
    }

    /* tab 切换 */
    const panes = { ota: $("pane-ota"), board: $("pane-board"), dbg: $("pane-dbg"), rod: $("pane-rod"), docs: $("pane-docs") };
    const dock = document.querySelector(".dock");   /* 底部升级操作栏只在「升级」页出现 */
    document.querySelectorAll(".tab").forEach((btn) => {
      btn.addEventListener("click", () => {
        const want = btn.dataset.tab;
        document.querySelectorAll(".tab").forEach((b) => b.classList.toggle("on", b === btn));
      window.scrollTo(0, 0);          /* 换页回到顶部，别停在上一页的滚动位置 */

    /* 资料页三份文档切换 */
    document.querySelectorAll(".dtab").forEach((b2) => {
      b2.addEventListener("click", () => {
        document.querySelectorAll(".dtab").forEach((x) => x.classList.toggle("on", x === b2));
        const f = $("docsFrame");
        if (f && b2.dataset.doc) f.src = b2.dataset.doc;
      });
    });
        Object.entries(panes).forEach(([k, el]) => { if (el) el.hidden = k !== want; });
        if (dock) dock.hidden = want !== "ota";
      });
    });

    /* 按钮绑定 */
    $("bdSendClub")?.addEventListener("click", () => {
      const v = parseInt($("bdClubSel").value, 10);
      send(0x09, [v]);
    });
    $("bdWake")?.addEventListener("click", () => send(0x03, [0x01]));
    $("bdSleep")?.addEventListener("click", () => send(0x03, [0x02]));
    $("bdLinkQ")?.addEventListener("click", () => send(0x05, [0x01]));
    $("bdVerQ")?.addEventListener("click", () => send(0x0a, []));

    $("bdRawSend")?.addEventListener("click", () => {
      const raw = ($("bdRaw").value || "").trim();
      if (!raw) { setTail("hex 为空"); return; }
      const bytes = raw.split(/[\s,]+/).filter(Boolean).map((h) => {
        const v = parseInt(h, 16);
        if (Number.isNaN(v) || v < 0 || v > 255) throw new Error("非法字节: " + h);
        return v;
      });
      if (!bytes.length) { setTail("hex 为空"); return; }
      try {
        send(bytes[0], bytes.slice(1));
      } catch (e) {
        setTail("hex 错误：" + e.message);
      }
    });

    $("bdClr")?.addEventListener("click", () => {
      if (logEl) logEl.innerHTML = "";
      logCount = 0;
    });

    /* 订阅 app.js 的帧流 */
    const api = window.__J51NG;
    if (api && typeof api.onApp === "function") {
      api.onApp(onFrame);
    } else {
      /* app.js 还没加载完：轮询等它挂上 */
      let tries = 0;
      const t = setInterval(() => {
        const a = window.__J51NG;
        if (a && typeof a.onApp === "function") { a.onApp(onFrame); clearInterval(t); }
        else if (++tries > 50) clearInterval(t);
      }, 100);
    }

    render();

    /* 本地 API 模式：轮询后端把 54A1 帧取回来。
     * 一律启动：API_MODE 可能由后端探测稍后才置位，pollApiRx 自己会判。 */
    pollApiRx();
    setInterval(pollApiRx, 150);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
