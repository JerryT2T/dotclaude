# dotclaude governor - Windows OS helper (benign, reversible scheduling controls).
# One long-lived Windows PowerShell process per watcher, JSON lines over
# stdin/stdout: {"id":1,"op":"apply","key":"k","level":1,"pids":[{"pid":123,"startMs":...}]}.
# The watcher names a KEY per throttled job; the helper keeps
#   $throttles[key] = @{ pid -> @{ startMs; suspended; capped } }
# and reverts BY KEY. apply() merges pid lists; release(key) resumes+uncaps all
# pids under that key. Reads foreign processes only through the system-wide process
# list and counters (win-sampler.cs: no handle into a game - anti-cheat safe);
# writes only to pids the watcher names. When stdin closes (watcher gone) it
# resumes everything it suspended and lifts every cap, then exits.
# A pid is only ever acted on when its start time still matches (never a null
# identity).
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.Encoding]::UTF8
[Console]::OutputEncoding = New-Object Text.UTF8Encoding $false

Add-Type -TypeDefinition @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class Gov {
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] public static extern IntPtr CreateJobObject(IntPtr a, string name);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] public static extern IntPtr OpenJobObject(uint access, bool inherit, string name);
  [DllImport("kernel32.dll", SetLastError=true)] public static extern bool AssignProcessToJobObject(IntPtr job, IntPtr proc);
  [DllImport("kernel32.dll", SetLastError=true)] public static extern bool IsProcessInJob(IntPtr proc, IntPtr job, out bool result);
  [DllImport("kernel32.dll", SetLastError=true)] public static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll", SetLastError=true)] public static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32.dll", SetLastError=true)] public static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll", SetLastError=true)] public static extern bool DuplicateHandle(IntPtr srcProc, IntPtr src, IntPtr dstProc, out IntPtr dst, uint access, bool inherit, uint options);
  [DllImport("kernel32.dll", SetLastError=true)] public static extern bool SetInformationJobObject(IntPtr job, int cls, ref CpuRate info, int len);
  [DllImport("kernel32.dll", SetLastError=true)] public static extern bool SetPriorityClass(IntPtr h, uint cls);
  [DllImport("kernel32.dll", SetLastError=true)] public static extern uint GetPriorityClass(IntPtr h);
  [DllImport("ntdll.dll")] public static extern int NtSuspendProcess(IntPtr h);
  [DllImport("ntdll.dll")] public static extern int NtResumeProcess(IntPtr h);
  [DllImport("ntdll.dll")] public static extern int NtSetInformationProcess(IntPtr h, int cls, ref int info, int len);
  [StructLayout(LayoutKind.Sequential)] public struct CpuRate { public uint ControlFlags; public uint CpuRateValue; }
  // JSON string escape in C# (fast, culture-independent).
  public static string J(string s) {
    if (s == null) return "null";
    var sb = new StringBuilder(s.Length + 2); sb.Append('"');
    foreach (char c in s) {
      if (c == '"') sb.Append("\\\"");
      else if (c == '\\') sb.Append("\\\\");
      else if (c < 32) sb.Append("\\u").Append(((int)c).ToString("x4"));
      else sb.Append(c);
    }
    sb.Append('"'); return sb.ToString();
  }
}
"@

$PROC_ACCESS = 0x0001 -bor 0x0040 -bor 0x0100 -bor 0x0200 -bor 0x0800 -bor 0x1000
$script:jobs = @{}        # key -> cap job handle
$script:throttles = @{}   # key -> @{ pid(int) -> @{ startMs; suspended; capped } }
$script:yielded = @{}     # pid -> @{ startMs; cls }, lowered by Op-Yield
Add-Type -TypeDefinition ([IO.File]::ReadAllText((Join-Path $PSScriptRoot 'win-sampler.cs')))
$script:sampler = New-Object GovSampler

function Esc([string]$s) { return [Gov]::J($s) }

function StartMs($pid_) {
  try { return ([DateTimeOffset][Diagnostics.Process]::GetProcessById([int]$pid_).StartTime).ToUnixTimeMilliseconds() } catch { return $null }
}
# Never act on a null identity: a pid with no startMs, or whose start no longer matches, is skipped.
function Same($p) {
  if ($null -eq $p.startMs) { return $false }
  $s = StartMs $p.pid
  return ($null -ne $s) -and ([math]::Abs($s - [double]$p.startMs) -lt 2000)
}
function OpenProc($pid_) { [Gov]::OpenProcess($PROC_ACCESS, $false, [int]$pid_) }

