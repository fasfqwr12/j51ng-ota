# -*- coding: utf-8 -*-
"""
J51NG OTA 上位机 —— 带 API 的静态服务器（替换 python -m http.server 8787）

页面完全不变，额外提供：
  GET  /api/status            当前任务状态
  GET  /api/log?since=N       增量日志
  POST /api/ota?target=S&file=...   启动一轮完整闭环
  POST /api/connect|probe|disconnect  连接、只读查询、断开（不会发送升级握手）
  POST /api/abort?job_id=...    取消当前升级并释放连接
  POST /api/reset             清空日志

闭环流程（普通任务全程只走 BLE，不碰 SWD）：
  1. ota_ble_s.py 只用只读查询（0x0610）判断设备在 APP 还是 Boot
  2. 目标 S 且设备在 APP：一次握手交班 -> 等复位 -> 重连确认 Boot -> 参数/数据/校验/完成
  3. 目标 M/R：留在 S APP 透传，蓝牙板不复位
  4. 结果判定只认设备自己的应答：0x0502 成功仅表示已写入，复位运行状态由用户另行核对

调试用的 step_verify() 仍保留（pyocd 读 pc），但普通 /api/ota 不再调用它。
"""
import concurrent.futures
import json
import struct, os, queue, re, subprocess, sys, threading, time, traceback, uuid
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse, parse_qs

WEB   = Path(r"E:\tof\xuRxuG\04_host\ota_web")
ART   = Path(r"E:\tof\xuRxuG\04_host\ota_tool\artifacts")
TOOLS = Path(r"E:\tof\xuRxuG\03_firmware\m_app\tools")
PACK  = r"E:\tof\xuRxuG\05_scripts\tools\pyocd-packs\Nationstech.N32WB03x_DFP.1.0.0.pack"

sys.path.insert(0, str(TOOLS))
sys.path.insert(0, str(ART))
sys.path.insert(0, str(WEB))

# Windows 控制台默认 GBK，日志里的 ✅/⚠ 等字符会让 print 抛 UnicodeEncodeError，
# 进而把已经成功的任务判成"异常"。改成不可编码字符替换，日志永不打断流程。
for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(errors="replace")
    except Exception:
        pass

SVC = "00002760-08c2-11e1-9073-0e8ac72e1001"
WR  = "00002760-08c2-11e1-9073-0e8ac72e0001"
NF  = "00002760-08c2-11e1-9073-0e8ac72e0002"
ENTER = bytes([0x53, 0xA2, 0x04, 0x00, 0xFF, 0x01, 0xF9, 0x01])
ACK   = bytes([0x54, 0xA1, 0x04, 0x00, 0xFF, 0x00])

_lock  = threading.Lock()
_lines = []          # ["17:40:01  ...", ...]
_state = {"running": False, "stage": "-", "ok": None, "t0": None,
          "job_id": None, "progress": None}
_log_base = 0
_task = None
OTA_TIMEOUT_S = 300
UPLOAD_MAX = 0x40000
_native = None
_native_lock = threading.Lock()
_link_busy = False


def scan_firmware():
    """扫描 firmware/ 目录，读出每个 bin 的镜像头，给上位机当"在线库"。"""
    items = []
    d = WEB / "firmware"
    if not d.is_dir():
        return items
    for f in sorted(d.glob("*.bin")):
        try:
            b = f.read_bytes()[:52]
            magic, size, fmt = struct.unpack_from("<IHH", b, 0)
            if magic != 0x4154454D or size < 52:
                continue
            app_crc, code_size, load = struct.unpack_from("<III", b, 0x14)
            fwver, hwver, vt = struct.unpack_from("<HHH", b, 0x20)
            items.append({
                "file": f.name,
                "model": b[8:20].rstrip(b"\x00").decode("ascii", "ignore"),
                "board_id": b[0x27],          # META_TARGET: 1=S, 2=M
                "imgtype": b[0x26],           # 0=APP, 1=BOOT
                "fw_ver": "0x%04X" % fwver,
                "fw_major": fwver >> 8,
                "fw_minor": fwver & 0xFF,
                "hw_ver": "0x%04X" % hwver,
                "app_crc": "0x%08X" % app_crc,
                "app_crc_u32": app_crc,
                "size": code_size,
                "mtime": int(f.stat().st_mtime),
            })
        except Exception:
            continue
    return items

