// Infinite Undiscovery Recomp rc5: fast path for the exe's VirtualQuery import.
//
// The recomp's guest_memory::readable() calls VirtualQuery before every guest read. Its per-frame
// save-anywhere check does ~70 such reads, and Windows takes ~0.45 ms per query on the ~48 MB
// committed guest views, so gameplay frames take ~23 ms and the 60 FPS mode drops to 30.
//
// This keeps a one-byte-per-page "known committed and readable" map of the guest window, filled
// only from real VirtualQuery results, and answers repeat queries from it. Pages are forgotten on
// any free, unmap, or protection change that is not plainly readable, so the map never claims a
// page is readable when it is not. Anything not known readable goes to the real VirtualQuery.
'use strict';

const WINDOW_LO = 0x100000000, WINDOW_HI = 0x400000000, PAGES = (WINDOW_HI - WINDOW_LO) / 4096;
const exe = Process.enumerateModules()[0];
const kb = Process.getModuleByName('KERNELBASE.dll');
const k32 = Process.getModuleByName('kernel32.dll');
const nt = Process.getModuleByName('ntdll.dll');
const realVQ = kb.getExportByName('VirtualQuery');

const map = Memory.alloc(PAGES);
const lock = Memory.alloc(Process.pointerSize);
const stats = Memory.alloc(8 * 4);
const epochMem = Memory.alloc(8);

const cm = new CModule(`
#include <gum/guminterceptor.h>

typedef unsigned long long u64;
typedef struct {
  void *BaseAddress; void *AllocationBase; unsigned int AllocationProtect; unsigned short PartitionId;
  u64 RegionSize; unsigned int State; unsigned int Protect; unsigned int Type;
} MBI;

extern unsigned char page_map[];
extern void *srw_lock;
extern volatile u64 iu_stat[4];            /* hits, misses, clears_range, clears_all */
extern u64 real_vq(const void *addr, MBI *mbi, u64 len);
extern void AcquireSRWLockExclusive(void *lock);
extern void ReleaseSRWLockExclusive(void *lock);

#define LO 0x100000000ULL
#define HI 0x400000000ULL
#define NPAGES ((HI - LO) >> 12)
#define SPAN 64                          /* pages a hit vouches for (256 KB) */

extern volatile u64 iu_epoch[1];   /* writable memory from JS: CModule statics are read-only */
#define epoch (iu_epoch[0])

static int readable_prot(unsigned int p) {
  if (p & 0x101) return 0;               /* PAGE_NOACCESS | PAGE_GUARD */
  p &= 0xff;
  return p == 0x02 || p == 0x04 || p == 0x08 || p == 0x20 || p == 0x40 || p == 0x80;
}

static void clear_range(u64 a, u64 b) {
  if (b <= LO || a >= HI) return;
  if (a < LO) a = LO;
  if (b > HI) b = HI;
  u64 i = (a - LO) >> 12, e = (b - LO + 4095) >> 12;
  AcquireSRWLockExclusive(&srw_lock);
  epoch++;
  for (; i < e; i++) page_map[i] = 0;
  ReleaseSRWLockExclusive(&srw_lock);
  iu_stat[2]++;
}

static void clear_all(void) {
  AcquireSRWLockExclusive(&srw_lock);
  epoch++;
  for (u64 i = 0; i < NPAGES; i++) page_map[i] = 0;
  ReleaseSRWLockExclusive(&srw_lock);
  iu_stat[3]++;
}

u64 fast_vq(const void *addr, MBI *mbi, u64 len) {
  u64 a = (u64)addr;
  if (a >= LO && a < HI - (SPAN << 12) && len >= sizeof(MBI)) {
    u64 i = (a - LO) >> 12, k = 0;
    while (k < SPAN && page_map[i + k]) k++;
    if (k == SPAN) {
      u64 page = a & ~4095ULL;
      mbi->BaseAddress = (void *)page; mbi->AllocationBase = (void *)page;
      mbi->AllocationProtect = 0x04; mbi->PartitionId = 0;
      mbi->RegionSize = SPAN << 12; mbi->State = 0x1000; mbi->Protect = 0x04; mbi->Type = 0x20000;
      iu_stat[0]++;
      return sizeof(MBI);
    }
  }
  u64 before = epoch;
  u64 r = real_vq(addr, mbi, len);
  iu_stat[1]++;
  if (r && mbi->State == 0x1000 && readable_prot(mbi->Protect)) {
    u64 b = (u64)mbi->BaseAddress, e = b + mbi->RegionSize;
    if (b < LO) b = LO;
    if (e > HI) e = HI;
    if (b < e) {
      AcquireSRWLockExclusive(&srw_lock);
      if (epoch == before)
        for (u64 j = (b - LO) >> 12, je = (e - LO) >> 12; j < je; j++) page_map[j] = 1;
      ReleaseSRWLockExclusive(&srw_lock);
    }
  }
  return r;
}

static int is_self(void *h) { return h == (void *)-1; }

/* NtProtectVirtualMemory(Process, PVOID *Base, PSIZE_T Size, ULONG NewProtect, PULONG Old) */
void on_protect(GumInvocationContext *ic) {
  void *h = gum_invocation_context_get_nth_argument(ic, 0);
  unsigned int np = (unsigned int)(u64)gum_invocation_context_get_nth_argument(ic, 3);
  if (readable_prot(np) && is_self(h)) return;
  u64 *pb = gum_invocation_context_get_nth_argument(ic, 1), *ps = gum_invocation_context_get_nth_argument(ic, 2);
  if (!pb || !ps) { clear_all(); return; }
  u64 b = *pb & ~4095ULL, e = *pb + *ps;
  if (*ps == 0) e = b + 4096;
  clear_range(b, e);
}

/* NtFreeVirtualMemory(Process, PVOID *Base, PSIZE_T Size, ULONG FreeType) */
void on_free(GumInvocationContext *ic) {
  u64 *pb = gum_invocation_context_get_nth_argument(ic, 1), *ps = gum_invocation_context_get_nth_argument(ic, 2);
  if (!pb) { clear_all(); return; }
  if (*pb >= HI) return;                 /* above the guest window */
  if (!ps || *ps == 0) {                 /* MEM_RELEASE of a whole allocation */
    if (*pb >= LO) clear_all();          /* allocations starting below LO cannot reach into the reserved guest arena */
    return;
  }
  clear_range(*pb & ~4095ULL, *pb + *ps);
}

void on_unmap(GumInvocationContext *ic) { clear_all(); }
`, {
  page_map: map, srw_lock: lock, iu_stat: stats, iu_epoch: epochMem, real_vq: realVQ,
  AcquireSRWLockExclusive: k32.getExportByName('AcquireSRWLockExclusive'),
  ReleaseSRWLockExclusive: k32.getExportByName('ReleaseSRWLockExclusive'),
});