# Processes and counters: win-sampler.cs, one object that keeps its queries open.
function Op-Sample($req) {
  return $script:sampler.Sample(($null -eq $req.procs) -or [bool]$req.procs, ($null -eq $req.gpu) -or [bool]$req.gpu, [bool]$req.all)
}

function CapJob($key) {
  if ($script:jobs.ContainsKey($key)) { return $script:jobs[$key] }
  $j = [Gov]::CreateJobObject([IntPtr]::Zero, ("Local\dotclaude-gov-cap-" + $key))
  if ($j -eq [IntPtr]::Zero) { throw "CreateJobObject failed: $([Runtime.InteropServices.Marshal]::GetLastWin32Error())" }
  $script:jobs[$key] = $j; return $j
}
function SetRate($job, [uint32]$flags, [uint32]$rate) {
  $c = New-Object Gov+CpuRate; $c.ControlFlags = $flags; $c.CpuRateValue = $rate
  return [Gov]::SetInformationJobObject($job, 15, [ref]$c, 8)
}

function Op-Apply($a) {
  $key = [string]$a.key
  if (-not $script:throttles.ContainsKey($key)) { $script:throttles[$key] = @{} }
  $entry = $script:throttles[$key]
  $job = CapJob $key
  $rate = [uint32][math]::Max(100, [math]::Min(10000, [int]([double]$a.cpuPct * 100)))
  [void](SetRate $job 5 $rate)   # ENABLE | HARD_CAP
  $pause = ([int]$a.level -ge 2)
  $n = 0
  foreach ($p in $a.pids) {
    if (-not (Same $p)) { continue }
    $id = [int]$p.pid
    if (-not $entry.ContainsKey($id)) { $entry[$id] = @{ startMs = [double]$p.startMs; suspended = $false; capped = $false } }
    $h = OpenProc $id
    if ($h -eq [IntPtr]::Zero) { continue }
    try {
      $in = $false; [void][Gov]::IsProcessInJob($h, $job, [ref]$in)
      if (-not $in) { [void][Gov]::AssignProcessToJobObject($job, $h) }
      if (-not $entry[$id].capped) {
        [void][Gov]::SetPriorityClass($h, 0x4000)       # BELOW_NORMAL
        $io = 0; [void][Gov]::NtSetInformationProcess($h, 33, [ref]$io, 4)  # IO priority very low
        $dup = [IntPtr]::Zero; [void][Gov]::DuplicateHandle([Gov]::GetCurrentProcess(), $job, $h, [ref]$dup, 0, $false, 2)
        $entry[$id].capped = $true
      }
      if ($pause -and -not $entry[$id].suspended) { if ([Gov]::NtSuspendProcess($h) -eq 0) { $entry[$id].suspended = $true } }
      elseif (-not $pause -and $entry[$id].suspended) { if ([Gov]::NtResumeProcess($h) -eq 0) { $entry[$id].suspended = $false } }
      $n++
    } finally { [void][Gov]::CloseHandle($h) }
  }
  return ('{"applied":' + $n + '}')
}

function RevertPid($id, $info) {
  if (-not (Same @{ pid = $id; startMs = $info.startMs })) { return }   # gone or pid reused: never touch it
  $h = OpenProc $id
  if ($h -eq [IntPtr]::Zero) { return }
  try {
    if ($info.suspended) { [void][Gov]::NtResumeProcess($h) }
    [void][Gov]::SetPriorityClass($h, 0x20)            # NORMAL
    $io = 2; [void][Gov]::NtSetInformationProcess($h, 33, [ref]$io, 4)  # IO normal
  } finally { [void][Gov]::CloseHandle($h) }
}

function Op-Release($a) {
  $key = [string]$a.key
  $entry = $null
  if ($script:throttles.ContainsKey($key)) { $entry = $script:throttles[$key] }
  # Reconstruct identities from the caller's pid list too (orphan reversal after a crash: helper has no state).
  foreach ($p in $a.pids) {
    $id = [int]$p.pid
    if ($entry -and $entry.ContainsKey($id)) { continue }
    if ($null -eq $entry) { $entry = @{} }
    $entry[$id] = @{ startMs = [double]$p.startMs; suspended = $true; capped = $true }
  }
  if ($entry) { foreach ($id in @($entry.Keys)) { RevertPid $id $entry[$id] } }
  # Always lift the CPU cap through the job's NAME - after a crash this helper never held the handle.
  # The name survives the old helper because each capped process holds a duplicated handle (Op-Apply).
  $j = [Gov]::OpenJobObject(0x1F001F, $false, ("Local\dotclaude-gov-cap-" + $key))
  if ($j -ne [IntPtr]::Zero) { [void](SetRate $j 0 0); [void][Gov]::CloseHandle($j) }
  if ($script:jobs.ContainsKey($key)) { [void][Gov]::CloseHandle($script:jobs[$key]); $script:jobs.Remove($key) }
  $script:throttles.Remove($key)
  return '{"released":true}'
}

