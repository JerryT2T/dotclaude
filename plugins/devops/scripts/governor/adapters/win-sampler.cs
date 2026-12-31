// dotclaude governor - reads what the watcher needs from Windows, compiled into win-helper.ps1.
// No WMI: a WMI query runs in the shared service WmiPrvSE and cost about 1 % of the whole PC (2026-12-30).
//   Processes  one NtQuerySystemInformation call: CPU, memory and IO of every process, without a handle to any.
//   Counters   PDH (the same counters Task Manager and WMI show), one open query.
//   Path       asked by pid, without a handle. Command line: a query-only handle, once per process, and only for
//              shells, runtimes, build tools, browsers, Claude and what Claude started - never for a game.
// Everything that never changes in a process's life is sent once ("new"); a scan is numbers only.
using System;
using System.Collections.Generic;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;

public sealed class GovSampler {
  [DllImport("ntdll.dll")] static extern int NtQuerySystemInformation(int cls, IntPtr buf, int len, out int need);
  [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr h, int cls, IntPtr buf, int len, out int need);
  [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern int QueryDosDevice(string name, StringBuilder target, int max);
  [DllImport("kernel32.dll")] static extern bool GlobalMemoryStatusEx(ref MemStatus m);
  [DllImport("kernel32.dll")] static extern bool GetSystemTimes(out long idle, out long kernel, out long user);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out Rect r);
  [DllImport("user32.dll")] static extern IntPtr MonitorFromWindow(IntPtr h, uint flags);
  [DllImport("user32.dll")] static extern bool GetMonitorInfo(IntPtr mon, ref MonInfo mi);
  [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LastInput li);
  [DllImport("xinput1_4.dll")] static extern int XInputGetState(int slot, out Pad state);
  [DllImport("winmm.dll")] static extern int joyGetPosEx(int id, ref Stick state);
  [DllImport("iphlpapi.dll")] static extern int GetExtendedTcpTable(IntPtr buf, ref int size, bool order, int family, int cls, int reserved);
  [DllImport("pdh.dll", CharSet = CharSet.Unicode)] static extern int PdhOpenQuery(string src, IntPtr user, out IntPtr query);
  [DllImport("pdh.dll", CharSet = CharSet.Unicode)] static extern int PdhAddEnglishCounter(IntPtr query, string path, IntPtr user, out IntPtr counter);
  [DllImport("pdh.dll")] static extern int PdhCollectQueryData(IntPtr query);
  [DllImport("pdh.dll")] static extern int PdhGetFormattedCounterValue(IntPtr counter, uint fmt, IntPtr type, out PdhValue v);
  [DllImport("pdh.dll", CharSet = CharSet.Unicode)] static extern int PdhGetFormattedCounterArray(IntPtr counter, uint fmt, ref int size, out int count, IntPtr items);
  [DllImport("pdh.dll")] static extern int PdhGetRawCounterValue(IntPtr counter, IntPtr type, out PdhRaw v);

