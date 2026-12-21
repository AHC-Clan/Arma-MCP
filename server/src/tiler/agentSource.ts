// agentSource.ts: 창 타일러가 쓰는 Win32 관찰 헬퍼의 C# 소스.
//
// 헬퍼는 판단하지 않는다. 데몬(windowTiler.ts, focusGuard.ts, resolutionGuard.ts, dialogGuard.ts)이 무엇을 할지 정하고 헬퍼는 보고 옮기고 알리기만 한다.
//   stdout: 한 줄에 JSON 하나.
//     {"t":"snap","at":<열거 시작 epoch ms>,"area":[l,t,r,b],"mons":[[l,t,r,b,<주 모니터면 1>],...],"human":<마지막 사람 입력 뒤 ms, 없으면 -1>,
//      "fg":<앞 창>,"fgPid":<앞 창 pid, 없으면 0>,"btn":<지금 마우스 단추가 눌려 있다>,"procs":[...]}
//       area 는 주 모니터 작업 영역이고 mons 는 모든 모니터의 작업 영역이다. 칸을 채울 모니터 순서는 데몬이 정한다.
//       procs 항목 {"pid","image","start":<시작 시각 epoch ms>,"srv"?:true,"cmd"?:<명령줄, 처음 한 번>,"cmdFail"?:true,"wins":[...]}
//       procs 는 클라(arma3_x64)와 전용 서버(--server 로 받은 이미지, 없으면 알려진 서버 이미지)다. srv 는 서버 프로세스다.
//       전용 서버도 시작 중에 애드온 경고를 메시지 창으로 띄우고 멈춘다(2.22 실측).
//       wins 항목 {"h","cls","r":[l,t,r,b],"cap":<제목 표시줄>,"min","max","mv":<끌거나 크기를 바꾸는 중>,"c"?:[클라이언트 영역 l,t,r,b],
//                  "rsp"?:<WM_NULL 에 답한 ms, 시간 안에 못 답하면 -1>,"dlg"?:{...}}
//       rsp 는 클라 프로세스의 제목 표시줄 있는 게임 창(클래스 Arma 3)에만 붙고, 따로 도는 스레드가 잰 마지막 값이다.
//       dlg 는 대화 상자 창(#32770)에만 붙는다. {"mb":<메시지 창 모양>,"title","text","btns":[[<컨트롤 id>,<글>],...]}
//       Arma 의 시작 화면 창도 #32770 이다(제목 표시줄 없음, 글 없는 버튼 10개). 그래서 모양을 본다.
//       mb 는 제목 표시줄이 있고, 본문 컨트롤(Static, id 0xFFFF)이 있고, 버튼이 1~4개이며 모두 표준 id(1~11)인 창이다.
//       메시지 창 모양일 때만 컨트롤 글을 읽는다. 그 밖의 창은 text 가 비고 버튼 글도 비어 있다.
//       text 는 글이 있는 Static 컨트롤을 줄바꿈으로 이은 것이다.
//     {"t":"moved","h","ok","err"}
//     {"t":"dismiss","h","ok","why":<안 보낸 까닭, 보냈으면 null>}
//     {"t":"focus","op":"deact","h","ok","why":<안 보냈거나 처리를 못 본 까닭, 처리됐으면 null>}
//     {"t":"size","h","ok","why":<안 보낸 까닭, 보냈으면 null>,"cw","ch":<게시한 클라이언트 크기>}
//   stdin: 한 줄에 명령 하나. 창 주인이 pid 일 때만 한다.
//     "move <hwnd> <pid> <x> <y> <w> <h>" 는 창을 옮긴다.
//     "size <hwnd> <pid>" 는 제목 표시줄이 있고 최소화되지 않은 창에 지금 클라이언트 크기의 WM_SIZE 를 게시한다. 창은 그대로다.
//       게임은 이 알림을 받으면 그 크기로 렌더 해상도를 다시 맞춘다(resolutionGuard.ts).
//     "deact <hwnd> <pid>" 는 앞 창이 그 프로세스 것이 아니고 마우스 단추가 눌려 있지 않을 때 WM_ACTIVATE(WA_INACTIVE) 를 보낸다.
//     "dismiss <hwnd> <pid> <id>" 는 그 창이 대화 상자이고 id 버튼이 있을 때 그 버튼을 누른 것과 같은 WM_COMMAND 를 게시한다.
//     stdin 이 닫히면(데몬이 죽으면) 헬퍼도 끝난다.
//
// 좌표계: 매니페스트 없는 exe 는 DPI 를 인식하지 않는다. Arma 도 DPI 를 인식하지 않아 배율이 100% 를 넘으면
// 창 좌표가 논리 픽셀이다. 작업 영역과 창 사각형과 옮길 자리를 모두 이 좌표계로 읽고 쓴다(screenArea.ts 와 같다).
// 옮길 때는 SWP_NOACTIVATE, SWP_NOZORDER, SWP_ASYNCWINDOWPOS 만 쓴다. 포커스를 빼앗거나 창을 앞으로 가져오지 않는다.
// WM_ACTIVATE 는 그 창에만 알린다. Windows 의 앞 창과 포커스는 바뀌지 않는다.
// PostMessage 가 아니라 SendMessageTimeout 으로 보낸다. 게임은 보낸 메시지를 게시된 메시지보다 먼저, 보낸 메시지끼리는 온 순서대로
// 처리한다. 게시로 보내면 그 사이 Windows 가 보낸 활성 알림이 먼저 처리되고 이 비활성 알림이 뒤에 처리돼 앞에 있는 창이 키를 안 받는다.
// 앞 창이 아님을 본 바로 뒤에 보내므로 그 뒤에 온 활성 알림은 이 알림 다음에 처리된다. 남는 틈은 확인과 보내기 사이의 짧은 순간뿐이다.
// 활성 알림은 보내지 않는다. Arma 는 활성 알림마다 화면 보호기 값을 새로 저장해, 겹쳐 보내면 사람이 정한 값을 잃는다.
// 보내기는 따로 도는 스레드가 한다. 시간 안에 처리되지 않는 창이 관찰과 옮기기를 막지 않는다.
// 사람 입력은 마우스 왼쪽 버튼과 Win 키를 30 ms 마다 본다. 관찰 사이에 끝나는 짧은 끌기와 Win+방향키 스냅도 잡는다.
// 다른 프로세스 컨트롤의 글은 GetWindowText 로 못 읽어 WM_GETTEXT 를 SendMessageTimeout(200 ms)으로 보낸다.
// 메시지 창이 떠 있는 동안 게임 스레드는 그 창의 메시지 루프를 돌아 바로 답한다. 본문을 읽은 창은 다시 묻지 않는다.
// 모양은 메시지를 보내지 않는 호출(GetClassName, GetDlgCtrlID, GetWindowLong)로만 본다. 로딩 중인 시작 화면에 메시지를 보내면
// 답을 기다리느라 관찰이 늦어진다.
// 누르기는 BM_CLICK 이 아니라 WM_COMMAND 게시다. BM_CLICK 은 대화 상자가 활성이 아니면 안 될 수 있고, 활성으로 만들면 포커스를 빼앗는다.
// 응답 시간은 관찰과 따로 도는 스레드가 WM_NULL 을 SendMessageTimeout(1000 ms)으로 보내 잰다. 시작 화면과 서버 창에는 보내지 않는다.
// 로딩 중인 게임은 답이 늦어 그 스레드만 기다리고, 관찰과 옮기기는 막지 않는다.