def native_session():
    global _native
    with _native_lock:
        if _native is None:
            from ble_session import NativeBleSession
            _native = NativeBleSession(native_log)
        return _native


def native_snapshot():
    return _native.snapshot() if _native is not None else {
        "connected": False, "name": "", "address": "", "status": None,
        "busy": False, "operation": None}


def native_log(line):
    log(line)
    m = re.search(r"(\d+)/(\d+)\s+(\d+) B\s+([\d.]+) s\s+([\d.]+) B/s.*?重传 (\d+)", line)
    if m:
        done, total, size, elapsed, speed, retry = m.groups()
        with _lock:
            _state["progress"] = dict(done=int(done), total=int(total), size=int(size),
                elapsed=float(elapsed), speed=float(speed), retry=int(retry))


def validate_image(target, raw):
    from image_meta import scan_bytes, crc32
    expected = {"M": ("N2SE_M", "GD32", 0x08002800),
                "S": ("N2SE_S", "N32", 0x01010000)}
    if target not in expected:
        raise ValueError("必须显式指定 M 或 S")
    m = scan_bytes(raw)
    if not m or m["offset"] != 0 or raw[4:6] != b"\x34\x00":
        raise ValueError("BIN 起始 META 格式或块 CRC 无效")
    model, chip, base = expected[target]
    if (raw[8:20] != model.encode().ljust(12, b"\0") or m["target"] != chip
            or m["image_type"] != "APP" or m["load_addr"] != base or m["vector_offset"] != 0x200):
        raise ValueError("META 型号/目标/APP/基址/向量偏移不匹配")
    if m["img_size"] < 8 or len(raw) != 0x200 + m["img_size"] or len(raw) > UPLOAD_MAX:
        raise ValueError("BIN 完整长度与 META 不匹配")
    if crc32(raw[0x200:]) != m["app_crc"]:
        raise ValueError("BIN payload CRC 不匹配")


def resolve_firmware(value):
    p = Path(value)
    if not p.is_absolute():
        p = WEB / p
    p = p.resolve()
    p.relative_to((WEB / "firmware").resolve())
    if not p.is_file() or p.suffix.lower() != ".bin":
        raise ValueError("固件不存在或格式不支持")
    return p


def request_abort(job_id=None):
    with _lock:
        task = _task
        if not _state["running"] or task is None:
            return False
        if job_id and job_id != task["id"]:
            raise ValueError("任务已切换，请刷新状态")
        task["cancel"].set()
        _state["stage"] = "正在中止"
        future = task.get("future")
    if future is not None:
        native_session().cancel(future)
    return True

def log(msg, tag=""):
    global _log_base
    ts = time.strftime("%H:%M:%S")
    line = f"{ts}  {msg}" + (f"  [{tag}]" if tag else "")
    with _lock:
        _lines.append(line)
        if len(_lines) > 4000:
            del _lines[:1000]
            _log_base += 1000
    print(line, flush=True)

def set_stage(s, ok=None):
    _state["stage"] = s
    if ok is not None:
        _state["ok"] = ok

# ---------------- 闭环步骤 ----------------

