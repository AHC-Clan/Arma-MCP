// sampleSource.ts: 컴퓨터 상태를 한 번 읽고 끝나는 C# 헬퍼의 소스.
//
// 시험 자리 관제(slots/)가 새 게임을 띄워도 되는지 정할 때 쓴다. 한 번에 읽는 것은 다음과 같다.
//   램과 커밋의 전체와 남은 양, CPU 사용률
//   그래픽카드마다 전용 메모리의 전체와 쓴 양
//   Arma 프로세스마다 pid, 시작 시각, 명령줄, 램, 그래픽 메모리, CPU 시간
//   앞 창의 pid 와 사람이 마지막으로 입력한 뒤 지난 시간
//   인자로 받은 pid(데몬들)의 시작 시각. 살아 있는지와 pid 재사용을 가린다
//
// 그래픽 메모리는 Windows 성능 카운터(GPU Process Memory, GPU Adapter Memory)로 읽어 제조사를 가리지 않는다.
// 카운터 이름은 영어 이름으로 여는 PdhAddEnglishCounterW 를 써서 Windows 언어와 상관없다.
// Total Committed 를 함께 읽는다. 뒤로 밀린 게임은 Dedicated Usage 가 줄어도 이 값은 그대로라 필요한 양에 가깝다.
//
// 프로세스는 WMI 대신 Win32 호출로 읽는다. 바쁜 PC 에서 WMI 는 이 조회에 2초 넘게 걸렸다.
//
// kill 을 첫 인자로 주면 읽는 대신, 시작 시각까지 같은 프로세스만 끝낸다.
// kill-idle 이면 끝내기 바로 전에 앞 창을 본다. 사람이 그 게임을 1분 안에 만졌으면 BUSY 를 적고 하나도 끝내지 않는다.
//
// 출력은 탭으로 나눈 줄이고 마지막 줄이 OK 다. OK 가 없으면 일부 결과도 쓰지 않는다.

