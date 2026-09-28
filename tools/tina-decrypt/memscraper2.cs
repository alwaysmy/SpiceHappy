// scrape2: pattern + big context, dump raw region to file
using System;
using System.Text;
using System.Runtime.InteropServices;

public class MemScraper2 {
  [DllImport("kernel32.dll")] public static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll")] public static extern IntPtr VirtualQueryEx(IntPtr h, IntPtr addr, out MEMORY_BASIC_INFORMATION info, uint len);
  [DllImport("kernel32.dll")] public static extern bool ReadProcessMemory(IntPtr h, IntPtr baseAddr, byte[] buffer, IntPtr size, out IntPtr read);

  [StructLayout(LayoutKind.Sequential)]
  public struct MEMORY_BASIC_INFORMATION {
    public IntPtr BaseAddress;
    public IntPtr AllocationBase;
    public uint AllocationProtect;
    public IntPtr RegionSize;
    public uint State;
    public uint Protect;
    public uint Type;
  }

  public const uint PROCESS_VM_READ = 0x10;
  public const uint PROCESS_QUERY_INFORMATION = 0x400;
  public const uint MEM_COMMIT = 0x1000;

  // find ALL occurrences of pattern in committed memory; for each, dump the
  // entire enclosing region to onHit (region-wide, capped)
  public static int ScrapeRegions(uint pid, string pattern, int maxHits, Action<long, byte[]> onHit) {
    IntPtr h = OpenProcess(PROCESS_VM_READ | PROCESS_QUERY_INFORMATION, false, pid);
    if (h == IntPtr.Zero) return -1;
    try {
      long addr = 0x10000;
      int hits = 0;
      byte[] pat = Encoding.ASCII.GetBytes(pattern);
      while (addr < 0x7FFF0000 && hits < maxHits) {
        MEMORY_BASIC_INFORMATION mbi;
        IntPtr r = VirtualQueryEx(h, (IntPtr)addr, out mbi, (uint)Marshal.SizeOf(typeof(MEMORY_BASIC_INFORMATION)));
        if (r == IntPtr.Zero) break;
        long regionSize = mbi.RegionSize.ToInt64();
        if (mbi.State == MEM_COMMIT && regionSize > 0 && regionSize <= 0x4000000) {
          long baseA = mbi.BaseAddress.ToInt64();
          byte[] buffer = new byte[regionSize];
          IntPtr read;
          if (ReadProcessMemory(h, mbi.BaseAddress, buffer, (IntPtr)regionSize, out read) && read.ToInt64() > 0) {
            int n = (int)read.ToInt64();
            for (int i = 0; i <= n - pat.Length; i++) {
              if (buffer[i] == pat[0]) {
                bool ok = true;
                for (int j = 1; j < pat.Length; j++) { if (buffer[i+j] != pat[j]) { ok = false; break; } }
                if (ok) {
                  byte[] snap = new byte[n];
                  Array.Copy(buffer, snap, n);
                  onHit(baseA + i, snap);
                  hits++;
                  if (hits >= maxHits) break;
                }
              }
            }
          }
        }
        addr = mbi.BaseAddress.ToInt64() + regionSize;
        if (regionSize <= 0) addr += 0x1000;
      }
      return hits;
    } finally { CloseHandle(h); }
  }
}