# Below normal priority while an app has CPU priority (children inherit it), and back to normal. Normal and
# above is lowered (headless Chromium runs its GPU process above normal, ahead of the game), a lower class
# a process chose itself stays; only a process at below normal is raised, to the class it had.
function Op-Yield($a) {
  $from = @(0x4000); $to = [uint32]0x20
  if ($a.on) { $from = @(0x20, 0x8000, 0x80); $to = [uint32]0x4000 }   # normal, above normal, high
  $changed = New-Object System.Collections.ArrayList
  foreach ($p in $a.pids) {
    $id = [int]$p.pid
    $back = $to
    if (-not $a.on) { if ($script:yielded.ContainsKey($id)) { $back = [uint32]$script:yielded[$id].cls } elseif ($p.cls) { $back = [uint32]$p.cls }; $script:yielded.Remove($id) }
    if (-not (Same $p)) { continue }
    $h = OpenProc $id
    if ($h -eq [IntPtr]::Zero) { continue }
    try {
      $cls = [int][Gov]::GetPriorityClass($h)
      if ($from -contains $cls -and [Gov]::SetPriorityClass($h, $back)) {
        [void]$changed.Add('{"pid":' + $id + ',"cls":' + $cls + '}')
        if ($a.on) { $script:yielded[$id] = @{ startMs = [double]$p.startMs; cls = $cls } }
      }
    } finally { [void][Gov]::CloseHandle($h) }
  }
  return ('{"changed":[' + ($changed -join ',') + ']}')
}

function Op-Notify($a) {
  try {
    [void][Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]
    $xml = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)
    $tn = $xml.GetElementsByTagName('text')
    [void]$tn.Item(0).AppendChild($xml.CreateTextNode([string]$a.title))
    [void]$tn.Item(1).AppendChild($xml.CreateTextNode([string]$a.text))
    $app = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe'
    [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($app).Show([Windows.UI.Notifications.ToastNotification]::new($xml))
    return '{"shown":true}'
  } catch { return '{"shown":false}' }
}

function Cleanup {
  foreach ($key in @($script:throttles.Keys)) {
    $entry = $script:throttles[$key]
    foreach ($id in @($entry.Keys)) { RevertPid $id $entry[$id] }
    if ($script:jobs.ContainsKey($key)) { [void](SetRate $script:jobs[$key] 0 0); [void][Gov]::CloseHandle($script:jobs[$key]) }
  }
  $script:throttles = @{}; $script:jobs = @{}
  $low = @($script:yielded.Keys | ForEach-Object { @{ pid = $_; startMs = $script:yielded[$_].startMs } })
  if ($low.Count) { [void](Op-Yield @{ on = $false; pids = $low }) }
}

[Console]::Out.WriteLine('{"id":0,"ok":true,"data":{"ready":true,"pid":' + $PID + '}}'); [Console]::Out.Flush()
try {
  while ($true) {
    $line = [Console]::In.ReadLine()
    if ($null -eq $line) { break }
    if (-not $line.Trim()) { continue }
    $id = 0
    try {
      $req = $line | ConvertFrom-Json
      $id = [int]$req.id
      $data = switch ($req.op) {
        'sample'  { Op-Sample $req }
        'apply'   { Op-Apply $req }
        'release' { Op-Release $req }
        'yield'   { Op-Yield $req }
        'notify'  { Op-Notify $req }
        'ping'    { '{"pong":true}' }
        'exit'    { Cleanup; '{"bye":true}' }
        default   { throw "unknown op $($req.op)" }
      }
      [Console]::Out.WriteLine('{"id":' + $id + ',"ok":true,"data":' + $data + '}')
      [Console]::Out.Flush()
      if ($req.op -eq 'exit') { break }
    } catch {
      [Console]::Out.WriteLine('{"id":' + $id + ',"ok":false,"error":' + (Esc $_.Exception.Message) + '}')
      [Console]::Out.Flush()
    }
  }
} finally { Cleanup }
