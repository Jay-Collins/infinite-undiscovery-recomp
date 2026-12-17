"""Infinite Undiscovery Recomp rc5 - 60 FPS fix watcher.

Waits for the game process, attaches Frida and loads vq_fix.js, which replaces the game's
slow VirtualQuery import with a cached version (see vq_fix.js for the details). Works with
any launcher, and re-attaches when the game restarts itself (for example after
"Save settings and restart"). Nothing on disk is modified.

Usage:  python fps60_watch.py [--launch]
  --launch   also start the game (InfiniteUndiscoveryRecomp.exe in the parent folder).
The watcher exits on its own once the game has been closed for 20 seconds.
"""
import os
import subprocess
import sys
import threading
import time
from pathlib import Path

import frida

HERE = Path(__file__).resolve().parent
GAME_DIR = HERE.parent
GAME_NAMES = {"infiniteundiscoveryrecomp.exe", "infiniteundiscoveryrecomp.kingdom-key-original.exe"}
SCRIPT = (HERE / "vq_fix.js").read_text(encoding="utf-8")
LOG = HERE / "fps60_watch.log"
SETTLE_SECONDS = 4      # let a freshly started (possibly spawn-suspended) game get going first
IDLE_EXIT_SECONDS = 20
LAUNCHER_SIZE_LIMIT = 1_000_000   # skip small launcher stubs that reuse the game's file name


def log(msg):
    line = time.strftime("%H:%M:%S ") + msg
    print(line, flush=True)
    with LOG.open("a", encoding="utf-8") as f:
        f.write(line + "\n")


def is_game(proc):
    if proc.name.lower() not in GAME_NAMES:
        return False
    try:
        path = proc.parameters.get("path")
        if path and os.path.getsize(path) < LAUNCHER_SIZE_LIMIT:
            return False
    except (OSError, AttributeError, TypeError):
        pass
    return True


def main():
    LOG.write_text("", encoding="utf-8")
    device = frida.get_local_device()
    if "--launch" in sys.argv:
        running = [p for p in device.enumerate_processes(scope="full") if is_game(p)]
        if running:
            log("Game already running; applying the fix to it instead of starting another copy.")
        else:
            exe = GAME_DIR / "InfiniteUndiscoveryRecomp.exe"
            log(f"Starting {exe.name}")
            subprocess.Popen([str(exe)], cwd=str(GAME_DIR))

    first_seen = {}
    sessions = {}
    lock = threading.Lock()
    last_game = time.time()

    def on_message(pid):
        def handler(msg, _):
            if msg["type"] == "send":
                p = msg["payload"]
                if isinstance(p, dict) and p.get("event") == "installed":
                    log(f"pid {pid}: 60 FPS fix installed ({p.get('slots')} import slot)")
                else:
                    log(f"pid {pid}: {p}")
            else:
                log(f"pid {pid}: script error: {msg.get('description') or msg}")
        return handler

    def on_detached(pid):
        def handler(reason, *_):
            with lock:
                sessions.pop(pid, None)
            log(f"pid {pid}: detached ({reason})")
        return handler

    log("Waiting for the game...")
    while True:
        try:
            procs = [p for p in device.enumerate_processes(scope="full") if is_game(p)]
        except frida.TransportError:
            procs = []
        now = time.time()
        if procs:
            last_game = now
        alive = {p.pid for p in procs}
        for pid in list(first_seen):
            if pid not in alive:
                first_seen.pop(pid)
        for p in procs:
            first_seen.setdefault(p.pid, now)
            with lock:
                attached = p.pid in sessions
            if attached or now - first_seen[p.pid] < SETTLE_SECONDS:
                continue
            try:
                session = device.attach(p.pid)
                session.on("detached", on_detached(p.pid))
                script = session.create_script(SCRIPT)
                script.on("message", on_message(p.pid))
                script.load()
                with lock:
                    sessions[p.pid] = (session, script)
            except Exception as exc:  # noqa: BLE001 - keep watching, retry next loop
                log(f"pid {p.pid}: attach failed: {exc}")
                first_seen[p.pid] = now  # back off for SETTLE_SECONDS
        with lock:
            have_sessions = bool(sessions)
        if not procs and not have_sessions and now - last_game > IDLE_EXIT_SECONDS:
            log("Game closed; watcher exiting.")
            return
        time.sleep(1)


if __name__ == "__main__":
    main()
