'use strict';
/**
 * @module scripts/lib/desktop-notify
 * @version 0.3.0
 * @plugin devops
 * @description One desktop notification from a background node job — Windows
 *   toast (PowerShell + WinRT, no module needed), macOS `osascript`, Linux
 *   `notify-send`. Best effort: never throws, returns whether it was shown.
 *   The text is passed as data (environment variables / argv), never spliced
 *   into a script, so a repo or branch name cannot inject code.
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

/**
 * Show `{title, body}`.
 * @param {{title:string, body:string}} msg
 * @param {{platform?:string, run?:Function}} [io]
 * @returns {boolean} shown
 */
function notify(msg, io = {}) {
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
  try {
    const { cmd, args, opts } = notifyCommand(msg, io.platform);
    const child = (io.spawn || spawn)(cmd, args, { detached: true, windowsHide: true, stdio: 'ignore', ...opts });
    child.on('error', () => { /* no notifier on this machine */ });
    child.unref();
  } catch { /* best effort */ }
}

module.exports = { notify, notifyDetached, notifyCommand, WIN_TOAST };
