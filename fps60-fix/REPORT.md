# rc5: 60 FPS mode drops to 30 FPS in gameplay â€” `guest_memory::readable()` VirtualQuery cost in the Save Anywhere poll

**Build:** v1.0.0-rc5 Windows x64 release (`79cfb7c`, exe SHA-256 `ac81e651â€¦2945ce`), USA profile, `iu_frame_rate = "60"`, `vsync = true`.
**Machine:** Ryzen 7 9800X3D, RTX 5090, Windows 11.

## Symptom

With **Frame rate: 60 FPS (experimental)** saved and the game restarted, menus run at 60 but normal field gameplay is locked to 30. The performance overlay is accurate: the timing object behind `0x82A5840C` holds target 60, but every frame takes two vblank ticks (delta 0.0333).

## Cause

Measured with a sampling profiler and hooks on the live game, at 1Ã— internal resolution:

- The frame thread spends **~77% of its time in `NtQueryVirtualMemory`**, called from `iu::guest_memory::readable()`.
- The calls come from `menu_pause_hook.h`: the `sub_821B7948` wrapper calls `iu::save_anywhere::PollAndDispatch()` **twice per frame**. In normal gameplay, `Inspect()` walks player, party, handle table, brain and every member's stats, about **30 checked reads per poll**. That's roughly **68 `VirtualQuery` calls per frame** (about 2,050/s).
- Each call costs about **0.45 ms**. The guest views come back as about 48 MB committed regions, and Windows computes `RegionSize` by walking the page entries from the queried page to the end of the region.
- Frame work is about **23 ms** against the 16.7 ms budget, so each frame misses its 1-tick deadline and lands on 2 ticks (30 FPS).
- Menus, cutscenes and transitions are unaffected because `Inspect()` returns after a few reads. That's why only gameplay drops.

Also relevant: while gameplay runs, the runtime calls `NtProtectVirtualMemory` about 7,300 times a second in the guest window, always toggling between `PAGE_READONLY` and `PAGE_READWRITE`. That fragments regions, so the original `readable()` also rejects some reads that cross a RO/RW page boundary even though the memory is readable.

## Verification

I patched the exe's `VirtualQuery` import, in the running process, with a cache. It keeps a per-page "known committed and readable" map of the guest window, filled only from real `VirtualQuery` results, and clears pages on `NtFreeVirtualMemory`, `NtUnmapViewOfSection(Ex)`, and any `NtProtectVirtualMemory` to a non-readable protection. With it:

- `VirtualQuery` disappears from the frame-thread profile. Each lookup costs about 2.5 Âµs instead of about 450 Âµs, with a ~99.9% hit rate.
- Gameplay holds **60 FPS** at 1Ã— internal resolution: 1 tick per frame (delta 0.0167) at normal game speed.

## Suggested fix (source)

Any of these would remove the cost:

1. **Cheapest:** in `PollAndDispatch`/`Inspect`, check readability once per object (or once per poll for the fixed globals) instead of once per 4-byte read, and/or poll once per frame instead of twice.
2. **Robust:** make `guest_memory::readable()` avoid `VirtualQuery` on the hot path. For example, ask the runtime's guest heap/page table, or keep a small per-page readability cache that's invalidated by the runtime's decommit/release/protect paths. Guest heap pages only become unreadable through those paths.
3. Since all of this is guest-heap memory that the runtime owns, treating "inside a committed guest heap allocation" as readable (via the heap's own page entries) would also fix the RO/RW boundary false negatives described above.

The runtime patch is in this folder ([README.md](README.md)).