def wait_advertising(max_s=25):
    """每秒扫 1 s，直到看到 N2SE-1000J 广播（旧名 AIMTECH / J51NG 兼容）或超时。"""
    import asyncio
    from bleak import BleakScanner

    async def go():
        for i in range(1, max_s + 1):
            await asyncio.sleep(1.0)
            try:
                devs = await BleakScanner.discover(timeout=1.0, return_adv=True)
                hit = [a for a, (d, adv) in devs.items()
                       if any((d.name or adv.local_name or "").upper().startswith(p)
                            for p in ("N2SE-1000J", "AIMTECH", "J51NG"))]
                if hit:
                    log(f"[1/4] 第 {i} s 看到广播（{hit[0]}）")
                    return True
                if i % 5 == 0:
                    log(f"[1/4] 第 {i} s 未见广播，继续等…")
            except Exception:
                pass
        log("[1/4] 25 s 内没等到广播，仍尝试继续", "err")
        return False
    return asyncio.run(go())

def step_enter_boot(target="S"):
    """新版固件没有 53 A2 进 Boot 约定：旧协议帧只回成功、不动作。

    而且对目标 S，APP 收到 0x0101 握手本身就会交班复位，
    **任何"先探一下模式"的握手都是破坏性的**，所以这里什么都不做：
    设备在 APP → ota_ble_s.py 握手后自动交班（等断链 → 重连 → 确认
    ff.ff.ff.ff → 从 0x0201 继续）；设备在 Boot → 直接进参数阶段。
    """
    log("[1/4] 直连升级（交班/重连由 ota_ble_s.py 处理，不发 53 A2、不预探测）")
    return True

def step_ota(target, fw, task):
    session = native_session()
    future = session.start("ota", target=target, firmware=fw)
    with _lock:
        task["future"] = future
    deadline = time.monotonic() + OTA_TIMEOUT_S
    try:
        while True:
            if task["cancel"].is_set():
                session.cancel(future)
                return False
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                session.cancel(future)
                log(f"OTA 超时 {OTA_TIMEOUT_S} s，正在释放连接", "err")
                return False
            try:
                return bool(future.result(timeout=min(0.2, remaining)))
            except concurrent.futures.TimeoutError:
                if future.done():
                    raise  # The operation itself timed out, rather than this wait.
            except concurrent.futures.CancelledError:
                return False
    finally:
        session.wait_idle(timeout=12)
        with _lock:
            task["future"] = None

def step_verify(max_s=120):
    """【手动调试用，普通 /api/ota 不再调用】复位后轮询 SWD 看 pc 落点。"""
    def pycmd(*args):
        r = subprocess.run([sys.executable, "-m", "pyocd", "commander",
                            "-t", "n32wb031", "--pack", PACK, "-O", "connect_mode=attach",
                            *args, "-c", "go", "-c", "exit"],
                           capture_output=True)
        return (r.stdout + r.stderr).decode("utf-8", errors="replace")

    t0 = time.time()
    last = None
    while time.time() - t0 < max_s:
        out = pycmd("-c", "halt", "-c", "reg pc",
                    "-c", "read32 0x2000BD04", "-c", "read32 0x2000BD1C",
                    "-c", "read32 0x2000BD38", "-c", "read32 0x2000BD74", "-c", "read32 0x2000BD78")
        pc = None
        for line in out.splitlines():
            if line.startswith("pc ="):
                pc = int(line.split("=")[1].strip(), 16)
            for key in ("2000bd04:", "2000bd1c:", "2000bd38:", "2000bd74:", "2000bd78:"):
                if line.startswith(key):
                    log(f"[3/4] t+{int(time.time()-t0):02d}s {key[:-1]} = {line.split(':')[1].strip()}")
        if pc is None:
            time.sleep(3); continue
        zone = "APP" if 0x01010000 <= pc < 0x01030000 else ("BOOT" if 0x01000000 <= pc < 0x01010000 else "其他")
        if zone != last:
            log(f"[3/4] t+{int(time.time()-t0):02d}s pc=0x{pc:08X} -> {zone}")
            last = zone
        if zone == "APP":
            return zone, pc, int(time.time() - t0)
        time.sleep(3)
    return last or "未知", None, int(time.time() - t0)

