'use strict';
/**
 * @module scripts/lib/human-input
 * @version 0.1.0
 * @plugin devops
 * @description Is a PERSON using this PC, or does a device only make noise?
 *   Windows' idle time (`GetLastInputInfo`) is reset by every HID report, also
 *   by a joystick nobody touches: a HOTAS with noisy sensors kept it below 0.1 s
 *   for a whole night, and the bedtime shutdown never came (2026-12-29).
 *   `listen()` watches for a few seconds and counts only what a person does:
 *   a key, a mouse button, a mouse movement, a cursor that moved since the last
 *   look, a joystick button, or a stick pushed by more than AXIS_USE of its range.
 *   It records no key codes. Windows only.
 */
const { spawnSync } = require('child_process');

/** Share of an axis' range a joystick must move before it counts as used; sensor noise stays far below. */
const AXIS_USE = 0.1;

const SOURCE = `
using System; using System.Runtime.InteropServices; using System.Windows.Forms;
public class DcHuman : NativeWindow {
  [StructLayout(LayoutKind.Sequential)] struct RID { public ushort page, usage; public uint flags; public IntPtr hwnd; }
  [StructLayout(LayoutKind.Sequential)] struct HDR { public uint type, size; public IntPtr dev, wp; }
  [StructLayout(LayoutKind.Sequential)] struct PT { public int x, y; }
  [StructLayout(LayoutKind.Sequential)] struct JOY { public int size, flags, x, y, z, r, u, v, buttons, number, pov, r1, r2; }
  [DllImport("user32.dll")] static extern bool RegisterRawInputDevices(RID[] r, uint n, uint size);
  [DllImport("user32.dll")] static extern uint GetRawInputData(IntPtr h, uint cmd, IntPtr data, ref uint size, uint hdr);
  [DllImport("user32.dll")] static extern bool GetCursorPos(out PT p);
  [DllImport("winmm.dll")] static extern int joyGetPosEx(int id, ref JOY j);
  string found = "";
  protected override void WndProc(ref Message m) {
    if (m.Msg == 0xFF) {
      uint hs = (uint)Marshal.SizeOf(typeof(HDR)), size = 0;
      GetRawInputData(m.LParam, 0x10000003, IntPtr.Zero, ref size, hs);
      IntPtr b = Marshal.AllocHGlobal((int)size + 64);
      try {
        if (GetRawInputData(m.LParam, 0x10000003, b, ref size, hs) == size) {
          int o = (int)hs;
          if (Marshal.ReadInt32(b, 0) == 1) found = "keyboard";
          else if (Marshal.ReadInt32(b, o + 4) != 0 || Marshal.ReadInt32(b, o + 12) != 0 || Marshal.ReadInt32(b, o + 16) != 0) found = "mouse";
        }
      } finally { Marshal.FreeHGlobal(b); }
    }
    base.WndProc(ref m);
  }
  static bool Read(int id, out JOY j) { j = new JOY(); j.size = Marshal.SizeOf(typeof(JOY)); j.flags = 0xFF; return joyGetPosEx(id, ref j) == 0; }
  static bool Far(int a, int b, int limit) { return Math.Abs(a - b) > limit; }
  static bool Differs(JOY a, JOY b) { return a.x != b.x || a.y != b.y || a.z != b.z || a.r != b.r || a.u != b.u || a.v != b.v || a.buttons != b.buttons || a.pov != b.pov; }
  public static string Run(int ms, int limit) {
    var w = new DcHuman(); w.CreateHandle(new CreateParams());
    var r = new RID[2];
    for (int i = 0; i < 2; i++) { r[i].page = 1; r[i].usage = (ushort)(i == 0 ? 2 : 6); r[i].flags = 0x100; r[i].hwnd = w.Handle; }
    if (!RegisterRawInputDevices(r, 2, (uint)Marshal.SizeOf(typeof(RID)))) return "error";
    PT p; bool cursor = GetCursorPos(out p);
    // winmm answers with placeholder values until a stick's first report: the first change is the baseline.
    var first = new JOY[16]; var has = new bool[16]; var real = new bool[16];
    for (int i = 0; i < 16; i++) has[i] = Read(i, out first[i]);
    var clock = System.Diagnostics.Stopwatch.StartNew();
    while (clock.ElapsedMilliseconds < ms && w.found == "") {
      Application.DoEvents();
      // Raw input can stay silent while an elevated window has the focus; the cursor position does not.
      PT q; if (cursor && GetCursorPos(out q) && (q.x != p.x || q.y != p.y)) w.found = "mouse";
      for (int i = 0; i < 16; i++) {
        JOY j; if (!has[i] || !Read(i, out j)) continue; var f = first[i];
        if (!real[i]) { if (Differs(j, f)) { first[i] = j; real[i] = true; } continue; }
        if (j.buttons != f.buttons || j.pov != f.pov || Far(j.x, f.x, limit) || Far(j.y, f.y, limit) || Far(j.z, f.z, limit)
          || Far(j.r, f.r, limit) || Far(j.u, f.u, limit) || Far(j.v, f.v, limit)) w.found = "joystick";
      }
      System.Threading.Thread.Sleep(50);
    }
    w.DestroyHandle();
    return (w.found == "" ? "none" : w.found) + " " + (cursor ? p.x + "," + p.y : "-");
  }
}`;

function script(ms) {
  return [
    "$ErrorActionPreference = 'Stop'",
    `Add-Type -ReferencedAssemblies System.Windows.Forms -TypeDefinition @'${SOURCE}\n'@`,
    `[Console]::Out.Write([DcHuman]::Run(${Math.round(ms)}, ${Math.round(65535 * AXIS_USE)}))`,
  ].join('\n');
}

/**
 * What one listening window says. Pure.
 * @param {string} out — "<none|keyboard|mouse|joystick> <x,y|->"
 * @param {string} [lastCursor] — the cursor of the previous window: moved in between → a person
 * @returns {{ by: string, cursor: string } | null} by '' = nobody; null = unreadable
 */
function parse(out, lastCursor = '') {
  const m = /^(none|keyboard|mouse|joystick) (-?\d+,-?\d+|-)$/.exec(String(out || '').trim());
  if (!m) return null;
  const cursor = m[2] === '-' ? '' : m[2];
  if (m[1] !== 'none') return { by: m[1], cursor };
  return { by: lastCursor && cursor && cursor !== lastCursor ? 'mouse' : '', cursor };
}

/** Listen for up to `ms` (ends at the first human input). null when it cannot be told. */
function listen(ms, lastCursor = '') {
  if (process.platform !== 'win32') return null;
  try {
    const home = require('os').homedir();
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script(ms), 'utf16le').toString('base64')],
      { encoding: 'utf8', timeout: ms + 30_000, windowsHide: true, cwd: home && !home.startsWith('\\\\') ? home : require('os').tmpdir() });
    return r.status === 0 ? parse(r.stdout, lastCursor) : null;
  } catch {
    return null;
  }
}

module.exports = { listen, parse, AXIS_USE };