// Invalidation first, so nothing slips between install steps.
Interceptor.attach(nt.getExportByName('NtProtectVirtualMemory'), { onEnter: cm.on_protect });
Interceptor.attach(nt.getExportByName('NtFreeVirtualMemory'), { onEnter: cm.on_free });
for (const n of ['NtUnmapViewOfSection', 'NtUnmapViewOfSectionEx']) {
  try { Interceptor.attach(nt.getExportByName(n), { onEnter: cm.on_unmap }); } catch (_) {}
}

// Point the exe's VirtualQuery import slot(s) at the fast path.
let patched = 0;
const restore = [];
const TEST = typeof IU_TEST !== 'undefined';
for (const imp of TEST ? [] : exe.enumerateImports()) {
  if (imp.name !== 'VirtualQuery' || !imp.slot) continue;
  Memory.protect(imp.slot, Process.pointerSize, 'rw-');
  restore.push([imp.slot, imp.slot.readPointer()]);
  imp.slot.writePointer(cm.fast_vq);
  patched++;
}
// Put the original import back before this script (and its compiled code) is unloaded.
function uninstall() { for (const [slot, orig] of restore) slot.writePointer(orig); restore.length = 0; }
if (!patched && !TEST) throw new Error('VirtualQuery import slot not found in ' + exe.name);
send({ event: 'installed', module: exe.name, slots: patched, test: TEST });
const fastVQ = new NativeFunction(cm.fast_vq, 'uint64', ['pointer', 'pointer', 'uint64']);

function readStats() { return { hits: stats.readU64().toNumber(), misses: stats.add(8).readU64().toNumber(),
  clears_range: stats.add(16).readU64().toNumber(), clears_all: stats.add(24).readU64().toNumber() }; }
// Frida calls dispose() when this script is unloaded (watcher closed, session detached):
// restore the import, then give any call already inside fast_vq time to return before the
// compiled code is freed.
rpc.exports = { stats: readStats, uninstall, dispose() { uninstall(); Thread.sleep(0.2); } };
recv('finish', () => { uninstall(); send({ event: 'stats', ...readStats() }); });