  [StructLayout(LayoutKind.Sequential)] struct MemStatus { public uint Length, Load; public ulong Total, Avail, TotalPage, AvailPage, TotalVirtual, AvailVirtual, AvailExt; }
  [StructLayout(LayoutKind.Sequential)] struct Rect { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential)] struct MonInfo { public int Size; public Rect Monitor, Work; public uint Flags; }
  [StructLayout(LayoutKind.Sequential)] struct LastInput { public uint Size, Time; }
  [StructLayout(LayoutKind.Sequential)] struct Pad { public uint Packet; public ushort Buttons; public byte LT, RT; public short LX, LY, RX, RY; }
  [StructLayout(LayoutKind.Sequential)] struct Stick { public uint Size, Flags, X, Y, Z, R, U, V, Buttons, Number, Pov, Spare1, Spare2; }
  [StructLayout(LayoutKind.Explicit, Size = 16)] struct PdhValue { [FieldOffset(0)] public uint Status; [FieldOffset(8)] public double Value; }
  [StructLayout(LayoutKind.Explicit, Size = 40)] struct PdhRaw { [FieldOffset(0)] public uint Status; [FieldOffset(16)] public long First; [FieldOffset(24)] public long Second; }

  const uint FMT = 0x200 | 0x8000; // double, not capped at 100
  static readonly long EPOCH = new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc).ToFileTimeUtc();
  static readonly CultureInfo INV = CultureInfo.InvariantCulture;
  // Whose command line the governor reads: lineage.js WORK, Claude, and browsers (headless or the user's window).
  static readonly Regex ASK = new Regex(@"^(claude|node|npm|npx|git|bash|sh|dash|cmd|pwsh|powershell|pythonw?[\d.]*|py|cargo|rustc|rustdoc|cargo-clippy|clippy-driver|link|cl|esbuild|tsc|javaw?|dotnet|msbuild|go|deno|bun|chrome-headless-shell|make|ninja|cmake|tail|head|grep|sleep|find|rg|chrome|chromium|msedge|firefox|brave|electron)(\.exe)?$", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

  readonly StringBuilder sb = new StringBuilder(1 << 16);
  readonly Dictionary<string, string> drives = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
  Dictionary<int, long> known = new Dictionary<int, long>();   // pid -> create time of what was sent
  HashSet<int> claude = new HashSet<int>();                    // Claude processes and what they started
  Dictionary<int, double> gpuByPid = new Dictionary<int, double>();
  double gpuSys;
  IntPtr buf = IntPtr.Zero; int bufLen;
  IntPtr query, cpu, idle, lat, queue, pages, gpuQuery, gpu;
  long lastIdle, lastBusy;

  public GovSampler() {
    if (IntPtr.Size != 8) throw new NotSupportedException("64-bit PowerShell needed");
    if (PdhOpenQuery(null, IntPtr.Zero, out query) == 0) {
      cpu = Add(query, @"\Processor Information(_Total)\% Processor Utility");
      idle = Add(query, @"\PhysicalDisk(*)\% Idle Time");
      lat = Add(query, @"\PhysicalDisk(_Total)\Avg. Disk sec/Transfer");
      queue = Add(query, @"\PhysicalDisk(_Total)\Current Disk Queue Length");
      pages = Add(query, @"\Memory\Pages Input/sec");
      PdhCollectQueryData(query);
    }
    if (PdhOpenQuery(null, IntPtr.Zero, out gpuQuery) == 0) gpu = Add(gpuQuery, @"\GPU Engine(*)\Utilization Percentage");
    CpuByTimes();
  }

  static IntPtr Add(IntPtr q, string path) { IntPtr c; return PdhAddEnglishCounter(q, path, IntPtr.Zero, out c) == 0 ? c : IntPtr.Zero; }
  static bool Ok(uint status) { return status == 0 || status == 1; }
  static double Value(IntPtr c) {
    PdhValue v;
    return c != IntPtr.Zero && PdhGetFormattedCounterValue(c, FMT, IntPtr.Zero, out v) == 0 && Ok(v.Status) ? v.Value : double.NaN;
  }
  static long NowMs() { return (DateTime.UtcNow.ToFileTimeUtc() - EPOCH) / 10000; }

  void Num(string name, double v, int digits) {
    if (double.IsNaN(v) || double.IsInfinity(v)) return;
    sb.Append(",\"").Append(name).Append("\":").Append(Math.Round(v, digits).ToString(INV));
  }

  static void Each(IntPtr counter, Action<string, double> f) {
    int size = 0, count;
    if (counter == IntPtr.Zero || PdhGetFormattedCounterArray(counter, FMT, ref size, out count, IntPtr.Zero) != unchecked((int)0x800007D2)) return;
    IntPtr b = Marshal.AllocHGlobal(size);
    try {
      if (PdhGetFormattedCounterArray(counter, FMT, ref size, out count, b) != 0) return;
      for (int i = 0; i < count; i++) {
        long at = b.ToInt64() + i * 24L;
        if (!Ok((uint)Marshal.ReadInt32(new IntPtr(at + 8)))) continue;
        f(Marshal.PtrToStringUni(Marshal.ReadIntPtr(new IntPtr(at))), BitConverter.Int64BitsToDouble(Marshal.ReadInt64(new IntPtr(at + 16))));
      }
    } finally { Marshal.FreeHGlobal(b); }
  }

  // CPU % since the last call from the plain system times, for a PC without the counter.
  double CpuByTimes() {
    long i, k, u;
    if (!GetSystemTimes(out i, out k, out u)) return double.NaN;
    long busy = k + u, di = i - lastIdle, db = busy - lastBusy;
    lastIdle = i; lastBusy = busy;
    return db > 0 ? 100.0 * (db - di) / db : double.NaN;
  }

  void ReadGpu() {
    if (gpu == IntPtr.Zero || PdhCollectQueryData(gpuQuery) != 0) return;
    var byPid = new Dictionary<int, double>();
    var byType = new Dictionary<string, double>();
    Each(gpu, delegate(string name, double v) {
      if (v <= 0 || !name.StartsWith("pid_", StringComparison.Ordinal)) return;
      int e = name.IndexOf('_', 4), t = name.LastIndexOf("_engtype_", StringComparison.Ordinal), pid;
      if (e < 0 || t < 0 || !int.TryParse(name.Substring(4, e - 4), out pid)) return;
      double had; string type = name.Substring(t + 9);
      if (!byPid.TryGetValue(pid, out had) || had < v) byPid[pid] = v;
      byType.TryGetValue(type, out had); byType[type] = had + v;
    });
    gpuByPid = byPid; gpuSys = 0;
    foreach (double v in byType.Values) if (v > gpuSys) gpuSys = v;
  }

  string DosPath(string nt) {
    if (nt.Length == 0 || nt[0] != '\\') return nt;
    for (int pass = 0; pass < 2; pass++) {
      foreach (var d in drives) if (nt.Length > d.Key.Length && nt[d.Key.Length] == '\\' && nt.StartsWith(d.Key, StringComparison.OrdinalIgnoreCase)) return d.Value + nt.Substring(d.Key.Length);
      if (pass > 0) break;
      var t = new StringBuilder(1024);
      drives.Clear(); // a drive added since
      for (char c = 'A'; c <= 'Z'; c++) if (QueryDosDevice(c + ":", t, t.Capacity) > 0 && !t.ToString().StartsWith(@"\??\")) drives[t.ToString()] = c + ":";
    }
    return nt;
  }

  string PathOf(int pid) {
    const int max = 2048;
    IntPtr b = Marshal.AllocHGlobal(24 + max);
    try {
      int need;
      Marshal.WriteInt64(b, 0, pid);
      Marshal.WriteInt64(b, 8, (long)max << 16); // Length 0, MaximumLength
      Marshal.WriteIntPtr(b, 16, new IntPtr(b.ToInt64() + 24));
      if (NtQuerySystemInformation(88, b, 24, out need) != 0) return null;
      int len = (ushort)Marshal.ReadInt16(b, 8);
      return len > 0 ? DosPath(Marshal.PtrToStringUni(new IntPtr(b.ToInt64() + 24), len / 2)) : null;
    } finally { Marshal.FreeHGlobal(b); }
  }

  static string CommandOf(int pid) {
    IntPtr h = OpenProcess(0x1000, false, pid); // PROCESS_QUERY_LIMITED_INFORMATION
    if (h == IntPtr.Zero) return null;
    try {
      int need;
      NtQueryInformationProcess(h, 60, IntPtr.Zero, 0, out need);
      if (need <= 16 || need > 1 << 17) return null;
      IntPtr b = Marshal.AllocHGlobal(need);
      try {
        if (NtQueryInformationProcess(h, 60, b, need, out need) != 0) return null;
        int len = (ushort)Marshal.ReadInt16(b, 0) / 2;
        return len == 0 ? null : Marshal.PtrToStringUni(Marshal.ReadIntPtr(b, 8), Math.Min(400, len));
      } finally { Marshal.FreeHGlobal(b); }
    } finally { CloseHandle(h); }
  }

  void Json(string s) {
    if (s == null) { sb.Append("null"); return; }
    sb.Append('"');
    foreach (char c in s) {
      if (c == '"' || c == '\\') sb.Append('\\').Append(c);
      else if (c < 32 || (c >= 0xD800 && c < 0xE000)) sb.Append("\\u").Append(((int)c).ToString("x4"));
      else sb.Append(c);
    }
    sb.Append('"');
  }

  // "new": what a process keeps for life, once. "rows": pid, startMs, cpuMs, ioBytes, ioOps, memMB, gpuPct, privMB each.
  void Processes(bool all) {
    int need;
    for (int i = 0; ; i++) {
      if (bufLen > 0) {
        int st = NtQuerySystemInformation(5, buf, bufLen, out need);
        if (st == 0) break;
        if (st != unchecked((int)0xC0000004) || i > 6) throw new InvalidOperationException("process list 0x" + st.ToString("x8"));
        Marshal.FreeHGlobal(buf);
        bufLen = need;
      }
      bufLen = Math.Max(bufLen + (bufLen >> 2), 1 << 20);
      buf = Marshal.AllocHGlobal(bufLen);
    }
    sb.Append(",\"procsAt\":").Append(NowMs());
    if (all) known.Clear();
    var now = new Dictionary<int, long>(known.Count + 64);
    var kin = new HashSet<int>();
    var fresh = new List<IntPtr>();
    sb.Append(",\"rows\":[");
    bool first = true;
    for (IntPtr e = buf; ; ) {
      int pid = (int)Marshal.ReadInt64(e, 0x50);
      long start = Marshal.ReadInt64(e, 0x20), had;
      now[pid] = start;
      bool old = known.TryGetValue(pid, out had) && had == start;
      if (!old) fresh.Add(e); else if (claude.Contains(pid)) kin.Add(pid);
      double g; gpuByPid.TryGetValue(pid, out g);
      if (!first) sb.Append(',');
      first = false;
      sb.Append(pid).Append(',').Append(start > 0 ? (start - EPOCH) / 10000 : 0)
        .Append(',').Append((Marshal.ReadInt64(e, 0x28) + Marshal.ReadInt64(e, 0x30)) / 10000)
        .Append(',').Append(Marshal.ReadInt64(e, 0xE8) + Marshal.ReadInt64(e, 0xF0))
        .Append(',').Append(Marshal.ReadInt64(e, 0xD0) + Marshal.ReadInt64(e, 0xD8))
        .Append(',').Append((Marshal.ReadInt64(e, 0x90) + 524288) >> 20)
        .Append(',').Append(g == 0 ? "0" : Math.Round(g, 1).ToString(INV))
        .Append(',').Append((Marshal.ReadInt64(e, 8) / 1048576.0).ToString("0.#", INV));
      int next = Marshal.ReadInt32(e, 0);
      if (next == 0) break;
      e = new IntPtr(e.ToInt64() + next);
    }
    sb.Append("],\"new\":[");
    // Parents first: whether a process is Claude's hangs on its parent.
    fresh.Sort(delegate(IntPtr a, IntPtr b) { return Marshal.ReadInt64(a, 0x20).CompareTo(Marshal.ReadInt64(b, 0x20)); });
    first = true;
    foreach (IntPtr e in fresh) {
      int pid = (int)Marshal.ReadInt64(e, 0x50), ppid = (int)Marshal.ReadInt64(e, 0x58);
      int len = (ushort)Marshal.ReadInt16(e, 0x38);
      string name = pid == 0 ? "System Idle Process" : len > 0 ? Marshal.PtrToStringUni(Marshal.ReadIntPtr(e, 0x40), len / 2) : "";
      bool mine = name.Equals("claude.exe", StringComparison.OrdinalIgnoreCase) || (ppid != 0 && kin.Contains(ppid));
      if (mine) kin.Add(pid);
      if (!first) sb.Append(',');
      first = false;
      sb.Append("{\"pid\":").Append(pid).Append(",\"ppid\":").Append(ppid).Append(",\"name\":"); Json(name);
      sb.Append(",\"path\":"); Json(pid > 4 ? PathOf(pid) : null);
      sb.Append(",\"cmd\":"); Json(mine || ASK.IsMatch(name) ? CommandOf(pid) : null);
      sb.Append('}');
    }
    sb.Append(']');
    known = now; claude = kin;
  }

  void Listening() {
    var pids = new HashSet<int>();
    foreach (int family in new[] { 2, 23 }) {
      int size = 0, row = family == 2 ? 24 : 56, at = family == 2 ? 20 : 52;
      GetExtendedTcpTable(IntPtr.Zero, ref size, false, family, 3, 0); // TCP_TABLE_OWNER_PID_LISTENER
      if (size <= 0) continue;
      size += 4096;
      IntPtr b = Marshal.AllocHGlobal(size);
      try {
        if (GetExtendedTcpTable(b, ref size, false, family, 3, 0) != 0) continue;
        int n = Marshal.ReadInt32(b);
        for (int i = 0; i < n; i++) pids.Add(Marshal.ReadInt32(b, 4 + i * row + at));
      } finally { Marshal.FreeHGlobal(b); }
    }
    sb.Append(",\"listening\":[").Append(string.Join(",", pids)).Append(']');
  }

  // A game controller does not reset GetLastInputInfo (seen on an X-56 stick, 2026-12-31): somebody who plays
  // with one would count as away. Xbox pads
  // are read through XInput (in use = a button, a trigger or a stick beyond its dead zone right now), every other
  // stick, wheel or pad through winmm (in use = it moved or a button changed since the last look, so a switch that
  // stays on or a stick with drift is no player). An empty slot is asked every 30 s: that is the slow case.
  const int STICKS = 8, STICK_MOVE = 3277; // 5 % of an axis
  readonly int[] padRetry = new int[4], stickRetry = new int[STICKS];
  readonly bool[] padGone = new bool[4], stickGone = new bool[STICKS], stickKnown = new bool[STICKS];
  readonly Stick[] stickWas = new Stick[STICKS];
  bool padApi = true, stickApi = true, padSeen;
  int padAt;
  uint PadIdle() {
    int t = Environment.TickCount;
    for (int i = 0; padApi && i < 4; i++) {
      if (padGone[i] && unchecked(t - padRetry[i]) < 30000) continue;
      Pad s; int rc;
      try { rc = XInputGetState(i, out s); } catch (Exception) { padApi = false; break; }
      padGone[i] = rc != 0; padRetry[i] = t;
      if (rc == 0 && (s.Buttons != 0 || s.LT > 30 || s.RT > 30 || Pushed(s.LX) || Pushed(s.LY) || Pushed(s.RX) || Pushed(s.RY))) { padAt = t; padSeen = true; }
    }
    for (int i = 0; stickApi && i < STICKS; i++) {
      if (stickGone[i] && unchecked(t - stickRetry[i]) < 30000) continue;
      var s = new Stick(); s.Size = 52; s.Flags = 0xFF; // JOY_RETURNALL
      int rc;
      try { rc = joyGetPosEx(i, ref s); } catch (Exception) { stickApi = false; break; }
      stickGone[i] = rc != 0; stickRetry[i] = t;
      if (rc != 0) { stickKnown[i] = false; continue; }
      Stick w = stickWas[i];
      if (stickKnown[i] && (s.Buttons != w.Buttons || s.Pov != w.Pov || Moved(s.X, w.X) || Moved(s.Y, w.Y) || Moved(s.Z, w.Z) || Moved(s.R, w.R) || Moved(s.U, w.U) || Moved(s.V, w.V))) { padAt = t; padSeen = true; }
      else if (stickKnown[i]) continue; // small steps add up against the last real position
      stickWas[i] = s; stickKnown[i] = true;
    }
    return padSeen ? unchecked((uint)(t - padAt)) : uint.MaxValue;
  }
  static bool Moved(uint a, uint b) { return Math.Abs((long)a - b) > STICK_MOVE; }
  static bool Pushed(short v) { return v > 8689 || v < -8689; }

  void Foreground() {
    var li = new LastInput(); li.Size = 8;
    GetLastInputInfo(ref li);
    uint idle = Math.Min(PadIdle(), unchecked((uint)Environment.TickCount - li.Time));
    sb.Append(",\"idleMs\":").Append(idle);
    IntPtr h = GetForegroundWindow();
    if (h == IntPtr.Zero) { sb.Append(",\"fg\":null"); return; }
    uint pid; Rect r;
    GetWindowThreadProcessId(h, out pid);
    GetWindowRect(h, out r);
    var mi = new MonInfo(); mi.Size = 40;
    GetMonitorInfo(MonitorFromWindow(h, 2), ref mi);
    bool full = r.Left <= mi.Monitor.Left && r.Top <= mi.Monitor.Top && r.Right >= mi.Monitor.Right && r.Bottom >= mi.Monitor.Bottom;
    sb.Append(",\"fg\":{\"pid\":").Append(pid).Append(",\"fullscreen\":").Append(full ? "true" : "false")
      .Append(",\"idleMs\":").Append(idle).Append('}');
  }

  public string Sample(bool procs, bool wantGpu, bool all) {
    sb.Length = 0;
    sb.Append("{\"ts\":").Append(NowMs()).Append(",\"cores\":").Append(Environment.ProcessorCount);
    if (wantGpu) ReadGpu();
    if (procs) { Processes(all); Listening(); }
    bool ok = query != IntPtr.Zero && PdhCollectQueryData(query) == 0;
    double c = ok ? Value(cpu) : double.NaN, byTimes = CpuByTimes();
    if (double.IsNaN(c)) c = byTimes;
    sb.Append(",\"sys\":{\"gpuPct\":").Append(Math.Min(100, Math.Round(gpuSys, 1)).ToString(INV));
    Num("cpuPct", Math.Min(100, c), 1);
    if (ok) {
      double busiest = double.NaN;
      Each(idle, delegate(string name, double pct) {
        if (name == "_Total") return;
        double b = Math.Min(100, Math.Max(0, 100 - pct));
        if (!(busiest >= b)) busiest = b;
      });
      Num("diskBusyPct", busiest, 1);
      double ms = Value(lat) * 1000;
      if (!double.IsNaN(ms)) sb.Append(",\"disk\":{\"ms\":").Append(Math.Round(ms, 3).ToString(INV)).Append('}');
      Num("diskQueue", Value(queue), 1);
      PdhRaw r;
      if (pages != IntPtr.Zero && PdhGetRawCounterValue(pages, IntPtr.Zero, out r) == 0) sb.Append(",\"pagesIn\":").Append(r.First);
    }
    var m = new MemStatus(); m.Length = 64;
    if (GlobalMemoryStatusEx(ref m)) sb.Append(",\"freeMB\":").Append(m.Avail >> 20).Append(",\"totalMB\":").Append(m.Total >> 20);
    sb.Append('}');
    Foreground();
    return sb.Append('}').ToString();
  }
}