export const TILER_AGENT_CS_SOURCE: string = String.raw`
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Management;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

static class TilerAgent {
  [StructLayout(LayoutKind.Sequential)] struct RECT { public int L, T, R, B; }
  [StructLayout(LayoutKind.Sequential)] struct POINT { public int X, Y; }
  [StructLayout(LayoutKind.Sequential)] struct MONITORINFO { public int cbSize; public RECT rcMonitor; public RECT rcWork; public uint dwFlags; }
  [StructLayout(LayoutKind.Sequential)] struct GUITHREADINFO {
    public int cbSize; public uint flags;
    public IntPtr hwndActive, hwndFocus, hwndCapture, hwndMenuOwner, hwndMoveSize, hwndCaret;
    public RECT rcCaret;
  }
  delegate bool EnumProc(IntPtr h, IntPtr l);
  delegate bool MonitorEnumProc(IntPtr m, IntPtr hdc, IntPtr rc, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumDisplayMonitors(IntPtr hdc, IntPtr clip, MonitorEnumProc cb, IntPtr l);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsZoomed(IntPtr h);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr h, ref POINT p);
  [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr h, int idx);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", SetLastError = true)] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] static extern short GetAsyncKeyState(int vk);
  [DllImport("user32.dll")] static extern bool GetGUIThreadInfo(uint tid, ref GUITHREADINFO info);
  [DllImport("user32.dll")] static extern IntPtr MonitorFromPoint(POINT pt, uint flags);
  [DllImport("user32.dll")] static extern bool GetMonitorInfo(IntPtr m, ref MONITORINFO mi);
  [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr v);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll", SetLastError = true)]
  static extern IntPtr SendMessageTimeout(IntPtr h, uint msg, IntPtr w, IntPtr l, uint flags, uint timeoutMs, out IntPtr result);
  [DllImport("user32.dll")] static extern bool SystemParametersInfo(uint action, uint param, ref int value, uint winIni);
  [DllImport("user32.dll")] static extern bool SystemParametersInfo(uint action, uint param, IntPtr value, uint winIni);
  [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr parent, EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] static extern int GetDlgCtrlID(IntPtr h);
  [DllImport("user32.dll")] static extern IntPtr GetDlgItem(IntPtr h, int id);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", SetLastError = true)] static extern bool PostMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);
  [DllImport("user32.dll", EntryPoint = "SendMessageTimeoutW", SetLastError = true)]
  static extern IntPtr SendMessageTimeoutW(IntPtr h, uint msg, IntPtr w, IntPtr l, uint flags, uint timeoutMs, out IntPtr result);
  [DllImport("user32.dll", EntryPoint = "SendMessageTimeoutW", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern IntPtr SendTextMessage(IntPtr h, uint msg, IntPtr w, StringBuilder l, uint flags, uint timeoutMs, out IntPtr result);

  const string ExeName = "arma3_x64";
  static readonly DateTime Epoch = new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc);
  // 전용 서버 이미지(확장자 없이). --server 로 받는다. 없으면 알려진 이름을 쓴다(armaImages.ts 의 SERVER_IMAGE_CANDIDATES).
  static readonly HashSet<string> serverExes = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
  const int GWL_STYLE = -16;
  const int WS_CAPTION = 0xC00000;
  const uint SWP_NOZORDER = 0x4, SWP_NOACTIVATE = 0x10, SWP_ASYNCWINDOWPOS = 0x4000;
  const uint GUI_INMOVESIZE = 0x2;
  const uint WM_ACTIVATE = 0x6;
  const int WA_INACTIVE = 0;
  const uint SMTO_ABORTIFHUNG = 0x2;
  const uint FocusTimeoutMs = 100;
  // 마지막 비활성 알림 뒤 이만큼 화면 보호기 값을 지켜본다. 시간이 넘은 알림을 게임이 처리하던 중이면 그 처리는 끝까지 간다.
  const int ScreenSaverWatchMs = 2000;
  const uint SPI_GETSCREENSAVEACTIVE = 0x10, SPI_SETSCREENSAVEACTIVE = 0x11;
  const int CmdTries = 5;
  const int CmdRetryMs = 2000;
  const string DialogClass = "#32770";
  const uint WM_GETTEXT = 0xD, WM_GETTEXTLENGTH = 0xE, WM_COMMAND = 0x111;
  const uint DialogTextTimeoutMs = 200;
  const int DialogTextMax = 4096;
  const int MsgBoxTextId = 0xFFFF;
  const string GameClass = "Arma 3";
  const uint WM_NULL = 0x0, WM_SIZE = 0x5;
  const int SIZE_RESTORED = 0;
  const uint PingTimeoutMs = 1000;
  const int PingIntervalMs = 200;

  static readonly object outLock = new object();
  static readonly object queueLock = new object();
  static readonly Queue<string> commands = new Queue<string>();
  static readonly AutoResetEvent wake = new AutoResetEvent(false);
  static volatile bool quit = false;
  static long lastHumanTicks = 0;
  static TextWriter output;

  // 명령줄은 pid 와 시작 시각마다 한 번만 읽어 보낸다.
  static readonly Dictionary<string, int> cmdTries = new Dictionary<string, int>();
  // 비활성 알림 줄. 같은 창이 이미 줄에 있으면 다시 넣지 않는다.
  static readonly object focusLock = new object();
  static readonly Queue<long[]> focusQueue = new Queue<long[]>();
  static readonly HashSet<long> focusQueued = new HashSet<long>();
  static readonly AutoResetEvent focusWake = new AutoResetEvent(false);
  // 비활성 알림 앞의 화면 보호기 값. 앞 창이 그대로인 동안은 처음 읽은 값을 이어 쓰고 그 값으로 되돌린다.
  static int ssBase = -1;
  static IntPtr ssBaseFg = IntPtr.Zero;
  static DateTime ssBaseUntil = DateTime.MinValue;
  static readonly Dictionary<string, DateTime> cmdNext = new Dictionary<string, DateTime>();
  static readonly HashSet<string> cmdDone = new HashSet<string>();
  // 응답 시간을 잴 게임 창(관찰마다 새로 정한다)과 창마다 마지막으로 잰 값(ms, 시간 안에 못 답하면 -1).
  static readonly object pingLock = new object();
  static List<IntPtr> pingTargets = new List<IntPtr>();
  static readonly Dictionary<long, int> pingResult = new Dictionary<long, int>();
  // 대화 상자 창에서 읽은 내용(JSON). 본문을 읽은 창만 남기고, 관찰에서 사라진 창은 지운다.
  static readonly Dictionary<long, string> dialogCache = new Dictionary<long, string>();
  static readonly HashSet<long> dialogSeen = new HashSet<long>();

  static int Main(string[] args) {
    int tickMs = 250;
    for (int i = 0; i < args.Length - 1; i++) {
      if (args[i] == "--tick") int.TryParse(args[i + 1], out tickMs);
      if (args[i] == "--server") {
        string s = args[i + 1].Trim();
        if (s.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)) s = s.Substring(0, s.Length - 4);
        if (s.Length > 0 && !serverExes.Contains(s) && !string.Equals(s, ExeName, StringComparison.OrdinalIgnoreCase)) serverExes.Add(s);
      }
    }
    if (serverExes.Count == 0) serverExes.UnionWith(new string[] { "arma3server_x64", "arma3serverprofiling_x64", "arma3server" });
    if (tickMs < 50) tickMs = 50;
    // 이 스레드는 DPI 를 인식하지 않게 둔다(매니페스트가 없어 기본도 그렇다). 함수가 없는 옛 Windows 는 넘어간다.
    try { SetThreadDpiAwarenessContext(new IntPtr(-1)); } catch { }
    Stream stdout = Console.OpenStandardOutput();
    StreamWriter w = new StreamWriter(stdout, new UTF8Encoding(false));
    w.AutoFlush = true;
    w.NewLine = "\n";
    output = w;

    Thread sampler = new Thread(SampleInput); sampler.IsBackground = true; sampler.Start();
    Thread reader = new Thread(ReadCommands); reader.IsBackground = true; reader.Start();
    Thread focus = new Thread(FocusWorker); focus.IsBackground = true; focus.Start();
    Thread ping = new Thread(PingWorker); ping.IsBackground = true; ping.Start();

    while (!quit) {
      try { Snap(); } catch (Exception e) { Emit("{\"t\":\"error\",\"msg\":" + Js(e.Message) + "}"); }
      DateTime until = DateTime.UtcNow.AddMilliseconds(tickMs);
      while (!quit) {
        RunCommands();
        int left = (int)(until - DateTime.UtcNow).TotalMilliseconds;
        if (left <= 0) break;
        wake.WaitOne(left);
      }
    }
    return 0;
  }

  static void ReadCommands() {
    try {
      TextReader r = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false));
      string line;
      while ((line = r.ReadLine()) != null) {
        lock (queueLock) commands.Enqueue(line);
        wake.Set();
      }
    } catch { }
    // 데몬이 끝났다. 주 스레드가 WMI 조회에 막혀 있어도 바로 끝낸다.
    quit = true;
    Environment.Exit(0);
  }

  static void RunCommands() {
    while (true) {
      string line;
      lock (queueLock) {
        if (commands.Count == 0) return;
        line = commands.Dequeue();
      }
      string[] p = line.Trim().Split(' ');
      if (p.Length == 1 && p[0] == "quit") { quit = true; return; }
      if (p.Length == 7 && p[0] == "move") Move(p);
      if (p.Length == 3 && p[0] == "deact") QueueDeactivate(p);
      if (p.Length == 4 && p[0] == "dismiss") Dismiss(p);
      if (p.Length == 3 && p[0] == "size") PostSize(p);
    }
  }

  // 게임 창마다 WM_NULL 에 답하는 시간을 잰다. 로딩 중인 게임은 답이 늦어 이 스레드만 기다린다.
  static void PingWorker() {
    while (!quit) {
      List<IntPtr> targets;
      lock (pingLock) targets = new List<IntPtr>(pingTargets);
      foreach (IntPtr h in targets) {
        if (quit) return;
        IntPtr res;
        Stopwatch sw = Stopwatch.StartNew();
        bool ok = IsWindow(h) && SendMessageTimeout(h, WM_NULL, IntPtr.Zero, IntPtr.Zero, SMTO_ABORTIFHUNG, PingTimeoutMs, out res) != IntPtr.Zero;
        int ms = ok ? (int)Math.Min(sw.ElapsedMilliseconds, int.MaxValue) : -1;
        lock (pingLock) pingResult[h.ToInt64()] = ms;
      }
      Thread.Sleep(PingIntervalMs);
    }
  }

  // 지금 클라이언트 크기의 WM_SIZE 를 게시한다. 창 크기와 자리, 앞 창과 포커스는 바꾸지 않는다.
  // 창 핸들은 다시 쓰일 수 있다. 지금 주인이 그 pid 이고 제목 표시줄이 있고 최소화되지 않았을 때만 한다.
  static void PostSize(string[] p) {
    long h; int pid;
    if (!long.TryParse(p[1], out h) || !int.TryParse(p[2], out pid)) return;
    IntPtr hwnd = new IntPtr(h);
    uint owner = 0;
    if (IsWindow(hwnd)) GetWindowThreadProcessId(hwnd, out owner);
    string why = null;
    bool ok = false;
    RECT c = new RECT();
    if (owner == 0 || (int)owner != pid) why = "owner";
    else if ((GetWindowLong(hwnd, GWL_STYLE) & WS_CAPTION) != WS_CAPTION) why = "fullscreen";
    else if (IsIconic(hwnd)) why = "minimized";
    else if (!GetClientRect(hwnd, out c) || c.R <= 0 || c.B <= 0) why = "client";
    else {
      ok = PostMessage(hwnd, WM_SIZE, new IntPtr(SIZE_RESTORED), new IntPtr((c.B << 16) | (c.R & 0xFFFF)));
      if (!ok) why = "post " + Marshal.GetLastWin32Error();
    }
    Emit("{\"t\":\"size\",\"h\":" + h + ",\"ok\":" + (ok ? "true" : "false") + ",\"why\":" + Js(why) +
      ",\"cw\":" + c.R + ",\"ch\":" + c.B + "}");
  }

  static uint ForegroundPid(out IntPtr fg) {
    fg = GetForegroundWindow();
    uint pid = 0;
    if (fg != IntPtr.Zero) GetWindowThreadProcessId(fg, out pid);
    return pid;
  }

  static bool ButtonDown() { return Down(0x01) || Down(0x02) || Down(0x04); }

  static int ScreenSaverActive() { int v = -1; return SystemParametersInfo(SPI_GETSCREENSAVEACTIVE, 0, ref v, 0) ? v : -1; }

  static void QueueDeactivate(string[] p) {
    long h, pid;
    if (!long.TryParse(p[1], out h) || !long.TryParse(p[2], out pid)) return;
    bool added;
    lock (focusLock) {
      added = focusQueued.Add(h);
      if (added) focusQueue.Enqueue(new long[] { h, pid });
    }
    if (!added) {
      Emit("{\"t\":\"focus\",\"op\":\"deact\",\"h\":" + h + ",\"ok\":false,\"why\":\"queued\"}");
      return;
    }
    focusWake.Set();
  }

  static void FocusWorker() {
    while (!quit) {
      long[] item = null;
      lock (focusLock) {
        if (focusQueue.Count > 0) item = focusQueue.Dequeue();
      }
      if (item == null) {
        WatchScreenSaver();
        focusWake.WaitOne(100);
        continue;
      }
      try { Deactivate(item[0], (int)item[1]); }
      catch (Exception e) { Emit("{\"t\":\"error\",\"msg\":" + Js(e.Message) + "}"); }
      finally { lock (focusLock) focusQueued.Remove(item[0]); }
      WatchScreenSaver();
    }
  }

  // 게임에 비활성이 됐다고 알린다. 앞 창과 포커스는 건드리지 않는다.
  // 비활성 알림을 받은 Arma 는 자기가 눌렸다고 보는 마우스 단추를 SendInput 으로 뗀다. 사람이 단추를 누르는 중이면 보내지 않는다.
  // Arma 는 비활성 알림마다 화면 보호기를 활성 알림 때 저장한 값으로 되돌린다(한 번도 활성이 된 적 없으면 0).
  // 이 알림은 뒤에 있는 게임의 표시만 맞추는 것이라 화면 보호기를 바꿀 까닭이 없다. 앞 창이 그대로면 보내기 전 값으로 되돌린다.
  // 앞 창이 바뀌었으면 다른 게임의 활성 처리가 바꾼 값일 수 있어 건드리지 않는다.
  static void Deactivate(long h, int pid) {
    IntPtr hwnd = new IntPtr(h);
    uint owner = 0;
    if (IsWindow(hwnd)) GetWindowThreadProcessId(hwnd, out owner);
    string why = null;
    bool ok = false;
    IntPtr fg0;
    uint fgPid = ForegroundPid(out fg0);
    if (owner == 0 || (int)owner != pid) why = "owner";
    else if (fgPid == 0 || (int)fgPid == pid) why = "foreground";
    else if (ButtonDown()) why = "button";
    else {
      HoldScreenSaver(fg0);
      IntPtr res;
      // 앞 창을 본 바로 뒤에 보낸다. 그 사이에 다른 일을 넣지 않는다.
      fgPid = ForegroundPid(out fg0);
      if (fgPid == 0 || (int)fgPid == pid) why = "foreground";
      else {
        ok = SendMessageTimeout(hwnd, WM_ACTIVATE, new IntPtr(WA_INACTIVE), IntPtr.Zero, SMTO_ABORTIFHUNG, FocusTimeoutMs, out res) != IntPtr.Zero;
        // 시간이 지나도 게임이 알림을 처리 중일 수 있다. 데몬이 결과를 보고 추가 전송을 멈춘다.
        if (!ok) { int err = Marshal.GetLastWin32Error(); why = err == 1460 ? "timeout" : "send " + err; }
      }
    }
    Emit("{\"t\":\"focus\",\"op\":\"deact\",\"h\":" + h + ",\"ok\":" + (ok ? "true" : "false") + ",\"why\":" + Js(why) + "}");
  }

  static void SetScreenSaver(int v) { SystemParametersInfo(SPI_SETSCREENSAVEACTIVE, (uint)v, IntPtr.Zero, 0); }

  // 비활성 알림 앞의 화면 보호기 값을 잡는다. 앞 창이 그대로이고 지켜보는 중이면 처음 잡은 값을 이어 쓴다.
  static void HoldScreenSaver(IntPtr fg) {
    lock (focusLock) {
      DateTime now = DateTime.UtcNow;
      if (ssBase < 0 || fg != ssBaseFg || now > ssBaseUntil) {
        ssBase = ScreenSaverActive();
        ssBaseFg = fg;
      }
      ssBaseUntil = now.AddMilliseconds(ScreenSaverWatchMs);
    }
  }

  static void WatchScreenSaver() {
    lock (focusLock) {
      if (ssBase < 0) return;
      IntPtr fg;
      ForegroundPid(out fg);
      if (DateTime.UtcNow > ssBaseUntil || fg != ssBaseFg) { ssBase = -1; return; }
      if (ScreenSaverActive() != ssBase) SetScreenSaver(ssBase);
    }
  }

  static void Move(string[] p) {
    long h; int pid, x, y, cw, ch;
    if (!long.TryParse(p[1], out h) || !int.TryParse(p[2], out pid) || !int.TryParse(p[3], out x) ||
        !int.TryParse(p[4], out y) || !int.TryParse(p[5], out cw) || !int.TryParse(p[6], out ch)) return;
    IntPtr hwnd = new IntPtr(h);
    bool ok = false; int err = 0;
    uint owner = 0;
    // 창 핸들은 다시 쓰일 수 있다. 지금 주인이 그 pid 일 때만 옮긴다.
    if (IsWindow(hwnd)) GetWindowThreadProcessId(hwnd, out owner);
    if (owner != 0 && (int)owner == pid) {
      ok = SetWindowPos(hwnd, IntPtr.Zero, x, y, cw, ch, SWP_NOZORDER | SWP_NOACTIVATE | SWP_ASYNCWINDOWPOS);
      if (!ok) err = Marshal.GetLastWin32Error();
    } else {
      err = -1;
    }
    Emit("{\"t\":\"moved\",\"h\":" + h + ",\"ok\":" + (ok ? "true" : "false") + ",\"err\":" + err + "}");
  }

  // 대화 상자의 버튼을 누른 것과 같은 WM_COMMAND(BN_CLICKED) 를 창에 게시한다. 앞 창과 포커스는 바꾸지 않는다.
  // 창 핸들은 다시 쓰일 수 있다. 지금 주인이 그 pid 이고 대화 상자이며 그 버튼이 있을 때만 한다.
  static void Dismiss(string[] p) {
    long h; int pid, id;
    if (!long.TryParse(p[1], out h) || !int.TryParse(p[2], out pid) || !int.TryParse(p[3], out id)) return;
    IntPtr hwnd = new IntPtr(h);
    uint owner = 0;
    if (IsWindow(hwnd)) GetWindowThreadProcessId(hwnd, out owner);
    string why = null;
    bool ok = false;
    StringBuilder cls = new StringBuilder(64);
    if (owner == 0 || (int)owner != pid) why = "owner";
    else if (GetClassName(hwnd, cls, 64) == 0 || cls.ToString() != DialogClass) why = "class";
    else {
      IntPtr btn = GetDlgItem(hwnd, id);
      if (btn == IntPtr.Zero) why = "button";
      else {
        ok = PostMessage(hwnd, WM_COMMAND, new IntPtr(id & 0xFFFF), btn);
        if (!ok) why = "post " + Marshal.GetLastWin32Error();
      }
    }
    Emit("{\"t\":\"dismiss\",\"h\":" + h + ",\"ok\":" + (ok ? "true" : "false") + ",\"why\":" + Js(why) + "}");
  }

  // 대화 상자 창의 모양, 제목, 본문, 버튼. 본문을 읽은 메시지 창은 저장해 둔 것을 쓴다.
  // 제목은 최상위 창이라 GetWindowText 가 메시지 없이 읽는다.
  static string DialogJson(IntPtr h, bool caption) {
    long key = h.ToInt64();
    dialogSeen.Add(key);
    string cached;
    if (dialogCache.TryGetValue(key, out cached)) return cached;
    StringBuilder title = new StringBuilder(512);
    GetWindowText(h, title, title.Capacity);
    List<IntPtr> statics = new List<IntPtr>();
    List<IntPtr> buttons = new List<IntPtr>();
    bool hasText = false, stdIds = true;
    EnumChildWindows(h, delegate(IntPtr c, IntPtr l) {
      if (!IsWindowVisible(c)) return true;
      StringBuilder ccls = new StringBuilder(64);
      GetClassName(c, ccls, 64);
      string kind = ccls.ToString();
      int id = GetDlgCtrlID(c);
      if (kind == "Button") {
        buttons.Add(c);
        if (id < 1 || id > 11) stdIds = false;
      } else if (kind == "Static") {
        statics.Add(c);
        if (id == MsgBoxTextId) hasText = true;
      }
      return true;
    }, IntPtr.Zero);
    bool mb = caption && hasText && stdIds && buttons.Count >= 1 && buttons.Count <= 4;
    List<string> texts = new List<string>();
    StringBuilder btns = new StringBuilder();
    foreach (IntPtr b in buttons) {
      if (btns.Length > 0) btns.Append(',');
      btns.Append('[').Append(GetDlgCtrlID(b)).Append(',').Append(Js(mb ? (ControlText(b) ?? "") : "")).Append(']');
    }
    if (mb) {
      foreach (IntPtr s in statics) {
        string t = ControlText(s);
        if (!string.IsNullOrEmpty(t)) texts.Add(t);
      }
    }
    string json = "{\"mb\":" + (mb ? "true" : "false") + ",\"title\":" + Js(title.ToString()) +
      ",\"text\":" + Js(string.Join("\n", texts.ToArray())) + ",\"btns\":[" + btns.ToString() + "]}";
    if (mb && texts.Count > 0) dialogCache[key] = json;
    return json;
  }

  // 다른 프로세스 컨트롤의 글. 시간 안에 답이 없으면 null.
  static string ControlText(IntPtr c) {
    IntPtr len;
    if (SendMessageTimeoutW(c, WM_GETTEXTLENGTH, IntPtr.Zero, IntPtr.Zero, SMTO_ABORTIFHUNG, DialogTextTimeoutMs, out len) == IntPtr.Zero) return null;
    long n = len.ToInt64();
    if (n <= 0) return "";
    if (n > DialogTextMax) n = DialogTextMax;
    StringBuilder s = new StringBuilder((int)n + 1);
    IntPtr got;
    if (SendTextMessage(c, WM_GETTEXT, new IntPtr(n + 1), s, SMTO_ABORTIFHUNG, DialogTextTimeoutMs, out got) == IntPtr.Zero) return null;
    return s.ToString();
  }

  static void SampleInput() {
    while (true) {
      if (Down(0x01) || Down(0x5B) || Down(0x5C)) Interlocked.Exchange(ref lastHumanTicks, DateTime.UtcNow.Ticks);
      Thread.Sleep(30);
    }
  }

  static bool Down(int vk) { return (GetAsyncKeyState(vk) & 0x8000) != 0; }

  static void Snap() {
    dialogSeen.Clear();
    long at = (long)(DateTime.UtcNow - Epoch).TotalMilliseconds;
    // GetProcessesByName 은 부를 때마다 전체 목록을 읽는다. 클라와 모든 서버를 한 번에 가른다.
    List<Process> ps = new List<Process>();
    HashSet<int> servers = new HashSet<int>();
    foreach (Process p in Process.GetProcesses()) {
      string name = p.ProcessName;
      if (serverExes.Contains(name)) servers.Add(p.Id);
      else if (!string.Equals(name, ExeName, StringComparison.OrdinalIgnoreCase)) { p.Dispose(); continue; }
      ps.Add(p);
    }
    Dictionary<int, List<IntPtr>> wins = new Dictionary<int, List<IntPtr>>();
    HashSet<int> pids = new HashSet<int>();
    foreach (Process p in ps) pids.Add(p.Id);
    if (pids.Count > 0) {
      EnumWindows(delegate(IntPtr h, IntPtr l) {
        if (!IsWindowVisible(h)) return true;
        uint pid; GetWindowThreadProcessId(h, out pid);
        if (!pids.Contains((int)pid)) return true;
        List<IntPtr> list;
        if (!wins.TryGetValue((int)pid, out list)) { list = new List<IntPtr>(); wins[(int)pid] = list; }
        list.Add(h);
        return true;
      }, IntPtr.Zero);
    }

    StringBuilder sb = new StringBuilder();
    RECT a = WorkArea();
    long human = Interlocked.Read(ref lastHumanTicks);
    long humanMs = human == 0 ? -1 : (DateTime.UtcNow.Ticks - human) / 10000;
    sb.Append("{\"t\":\"snap\",\"at\":").Append(at).Append(",\"area\":[").Append(a.L).Append(',').Append(a.T).Append(',').Append(a.R).Append(',').Append(a.B)
      .Append("],\"mons\":[");
    AppendMonitors(sb);
    sb.Append("],\"human\":").Append(humanMs);
    IntPtr fgWin;
    uint fgPid = ForegroundPid(out fgWin);
    sb.Append(",\"fg\":").Append(fgWin.ToInt64()).Append(",\"fgPid\":").Append(fgPid)
      .Append(",\"btn\":").Append(ButtonDown() ? "true" : "false").Append(",\"procs\":[");
    bool firstProc = true;
    HashSet<string> alive = new HashSet<string>();
    List<IntPtr> nextPing = new List<IntPtr>();
    foreach (Process p in ps) {
      long start = StartMs(p);
      string key = p.Id + ":" + start;
      alive.Add(key);
      if (!firstProc) sb.Append(',');
      firstProc = false;
      sb.Append("{\"pid\":").Append(p.Id).Append(",\"start\":").Append(start).Append(",\"image\":").Append(Js(p.ProcessName + ".exe"));
      if (servers.Contains(p.Id)) sb.Append(",\"srv\":true");
      if (!cmdDone.Contains(key)) {
        DateTime next;
        if (!cmdNext.TryGetValue(key, out next) || DateTime.UtcNow >= next) {
          string cmd = CommandLine(p.Id);
          if (cmd != null) {
            cmdDone.Add(key);
            sb.Append(",\"cmd\":").Append(Js(cmd));
          } else {
            int n; cmdTries.TryGetValue(key, out n); cmdTries[key] = n + 1;
            cmdNext[key] = DateTime.UtcNow.AddMilliseconds(CmdRetryMs);
            if (n + 1 >= CmdTries) { cmdDone.Add(key); sb.Append(",\"cmdFail\":true"); }
          }
        }
      }
      sb.Append(",\"wins\":[");
      List<IntPtr> hs;
      if (wins.TryGetValue(p.Id, out hs)) {
        bool firstWin = true;
        foreach (IntPtr h in hs) {
          if (!firstWin) sb.Append(',');
          firstWin = false;
          AppendWindow(sb, h, servers.Contains(p.Id) ? null : nextPing);
        }
      }
      sb.Append("]}");
    }
    sb.Append("]}");
    foreach (Process p in ps) p.Dispose();
    Forget(cmdDone, alive);
    List<string> stale = new List<string>();
    foreach (string k in cmdTries.Keys) if (!alive.Contains(k)) stale.Add(k);
    foreach (string k in stale) { cmdTries.Remove(k); cmdNext.Remove(k); }
    List<long> gone = new List<long>();
    foreach (long k in dialogCache.Keys) if (!dialogSeen.Contains(k)) gone.Add(k);
    foreach (long k in gone) dialogCache.Remove(k);
    lock (pingLock) {
      pingTargets = nextPing;
      HashSet<long> keep = new HashSet<long>();
      foreach (IntPtr h in nextPing) keep.Add(h.ToInt64());
      List<long> old = new List<long>();
      foreach (long k in pingResult.Keys) if (!keep.Contains(k)) old.Add(k);
      foreach (long k in old) pingResult.Remove(k);
    }
    Emit(sb.ToString());
  }

  static void Forget(HashSet<string> set, HashSet<string> alive) {
    List<string> stale = new List<string>();
    foreach (string k in set) if (!alive.Contains(k)) stale.Add(k);
    foreach (string k in stale) set.Remove(k);
  }

  // pings 가 있으면(클라 프로세스) 제목 표시줄 있는 게임 창을 응답 시간 잴 창에 넣고 마지막으로 잰 값을 붙인다.
  static void AppendWindow(StringBuilder sb, IntPtr h, List<IntPtr> pings) {
    RECT r; GetWindowRect(h, out r);
    int style = GetWindowLong(h, GWL_STYLE);
    StringBuilder cls = new StringBuilder(64); GetClassName(h, cls, 64);
    uint pid; uint tid = GetWindowThreadProcessId(h, out pid);
    bool moving = false;
    GUITHREADINFO gi = new GUITHREADINFO();
    gi.cbSize = Marshal.SizeOf(typeof(GUITHREADINFO));
    if (GetGUIThreadInfo(tid, ref gi) && (gi.flags & GUI_INMOVESIZE) != 0) moving = true;
    sb.Append("{\"h\":").Append(h.ToInt64())
      .Append(",\"cls\":").Append(Js(cls.ToString()))
      .Append(",\"r\":[").Append(r.L).Append(',').Append(r.T).Append(',').Append(r.R).Append(',').Append(r.B).Append(']')
      .Append(",\"cap\":").Append((style & WS_CAPTION) == WS_CAPTION ? "true" : "false")
      .Append(",\"min\":").Append(IsIconic(h) ? "true" : "false")
      .Append(",\"max\":").Append(IsZoomed(h) ? "true" : "false")
      .Append(",\"mv\":").Append(moving ? "true" : "false");
    // 클라이언트 영역의 화면 사각형. 데몬이 바깥 창과의 차이(테두리와 제목 표시줄 몫)를 창마다 잰다.
    RECT c; POINT o; o.X = 0; o.Y = 0;
    if (GetClientRect(h, out c) && ClientToScreen(h, ref o)) {
      sb.Append(",\"c\":[").Append(o.X).Append(',').Append(o.Y).Append(',').Append(o.X + c.R).Append(',').Append(o.Y + c.B).Append(']');
    }
    if (pings != null && cls.ToString() == GameClass && (style & WS_CAPTION) == WS_CAPTION && !IsIconic(h)) {
      pings.Add(h);
      int ms;
      bool seen;
      lock (pingLock) seen = pingResult.TryGetValue(h.ToInt64(), out ms);
      if (seen) sb.Append(",\"rsp\":").Append(ms);
    }
    if (cls.ToString() == DialogClass) sb.Append(",\"dlg\":").Append(DialogJson(h, (style & WS_CAPTION) == WS_CAPTION));
    sb.Append('}');
  }

  static RECT WorkArea() {
    POINT pt; pt.X = 0; pt.Y = 0;
    IntPtr mon = MonitorFromPoint(pt, 1);
    MONITORINFO mi = new MONITORINFO();
    mi.cbSize = Marshal.SizeOf(typeof(MONITORINFO));
    GetMonitorInfo(mon, ref mi);
    return mi.rcWork;
  }

  // 모든 모니터의 작업 영역. 끝 값이 1 이면 주 모니터다.
  static void AppendMonitors(StringBuilder sb) {
    bool first = true;
    EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, delegate(IntPtr m, IntPtr hdc, IntPtr rc, IntPtr l) {
      MONITORINFO mi = new MONITORINFO();
      mi.cbSize = Marshal.SizeOf(typeof(MONITORINFO));
      if (!GetMonitorInfo(m, ref mi)) return true;
      RECT w = mi.rcWork;
      if (!first) sb.Append(',');
      first = false;
      sb.Append('[').Append(w.L).Append(',').Append(w.T).Append(',').Append(w.R).Append(',').Append(w.B)
        .Append(',').Append((mi.dwFlags & 1) != 0 ? 1 : 0).Append(']');
      return true;
    }, IntPtr.Zero);
  }

  static long StartMs(Process p) {
    try { return (long)(p.StartTime.ToUniversalTime() - Epoch).TotalMilliseconds; }
    catch { return 0; }
  }

  static string CommandLine(int pid) {
    try {
      using (ManagementObjectSearcher s = new ManagementObjectSearcher("SELECT CommandLine FROM Win32_Process WHERE ProcessId = " + pid))
      using (ManagementObjectCollection c = s.Get()) {
        foreach (ManagementBaseObject o in c) {
          object cl = o["CommandLine"];
          return cl == null ? null : cl.ToString();
        }
      }
    } catch { }
    return null;
  }

  static void Emit(string line) {
    lock (outLock) {
      try { output.WriteLine(line); } catch { quit = true; }
    }
  }

  static string Js(string s) {
    if (s == null) return "null";
    StringBuilder b = new StringBuilder(s.Length + 2);
    b.Append('"');
    foreach (char c in s) {
      if (c == '"') b.Append("\\\"");
      else if (c == '\\') b.Append("\\\\");
      else if (c < 0x20) b.Append("\\u").Append(((int)c).ToString("x4", CultureInfo.InvariantCulture));
      else b.Append(c);
    }
    b.Append('"');
    return b.ToString();
  }
}
`;
