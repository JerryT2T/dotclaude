'use strict';
/**
 * @module auto-changes
 * @version 0.1.0
 * @plugin devops
 * @description The changes devops makes by itself in files of the person (#1488), and what the person
 *   answered about them in the setup guide (devops-config `autoChanges.<id>`, machine-wide):
 *
 *     yes  made without a word
 *     no   never made
 *     ask  (no answer yet) a change in the person's own ~/.claude/settings.json is made and named once in the
 *          session where it happens; a versioned file of a repo is not touched, the change is only offered
 *
 *   Every change made is written down in ~/.claude/devops-changes.json. `scripts/devops-changes.js`
 *   shows them and takes them back.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { isCloud } = require('./environment');

const CHANGES = Object.freeze({
  permissions: { where: '~/.claude/settings.json', de: 'Erlaubnis, eigene Konzept-Dateien ohne Rückfrage zu schreiben', en: 'permission to write its own concept files without asking' },
  statusline: { where: '~/.claude/settings.json', de: 'Statuszeile, die den Verbrauch aktuell hält', en: 'status line that keeps the usage figures current' },
  thinkingDisplay: { where: '~/.claude/settings.json', de: 'Claudes Texte ungekürzt statt als Zusammenfassung', en: "Claude's texts in full instead of as a summary" },
  gitignore: { where: '.gitignore', de: 'Block für die Laufzeit-Dateien von Claude in der .gitignore (und .claude/rules/devops.md in einem neuen Repo)', en: "block for Claude's runtime files in .gitignore (and .claude/rules/devops.md in a new repo)" },
});
const IDS = Object.freeze(Object.keys(CHANGES));
const LOG_LIMIT = 200;

const logFile = (home) => path.join(home, '.claude', 'devops-changes.json');

/** @returns {'yes'|'no'|'ask'} an unreadable config is no answer */
function answer(id, { home = os.homedir() } = {}) {
  try { return require('./devops-config').load(home, { home }).values.autoChanges[id] || 'ask'; } catch { return 'ask'; }
}

function readLog(home = os.homedir()) {
  try {
    const list = JSON.parse(fs.readFileSync(logFile(home), 'utf8')).changes;
    return Array.isArray(list) ? list : [];
  } catch { return []; }
}

/** Write one made change down. Never throws. */
function record(id, file, { home = os.homedir(), now = new Date() } = {}) {
  try {
    const entry = { id, file: String(file).replace(/\\/g, '/'), at: now.toISOString() };
    const rest = readLog(home).filter((c) => !(c.id === entry.id && c.file === entry.file));
    require('./atomic-write').writeFileAtomic(logFile(home), JSON.stringify({ changes: [...rest, entry].slice(-LOG_LIMIT) }, null, 2) + '\n');
  } catch { /* the change is still found by its content */ }
}

/** The request to name a change that was made without an answer; null when the person decided, or in a container. */
function notice(id, { home = os.homedir(), env = process.env } = {}) {
  if (isCloud(env) || answer(id, { home }) !== 'ask') return null;
  const c = CHANGES[id];
  return [
    '[ss.auto.changes] Show the user this line verbatim in your first reply, once (in their language):',
    `🔧 devops hat in ${c.where} etwas eingetragen: ${c.de}. „devops Änderungen zeigen“ listet alles auf und nimmt es zurück.`,
    `(en: 🔧 devops added something to ${c.where}: ${c.en}. "show devops changes" lists everything and takes it back.)`,
  ].join('\n');
}

/** SessionStart output of a hook script that made a change. */
function announce(id, file, opts = {}) {
  record(id, file, opts);
  const text = notice(id, opts);
  if (text) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: text } }) + '\n');
}

module.exports = { CHANGES, IDS, answer, record, readLog, notice, announce, logFile };
