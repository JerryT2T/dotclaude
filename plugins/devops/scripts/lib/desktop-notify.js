'use strict';
/**
 * @module scripts/lib/desktop-notify
 * @version 0.4.0
 * @plugin devops
 * @description One desktop notification from a background node job — Windows
 *   toast (PowerShell + WinRT, no module needed), macOS `osascript`, Linux
 *   `notify-send`. Best effort: never throws, returns whether it was shown.
 *   The text is passed as data (environment variables / argv), never spliced
 *   into a script, so a repo or branch name cannot inject code.
 *   While an app has priority (a game) the notice waits and comes once it is over
 *   (governor/held-notices.js, #1489). `urgent: true` comes at once: a shutdown that
 *   is about to happen, a step the person has to take now.
 */

const { spawn, spawnSync } = require('child_process');
const { mark, NAMED } = require('../../hooks/lib/devops-mark');

const TIMEOUT = 15_000;

/** The PowerShell toast script; title and body come from $env. */
const WIN_TOAST = [
  '[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null',
  '[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] > $null',
  '$t = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)',
  '$n = $t.GetElementsByTagName("text")',
  '$n.Item(0).AppendChild($t.CreateTextNode($env:DEVOPS_NOTIFY_TITLE)) > $null',
  '$n.Item(1).AppendChild($t.CreateTextNode($env:DEVOPS_NOTIFY_BODY)) > $null',
  // PowerShell's own AppUserModelID — always registered, so the toast shows without an installer.
  '$app = "{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe"',
  '[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($app).Show([Windows.UI.Notifications.ToastNotification]::new($t))',
].join('; ');

function clip(s, n) {
  const v = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  return v.length > n ? `${v.slice(0, n - 1)}…` : v;
}

/** The process that shows `{title, body}`: the text is data (env or argv), never part of a script. */
function notifyCommand(msg, platform = process.platform) {
  const body = clip(msg && msg.body, 240);
  // Windows names PowerShell as the sender, so the title says who it really is.
  const plain = clip(msg && msg.title, 72) || 'devops';
  const title = NAMED.test(body) ? plain : mark(plain);
  if (platform === 'win32') {
    return {
      cmd: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', WIN_TOAST],
      opts: { env: { ...process.env, DEVOPS_NOTIFY_TITLE: title, DEVOPS_NOTIFY_BODY: body } },
    };
  }
  if (platform === 'darwin') {
    return { cmd: 'osascript', args: ['-e', 'on run argv', '-e', 'display notification (item 2 of argv) with title (item 1 of argv)', '-e', 'end run', title, body], opts: {} };
  }
  return { cmd: 'notify-send', args: ['--app-name=devops', title, body], opts: {} };
}

/** `io.governor`: the governor's paths (tests); a test run without them never reads the developer's own state. */
function governorPaths(io) {
  if (io.governor) return io.governor;
  return process.env.VITEST ? null : require('../governor/config').paths();
}

function held(msg, io) {
  try {
    const p = governorPaths(io);
    return Boolean(p) && require('../governor/held-notices').hold(p, msg, io.hold);
  } catch { return false; }
}

/** A notice that may still wait has become pointless (the next backup went through). */
function dismiss(key, io = {}) {
  try {
    const p = governorPaths(io);
    if (p) require('../governor/held-notices').drop(p, key);
  } catch { /* it is shown once more */ }
}

/**
 * Show `{title, body}`, or keep it until the app with priority is done.
 * @param {{title:string, body:string, key?:string, urgent?:boolean, maxAgeMs?:number}} msg `key` (default: the
 *   title): a later notice with it replaces a waiting one
 * @param {{platform?:string, run?:Function, governor?:object}} [io]
 * @returns {boolean} shown, or sure to be shown later
 */
function notify(msg, io = {}) {
  if (held(msg, io)) return true;
  const run = io.run || ((cmd, args, opts) => spawnSync(cmd, args, { timeout: TIMEOUT, windowsHide: true, stdio: 'ignore', ...opts }));
  try {
    const { cmd, args, opts } = notifyCommand(msg, io.platform);
    const r = run(cmd, args, opts);
    return !!r && r.status === 0;
  } catch {
    return false;
  }
}

/** The same without waiting, for a hook: nobody learns whether it was shown. */
function notifyDetached(msg, io = {}) {
  if (held(msg, io)) return;
  try {
    const { cmd, args, opts } = notifyCommand(msg, io.platform);
    const child = (io.spawn || spawn)(cmd, args, { detached: true, windowsHide: true, stdio: 'ignore', ...opts });
    child.on('error', () => { /* no notifier on this machine */ });
    child.unref();
  } catch { /* best effort */ }
}

module.exports = { notify, notifyDetached, dismiss, notifyCommand, WIN_TOAST };