export const SAMPLE_CS_SOURCE = String.raw`
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

static class ArmaSlotSample {
  [DllImport("pdh.dll", CharSet = CharSet.Unicode)]
  static extern uint PdhOpenQueryW(string source, IntPtr user, out IntPtr query);
  [DllImport("pdh.dll", CharSet = CharSet.Unicode)]
  static extern uint PdhAddEnglishCounterW(IntPtr query, string path, IntPtr user, out IntPtr counter);
  [DllImport("pdh.dll")]
  static extern uint PdhCollectQueryData(IntPtr query);
  [DllImport("pdh.dll", CharSet = CharSet.Unicode)]
  static extern uint PdhGetFormattedCounterArrayW(IntPtr counter, uint format, ref uint size, out uint count, IntPtr buffer);
  [DllImport("pdh.dll")]
  static extern uint PdhCloseQuery(IntPtr query);

  [DllImport("dxgi.dll")]
  static extern int CreateDXGIFactory1(ref Guid riid, out IntPtr factory);
  [UnmanagedFunctionPointer(CallingConvention.StdCall)]
  delegate int EnumAdapters1(IntPtr self, uint index, out IntPtr adapter);
  [UnmanagedFunctionPointer(CallingConvention.StdCall)]
  delegate int GetDesc1(IntPtr self, out AdapterDesc desc);
  [UnmanagedFunctionPointer(CallingConvention.StdCall)]
  delegate uint Release(IntPtr self);

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct AdapterDesc {
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string Name;
    public uint Vendor, Device, SubSys, Revision;
    public UIntPtr Dedicated, DedicatedSystem, Shared;
    public uint LuidLow; public int LuidHigh;
    public uint Flags;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct MemoryStatus {
    public uint Length, Load;
    public ulong TotalPhys, AvailPhys, TotalPage, AvailPage, TotalVirtual, AvailVirtual, AvailExtended;
  }
  [DllImport("kernel32.dll")] static extern bool GlobalMemoryStatusEx(ref MemoryStatus status);
  [DllImport("kernel32.dll")] static extern bool GetSystemTimes(out long idle, out long kernel, out long user);
  [StructLayout(LayoutKind.Sequential)] struct LastInput { public uint Size, Time; }
  [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LastInput info);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct ProcessEntry {
    public uint Size, Usage, Pid;
    public UIntPtr Heap;
    public uint Module, Threads, Parent;
    public int Priority;
    public uint Flags;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string Name;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct ProcessMemory {
    public uint Size, Faults;
    public UIntPtr PeakWorkingSet, WorkingSet, PeakPaged, Paged, PeakNonPaged, NonPaged, PageFile, PeakPageFile, Private;
  }
  [DllImport("kernel32.dll")] static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool Process32FirstW(IntPtr snapshot, ref ProcessEntry entry);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool Process32NextW(IntPtr snapshot, ref ProcessEntry entry);
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll")] static extern bool GetProcessTimes(IntPtr process, out long created, out long exited, out long kernel, out long user);
  [DllImport("psapi.dll")] static extern bool GetProcessMemoryInfo(IntPtr process, ref ProcessMemory memory, uint size);
  [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr process, int kind, IntPtr buffer, int size, out int needed);

  static List<KeyValuePair<uint, string>> Games() {
    var found = new List<KeyValuePair<uint, string>>();
    IntPtr snapshot = CreateToolhelp32Snapshot(2, 0);
    if (snapshot == new IntPtr(-1)) throw new InvalidOperationException("process snapshot");
    try {
      var entry = new ProcessEntry();
      entry.Size = (uint)Marshal.SizeOf(typeof(ProcessEntry));
      for (bool more = Process32FirstW(snapshot, ref entry); more; more = Process32NextW(snapshot, ref entry)) {
        if (entry.Name != null && entry.Name.StartsWith("arma3", StringComparison.OrdinalIgnoreCase))
          found.Add(new KeyValuePair<uint, string>(entry.Pid, entry.Name));
      }
    } finally { CloseHandle(snapshot); }
    return found;
  }

  // ProcessCommandLineInformation(60). Windows 8.1 부터 있다. 버퍼 앞에 UNICODE_STRING 이 오고 글은 그 뒤에 있다.
  static string CommandLine(IntPtr process) {
    int needed;
    NtQueryInformationProcess(process, 60, IntPtr.Zero, 0, out needed);
    if (needed <= 0 || needed > 1 << 20) return "";
    IntPtr buffer = Marshal.AllocHGlobal(needed);
    try {
      if (NtQueryInformationProcess(process, 60, buffer, needed, out needed) != 0) return "";
      int bytes = (ushort)Marshal.ReadInt16(buffer);
      IntPtr text = Marshal.ReadIntPtr(buffer, IntPtr.Size);
      return text == IntPtr.Zero ? "" : Marshal.PtrToStringUni(text, bytes / 2);
    } finally { Marshal.FreeHGlobal(buffer); }
  }

  static readonly DateTime Epoch = new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc);
  static long Ms(DateTime t) { return (long)(t.ToUniversalTime() - Epoch).TotalMilliseconds; }
  static string N(double v) { return v.ToString("0", CultureInfo.InvariantCulture); }

  static T Method<T>(IntPtr obj, int slot) where T : class {
    IntPtr table = Marshal.ReadIntPtr(obj);
    return Marshal.GetDelegateForFunctionPointer(Marshal.ReadIntPtr(table, slot * IntPtr.Size), typeof(T)) as T;
  }

  static Dictionary<string, double> Read(IntPtr counter) {
    var found = new Dictionary<string, double>(StringComparer.OrdinalIgnoreCase);
    uint size = 0, count = 0;
    if (counter == IntPtr.Zero) return found;
    PdhGetFormattedCounterArrayW(counter, 0x400, ref size, out count, IntPtr.Zero);
    if (size == 0) return found;
    IntPtr buffer = Marshal.AllocHGlobal((int)size);
    try {
      if (PdhGetFormattedCounterArrayW(counter, 0x400, ref size, out count, buffer) != 0) return found;
      for (int i = 0; i < count; i++) {
        IntPtr item = IntPtr.Add(buffer, i * 24);
        string name = Marshal.PtrToStringUni(Marshal.ReadIntPtr(item));
        uint status = (uint)Marshal.ReadInt32(item, 8);
        if (name == null || status > 1) continue;
        double had;
        found.TryGetValue(name, out had);
        found[name] = had + Marshal.ReadInt64(item, 16);
      }
    } finally { Marshal.FreeHGlobal(buffer); }
    return found;
  }

  [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateProcess(IntPtr process, uint code);
  [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr handle, uint ms);

  // kill <pid>:<시작 ms>[:<실행 파일 이름>] ... 핸들을 연 뒤 시작 시각을 견주고 같은 핸들로 끝낸다.
  // 핸들을 쥐고 있는 동안에는 pid 가 다시 쓰이지 않으므로 확인한 프로세스와 끝내는 프로세스가 같다.
  static int Kill(string[] args) {
    if (args[0] == "kill-idle") {
      uint front = 0;
      IntPtr window = GetForegroundWindow();
      if (window != IntPtr.Zero) GetWindowThreadProcessId(window, out front);
      var input = new LastInput();
      input.Size = (uint)Marshal.SizeOf(typeof(LastInput));
      bool touched = GetLastInputInfo(ref input) && unchecked((uint)Environment.TickCount - input.Time) < 60000;
      for (int i = 1; touched && front != 0 && i < args.Length; i++) {
        if (args[i].Split(':')[0] != front.ToString(CultureInfo.InvariantCulture)) continue;
        Console.WriteLine("BUSY\t{0}", front);
        Console.WriteLine("OK");
        return 0;
      }
    }
    var ending = new List<KeyValuePair<uint, IntPtr>>();
    for (int i = 1; i < args.Length; i++) {
      string[] part = args[i].Split(':');
      uint pid; long start;
      if (part.Length != 2 || !uint.TryParse(part[0], out pid) || !long.TryParse(part[1], out start)) return 2;
      IntPtr process = OpenProcess(0x101001, false, pid);
      if (process == IntPtr.Zero) {
        // 87 은 그런 pid 가 없다는 뜻이다. 권한이 없어 못 연 것은 살아 있는 것이다.
        Console.WriteLine((Marshal.GetLastWin32Error() == 87 ? "GONE" : "FAILED") + "\t{0}", pid);
        continue;
      }
      long created, exited, kernel, user;
      if (!GetProcessTimes(process, out created, out exited, out kernel, out user)) Console.WriteLine("FAILED\t{0}", pid);
      else if (Ms(DateTime.FromFileTimeUtc(created)) != start) Console.WriteLine("OTHER\t{0}", pid);
      else if (WaitForSingleObject(process, 0) == 0) Console.WriteLine("GONE\t{0}", pid);
      else if (!TerminateProcess(process, 1)) Console.WriteLine("FAILED\t{0}", pid);
      else { ending.Add(new KeyValuePair<uint, IntPtr>(pid, process)); continue; }
      CloseHandle(process);
    }
    var clock = Stopwatch.StartNew();
    foreach (var e in ending) {
      long left = Math.Max(0, 12000 - clock.ElapsedMilliseconds);
      Console.WriteLine((WaitForSingleObject(e.Value, (uint)left) == 0 ? "KILLED" : "FAILED") + "\t{0}", e.Key);
      CloseHandle(e.Value);
    }
    Console.WriteLine("OK");
    return 0;
  }

  static int Main(string[] args) {
    if (args.Length > 0 && (args[0] == "kill" || args[0] == "kill-idle")) return Kill(args);
    try {
      long idle0, kernel0, user0, idle1, kernel1, user1;
      GetSystemTimes(out idle0, out kernel0, out user0);
      var clock = Stopwatch.StartNew();

      IntPtr query, processDedicated = IntPtr.Zero, processCommitted = IntPtr.Zero, adapterDedicated = IntPtr.Zero;
      if (PdhOpenQueryW(null, IntPtr.Zero, out query) == 0) {
        if (PdhAddEnglishCounterW(query, @"\GPU Process Memory(*)\Dedicated Usage", IntPtr.Zero, out processDedicated) != 0) processDedicated = IntPtr.Zero;
        if (PdhAddEnglishCounterW(query, @"\GPU Process Memory(*)\Total Committed", IntPtr.Zero, out processCommitted) != 0) processCommitted = IntPtr.Zero;
        if (PdhAddEnglishCounterW(query, @"\GPU Adapter Memory(*)\Dedicated Usage", IntPtr.Zero, out adapterDedicated) != 0) adapterDedicated = IntPtr.Zero;
        PdhCollectQueryData(query);
      }
      var dedicated = Read(processDedicated);
      var committed = Read(processCommitted);
      var adapters = Read(adapterDedicated);
      if (query != IntPtr.Zero) PdhCloseQuery(query);

      foreach (var a in adapters) Console.WriteLine("ADAPTER\t{0}\t{1}", a.Key, N(a.Value));
      try {
        Guid iid = new Guid("770aae78-f26f-4dba-a829-253c83d1b387");
        IntPtr factory;
        if (CreateDXGIFactory1(ref iid, out factory) == 0) {
          var next = Method<EnumAdapters1>(factory, 12);
          for (uint i = 0; i < 16; i++) {
            IntPtr adapter;
            if (next(factory, i, out adapter) != 0) break;
            AdapterDesc d;
            if (Method<GetDesc1>(adapter, 10)(adapter, out d) == 0 && (d.Flags & 2) == 0) {
              Console.WriteLine("CARD\tluid_0x{0:x8}_0x{1:x8}\t{2}\t{3}", d.LuidHigh, d.LuidLow, d.Dedicated.ToUInt64(),
                Convert.ToBase64String(Encoding.UTF8.GetBytes(d.Name ?? "")));
            }
            Method<Release>(adapter, 2)(adapter);
          }
          Method<Release>(factory, 2)(factory);
        }
      } catch (Exception) { }

      foreach (var game in Games()) {
        IntPtr process = OpenProcess(0x1000, false, game.Key);
        if (process == IntPtr.Zero) {
          Console.WriteLine("GAME\t{0}\t0\t{1}\t0\t0\t0\t", game.Key, game.Value);
          continue;
        }
        try {
          long created, exited, kernel, user;
          GetProcessTimes(process, out created, out exited, out kernel, out user);
          var used = new ProcessMemory();
          used.Size = (uint)Marshal.SizeOf(typeof(ProcessMemory));
          GetProcessMemoryInfo(process, ref used, used.Size);
          string prefix = "pid_" + game.Key.ToString(CultureInfo.InvariantCulture) + "_";
          foreach (var g in committed) {
            if (!g.Key.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)) continue;
            double now;
            dedicated.TryGetValue(g.Key, out now);
            Console.WriteLine("VRAM\t{0}\t{1}\t{2}\t{3}", game.Key, g.Key.Substring(prefix.Length), N(g.Value), N(now));
          }
          Console.WriteLine("GAME\t{0}\t{1}\t{2}\t{3}\t{4}\t{5}\t{6}", game.Key, created > 0 ? Ms(DateTime.FromFileTimeUtc(created)) : 0, game.Value,
            used.WorkingSet.ToUInt64(), used.Private.ToUInt64(), N((kernel + user) / 10000.0),
            Convert.ToBase64String(Encoding.UTF8.GetBytes(CommandLine(process))));
        } finally { CloseHandle(process); }
      }

      foreach (string arg in args) {
        int pid;
        if (!int.TryParse(arg, out pid)) continue;
        try {
          using (var p = Process.GetProcessById(pid)) Console.WriteLine("PID\t{0}\t{1}", pid, Ms(p.StartTime));
        } catch (ArgumentException) {
        } catch (Exception) { Console.WriteLine("PID\t{0}\t0", pid); }
      }

      var memory = new MemoryStatus();
      memory.Length = (uint)Marshal.SizeOf(typeof(MemoryStatus));
      if (!GlobalMemoryStatusEx(ref memory)) return 1;
      Console.WriteLine("RAM\t{0}\t{1}\t{2}\t{3}", memory.TotalPhys, memory.AvailPhys, memory.TotalPage, memory.AvailPage);

      var input = new LastInput();
      input.Size = (uint)Marshal.SizeOf(typeof(LastInput));
      uint quiet = GetLastInputInfo(ref input) ? unchecked((uint)Environment.TickCount - input.Time) : 0;
      uint front = 0;
      IntPtr window = GetForegroundWindow();
      if (window != IntPtr.Zero) GetWindowThreadProcessId(window, out front);
      Console.WriteLine("PERSON\t{0}\t{1}", front, quiet);

      int rest = 200 - (int)clock.ElapsedMilliseconds;
      if (rest > 0) Thread.Sleep(rest);
      GetSystemTimes(out idle1, out kernel1, out user1);
      double all = (kernel1 - kernel0) + (user1 - user0);
      Console.WriteLine("CPU\t{0}\t{1}", Environment.ProcessorCount, N(all > 0 ? 100 * (all - (idle1 - idle0)) / all : 0));
      Console.WriteLine("OK");
      return 0;
    } catch (Exception e) {
      Console.Error.WriteLine(e.GetType().Name + ": " + e.Message);
      return 1;
    }
  }
}
`;
