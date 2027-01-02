# web-guide-tabs - is the sleeping web guide's panel still in one of the browser's tabs?
# Started by web-guide-ping.js `listen --guide`, ends with it (-ParentPid).
# The panel puts invisible characters (-Beacon, hex digits of the ping key) in front of its
# tab's title; a reload, another page or a closed tab takes them away
# (skills/auto-guide/deep-knowledge/protocol.md, "Noticing that the panel is gone").
# Reads only titles, and prints only one letter per look, never a title:
#   T  on the active tab of a window        B  on a background tab
#   N  on no tab                            U  the tab strip could not be read
#   X  no browser window
# The window titles cost next to nothing. The tab strip (UI Automation) is read only when
# no window title has the beacon: after a change, once more to confirm, else every 30 s.
# The walk never enters a web page.
param([string]$Beacon, [int]$ParentPid, [int]$TickMs = 2000)
$ErrorActionPreference = 'Stop'
if ($Beacon -notmatch '^[0-9a-f]{5}$') { exit 2 }
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
Add-Type -ReferencedAssemblies UIAutomationClient, UIAutomationTypes, WindowsBase -TypeDefinition @"
using System;
using System.Text;
using System.Threading;
using System.Diagnostics;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Windows.Automation;
public static class WgTabs {
  delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc c, IntPtr l);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);

  static string beacon;
  static readonly Dictionary<uint, bool> browsers = new Dictionary<uint, bool>();

  static bool IsBrowser(IntPtr h) {
    uint pid; GetWindowThreadProcessId(h, out pid);
    bool yes;
    if (browsers.TryGetValue(pid, out yes)) return yes;
    try { string n = Process.GetProcessById((int)pid).ProcessName.ToLowerInvariant(); yes = n == "msedge" || n == "chrome"; }
    catch { return false; }
    browsers[pid] = yes;
    return yes;
  }

  static Dictionary<IntPtr, string> Windows() {
    var found = new Dictionary<IntPtr, string>();
    EnumWindows((h, l) => {
      if (!IsWindowVisible(h)) return true;
      var s = new StringBuilder(64);
      GetClassName(h, s, 64);
      if (s.ToString() != "Chrome_WidgetWin_1" || !IsBrowser(h)) return true;
      var t = new StringBuilder(1024);
      if (GetWindowText(h, t, 1024) > 0) found[h] = t.ToString();
      return true;
    }, IntPtr.Zero);
    return found;
  }

  // The tabs of one window: how many, and whether one carries the beacon.
  static int Tabs(AutomationElement e, int depth, ref bool hit) {
    if (depth > 14 || hit) return 0;
    int n = 0;
    foreach (AutomationElement c in e.FindAll(TreeScope.Children, Condition.TrueCondition)) {
      if (hit) break;
      var type = c.Current.ControlType;
      if (type == ControlType.TabItem) {
        n++;
        if (c.Current.Name.IndexOf(beacon, StringComparison.Ordinal) >= 0) hit = true;
      } else if (type != ControlType.Document && type != ControlType.Edit && type != ControlType.Button
          && c.Current.ClassName != "Chrome_RenderWidgetHostHWND") {
        n += Tabs(c, depth + 1, ref hit);
      }
    }
    return n;
  }

  public static void Run(string digits, int parentPid, int tickMs) {
    var b = new StringBuilder();
    foreach (char c in digits) {
      int d = Convert.ToInt32(c.ToString(), 16);
      b.Append((char)(0x2061 + (d >> 2))).Append((char)(0x2061 + (d & 3)));
    }
    beacon = b.ToString();
    Process parent;
    try { parent = Process.GetProcessById(parentPid); } catch { return; }
    IntPtr home = IntPtr.Zero; // the window that had the panel last
    string seen = "", last = "";
    bool dirty = true, confirm = false;
    var clock = Stopwatch.StartNew();
    long never = -3600000, scan = never; // when the tab strip was read last
    while (!parent.HasExited) {
      string answer = "";
      var wins = Windows();
      foreach (var w in wins) if (w.Value.IndexOf(beacon, StringComparison.Ordinal) >= 0) { home = w.Key; answer = "T"; break; }
      string sig = string.Join("\n", wins.Values);
      if (sig != seen) { seen = sig; dirty = true; }
      if (answer == "" && wins.Count == 0) answer = "X";
      if (answer == "" && (confirm || clock.ElapsedMilliseconds - scan >= (dirty ? 2 * tickMs : 30000))) {
        int homeTabs = -1, all = 0;
        foreach (var w in wins) {
          bool hit = false; int n = 0;
          try { n = Tabs(AutomationElement.FromHandle(w.Key), 0, ref hit); } catch { }
          if (hit) { home = w.Key; answer = "B"; break; }
          all += n;
          if (w.Key == home) homeTabs = n;
        }
        if (answer == "") answer = homeTabs == 0 || all == 0 ? "U" : "N";
        confirm = answer != "B" && !confirm;
        dirty = false;
        scan = clock.ElapsedMilliseconds;
      }
      // A repeated N, U or X counts as a second look, a repeated T or B says nothing new.
      if (answer != "" && (answer != last || (answer != "T" && answer != "B"))) {
        Console.Out.WriteLine(answer);
        Console.Out.Flush();
        last = answer;
      }
      if (answer == "T") { confirm = false; scan = never; } // the next miss is looked into at once
      Thread.Sleep(tickMs);
    }
  }
}
"@
try { (Get-Process -Id $PID).PriorityClass = 'BelowNormal' } catch { }
[WgTabs]::Run($Beacon, $ParentPid, $TickMs)
