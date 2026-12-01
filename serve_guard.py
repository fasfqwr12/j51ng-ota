"""Supervise serve.py: keep a log so a disappearing server leaves evidence.

Usage:  python serve_guard.py            # runs ../serve.py (port 8787)
        GUARD_CMD="python -c ..." python serve_guard.py   # self-test hook
Exit code and the tail of stderr are always printed and written to logs/.
"""
import os
import subprocess
import sys
import time
from datetime import datetime
from pathlib import Path

HERE = Path(__file__).resolve().parent
LOGDIR = HERE / "logs"
RETRIES = int(os.environ.get("GUARD_RETRIES", "3"))
DELAY = float(os.environ.get("GUARD_DELAY", "2"))


def tail(path, n=15):
    try:
        raw = path.read_bytes()
    except OSError:
        return []
    return raw.decode("gb18030", "replace").splitlines()[-n:]


def main() -> int:
    LOGDIR.mkdir(exist_ok=True)
    cmd = os.environ.get("GUARD_CMD") or f'"{sys.executable}" "{HERE / "serve.py"}"'
    for attempt in range(1, RETRIES + 1):
        stamp = datetime.now().strftime("%Y%m%d_%H%M%S")
        log = LOGDIR / f"serve_{stamp}_{attempt}.log"
        print(f"[guard] attempt {attempt}/{RETRIES} -> {cmd}", flush=True)
        print(f"[guard] log: {log}", flush=True)
        with log.open("wb") as fh:
            fh.write(f"# {datetime.now().isoformat()} cmd={cmd}\n".encode("utf8"))
            fh.flush()
            rc = subprocess.call(cmd, shell=True, stdout=fh, stderr=subprocess.STDOUT,
                                 cwd=str(HERE))
            fh.write(f"\n# exit={rc} at {datetime.now().isoformat()}\n".encode("utf8"))
        print(f"[guard] exited rc={rc}", flush=True)
        for line in tail(log):
            print("   | " + line, flush=True)
        if rc == 0:
            print("[guard] clean exit, not restarting.", flush=True)
            return 0
        if attempt < RETRIES:
            time.sleep(DELAY)
    print("[guard] gave up after retries; see logs/ above.", flush=True)
    return 1


if __name__ == "__main__":
    sys.exit(main())
