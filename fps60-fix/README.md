# 60 FPS fix for v1.0.0-rc5 (runtime patch)

With **Frame rate: 60 FPS** turned on, rc5 runs menus at 60 but drops field gameplay to 30. The cause is
the Save Anywhere poll calling `VirtualQuery` about 68 times per frame through `guest_memory::readable()`,
at about 0.45 ms per call. See [REPORT.md](REPORT.md) for the measurements and suggested source fixes.

This folder fixes it without touching any game files. It attaches to the running game with
[Frida](https://frida.re) and answers repeat `VirtualQuery` calls from a cache.

## Requirements

- The official rc5 Windows x64 release (exe SHA-256 starting `ac81e651`).
- Python 3 with Frida (`pip install frida`), or the Python runtime that Kingdom Key Mod v14 installs, which
  the launcher uses automatically when it's present.

## Use

1. Put the `fps60-fix` folder inside the game folder, next to `InfiniteUndiscoveryRecomp.exe`.
2. Start the game with **`Play with 60 FPS fix.cmd`** and keep its window open while you play.
   If the game is already running, the launcher applies the fix to it instead of starting a second copy.
3. Make sure Frame rate is set to 60 FPS in the game's settings.

The watcher re-applies the fix if the game restarts itself (for example "Save settings and restart"),
writes `fps60_watch.log`, and exits 20 seconds after the game closes. Starting the game any other way
runs it without the fix.

## Notes

- The fix removes a CPU bottleneck. At high internal resolution (`resolution_scale = 3`) the GPU can become
  the limit instead. If you're still below 60 with the GPU at ~100%, lower the internal resolution.
- Files: `vq_fix.js` (the Frida patch, with comments on how the cache stays correct), `fps60_watch.py`
  (finds the game and loads the patch), `Play with 60 FPS fix.cmd` (launcher).