def job(target, fw, task):
    try:
        set_stage("OTA")
        log(f"任务 {task['id']} · 目标 {target} · pkt=128 / window=8 / gap=4 ms")
        ok = step_ota(target, fw, task)
        if task["cancel"].is_set():
            set_stage("已中止", False)
        elif ok:
            log("设备已确认写入；运行镜像待核对", "ok")
            set_stage("已写入，待核对", True)
        else:
            set_stage("失败:OTA", False)
    except Exception:
        if task["cancel"].is_set():
            set_stage("已中止", False)
        else:
            log("异常：\n" + traceback.format_exc(), "err")
            set_stage("异常", False)
    finally:
        with _lock:
            _state["finished"] = time.time()
            _state["running"] = False


# ---------------- HTTP ----------------

class Handler(SimpleHTTPRequestHandler):
    def end_headers(self):
        """静态文件也一律 no-store。
        原来只有 /api/* 带 no-store，HTML/JS 走 SimpleHTTPRequestHandler 默认头
        （只有 Last-Modified），浏览器启发式缓存会继续用旧文件 —— 改完页面看不到效果，
        只能靠手动改 ?v=N。这里统一加上，改完刷新即生效。"""
        if not any(b"Cache-Control" in h for h in getattr(self, "_headers_buffer", [])):
            self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def __init__(self, *a, **kw):
        super().__init__(*a, directory=str(WEB), **kw)

    def log_message(self, fmt, *args):
        pass

    def _json(self, obj, code=200):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        u = urlparse(self.path)
        if u.path == "/api/manifest":
            return self._json({"ok": True, "items": scan_firmware()})
        if u.path == "/api/status":
            ble = native_snapshot()
            with _lock:
                return self._json({**_state, "transport": "native-ble-v1", "ota_policy": 2, "ble": ble,
                                   "elapsed": round((_state.get("finished") or time.time()) - _state["t0"], 1) if _state["t0"] else 0,
                                   "lines": _log_base + len(_lines)})
        if u.path == "/api/rx":
            since = int(parse_qs(u.query).get("since", ["0"])[0])
            try:
                got = native_session().call("rx", timeout=10)
            except Exception as exc:
                return self._json({"ok": False, "err": str(exc), "frames": [], "next": since}, 200)
            # 帧带绝对序号：base 是会话里已被裁掉的老帧数量。
            # 老写法用 len(frames) 当序号，缓冲一截断序号就回退，
            # 客户端会重复读到旧帧（表现为板卡重复）或跳过新应答（表现为扫描无应答）。
            if isinstance(got, dict):
                base = int(got.get("base", 0))
                frames = list(got.get("frames", []))
            else:                                  # 老会话对象，保持兼容
                base, frames = 0, list(got)
            total = base + len(frames)
            if since < base:
                since = base                      # 落后太多：从最老的还在的开始，不重复不跳过
            if since > total:
                since = total
            return self._json({"ok": True, "frames": frames[since - base:], "next": total})
        if u.path == "/api/log":
            since = int(parse_qs(u.query).get("since", ["0"])[0])
            with _lock:
                return self._json({"total": _log_base + len(_lines), "lines": _lines[max(0, since - _log_base):]})
        return super().do_GET()

    def do_POST(self):
        global _task, _link_busy, _log_base
        u = urlparse(self.path)
        q = parse_qs(u.query, keep_blank_values=True)
        if u.path in ("/api/connect", "/api/disconnect", "/api/probe", "/api/fault"):
            with _lock:
                if _state["running"] or _link_busy:
                    return self._json({"ok": False, "err": "蓝牙正在处理其它操作"}, 409)
                _link_busy = True
            try:
                operation = u.path.rsplit("/", 1)[1]
                result = native_session().call(operation, timeout=40)
                if operation == "fault":
                    return self._json({"ok": True, "fault": result})
                return self._json({"ok": True, "ble": result})
            except Exception as exc:
                log(str(exc), "err")
                return self._json({"ok": False, "err": str(exc),
                                   "ble": native_snapshot()}, 503)
            finally:
                with _lock:
                    _link_busy = False
        if u.path == "/api/raw":
            try:
                length = int(self.headers.get("Content-Length", "0"))
                if length <= 0 or length > 512:
                    raise ValueError("帧长度不合法")
                raw = self.rfile.read(length)
                native_session().call("raw", timeout=10, payload=raw)
                return self._json({"ok": True, "sent": len(raw)})
            except Exception as exc:
                log("raw 下发失败: %s" % exc, "err")
                return self._json({"ok": False, "err": str(exc)}, 503)
        if u.path == "/api/manifest":
            return self._json({"ok": True, "items": scan_firmware()})
        if u.path == "/api/ota":
            try:
                if q.get("target") not in (["M"], ["S"]):
                    raise ValueError("必须显式指定唯一 M 或 S 目标")
                target = q["target"][0]
                length = int(self.headers.get("Content-Length", "0"))
                if length < 0 or length > UPLOAD_MAX:
                    raise ValueError("固件大小超限")
                if length and "file" not in q:
                    raw = self.rfile.read(length)
                    if len(raw) != length:
                        raise ValueError("固件上传不完整")
                elif not length and len(q.get("file", [])) == 1:
                    with resolve_firmware(q["file"][0]).open("rb") as src:
                        raw = src.read(UPLOAD_MAX + 1)
                else:
                    raise ValueError("必须且只能提供一个 BIN 来源")
                validate_image(target, raw)
                with _lock:
                    if _state["running"] or _link_busy:
                        return self._json({"ok": False, "err": "已有任务在跑"}, 409)
                    task = {"id": uuid.uuid4().hex, "cancel": threading.Event(), "future": None}
                    _task = task
                    log_start = _log_base + len(_lines)
                    _state.update(running=True, stage="启动", ok=None, t0=time.time(),
                                  finished=None, job_id=task["id"], target=target, progress=None)
                threading.Thread(target=job, args=(target, raw, task), daemon=True).start()
                return self._json({"ok": True, "job_id": task["id"], "target": target, "log_start": log_start})
            except (ValueError, OSError) as exc:
                return self._json({"ok": False, "err": str(exc)}, 400)
        if u.path == "/api/abort":
            try:
                requested = request_abort(q.get("job_id", [None])[0])
                return self._json({"ok": True, "requested": requested})
            except ValueError as exc:
                return self._json({"ok": False, "err": str(exc)}, 409)
        if u.path == "/api/reset":
            with _lock:
                if _state["running"]:
                    return self._json({"ok": False, "err": "升级中不能清空任务日志"}, 409)
                _log_base += len(_lines)
                _lines.clear()
            return self._json({"ok": True})
        return self._json({"ok": False, "err": "unknown"}, 404)

def _lan_ips():
    """列出本机局域网 IPv4，用于提示手机访问地址。"""
    import socket
    ips = set()
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            ips.add(info[4][0])
    except OSError:
        pass
    try:
        probe = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        probe.connect(("8.8.8.8", 80))
        ips.add(probe.getsockname()[0])
        probe.close()
    except OSError:
        pass
    return sorted(ip for ip in ips if not ip.startswith("127."))


if __name__ == "__main__":
    # 默认绑 0.0.0.0：同一 Wi-Fi 下的手机可以直接打开；只在本机用可设 J51NG_OTA_HOST=127.0.0.1
    host = os.environ.get("J51NG_OTA_HOST", "0.0.0.0").strip() or "0.0.0.0"
    srv = ThreadingHTTPServer((host, 8787), Handler)
    print("serving", WEB, "on http://127.0.0.1:8787", flush=True)
    if host == "0.0.0.0":
        for ip in _lan_ips():
            print("  手机同一 Wi-Fi 打开: http://%s:8787" % ip, flush=True)
        print("  手机打不开：Windows 防火墙需放行 TCP 8787（专用网络）", flush=True)
    srv.serve_forever()
