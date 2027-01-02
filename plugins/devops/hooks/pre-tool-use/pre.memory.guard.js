#!/usr/bin/env node
/**
 * @hook pre.memory.guard
 * @version 0.1.0
 * @event PreToolUse
 * @plugin devops
 * @matcher mcp__memory__memory_write|mcp__memory__memory_append|mcp__memory__memory_str_replace|Edit|Write|MultiEdit
 * @description Holds a write to memory back once when the ADDED text states a rule about how devops behaves (#1481):
 *   it would help in one project only, an issue on the plugin repo reaches every one. The written rule (#1480) has to
 *   stand against the platform's own "save lasting facts to project memory", so the write itself is checked.
 *   Memory: the memory of a Claude Project or account (`mcp__memory__*`) and auto-memory files
 *   (`~/.claude/projects/<slug>/memory/*.md`). Passes: removed text, a bare issue link, a person who asks for memory
 *   in so many words (a coordinator note is no such order), and the identical second try, so a false hit costs one
 *   call. Both are logged in `~/.claude/devops-memory-guard.jsonl` (sign and outcome, no memory text). A project's
 *   coordinator loads no hooks: there only the project instructions ask for it. Fail-open.
 */

require('../lib/plugin-guard');

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const MEMORY_TOOL = /^mcp__memory__memory_(?:write|append|str_replace)$/;
const MEMORY_FILE = /[\\/]projects[\\/][^\\/]+[\\/]memory[\\/][^\\/]+\.md$/i;
/** Input fields that carry no new text. The memory tools' exact field names are not documented here, so every other string counts. */
const NOT_ADDED = /^(?:path|file|file_path|name|title|id|store|scope|old|old_str|old_string|old_text|description)$/i;
const KEY = 'memoryGuardHeld';

/** What of `text` is not in `before`, by line. */
function added(text, before) {
  const had = new Set(String(before || '').split(/\r?\n/).map((l) => l.trim()));
  return String(text || '').split(/\r?\n/).filter((l) => !had.has(l.trim())).join('\n');
}

/** The text a call adds to memory, '' when it is no memory write. */
function addedText(tool, input = {}) {
  if (MEMORY_TOOL.test(tool)) {
    const before = Object.entries(input).filter(([k, v]) => /^old/i.test(k) && typeof v === 'string').map(([, v]) => v).join('\n');
    return Object.entries(input).filter(([k, v]) => typeof v === 'string' && !NOT_ADDED.test(k)).map(([, v]) => added(v, before)).join('\n');
  }
  const file = String(input.file_path || '');
  if (!MEMORY_FILE.test(file)) return '';
  if (tool === 'Write') {
    let before = '';
    try { before = fs.readFileSync(file, 'utf8'); } catch { /* a new file */ }
    return added(input.content, before);
  }
  const edits = Array.isArray(input.edits) ? input.edits : [input];
  return edits.map((e) => added(e.new_string, e.old_string)).join('\n');
}

function log(home, row) {
  try { fs.appendFileSync(path.join(home, '.claude', 'devops-memory-guard.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), ...row })}\n`); } catch { /* measuring only */ }
}

function main(hook, { home = os.homedir(), transcript } = {}) {
  if (!hook) return null;
  const text = addedText(hook.tool_name || '', hook.tool_input);
  if (!text.trim()) return null;
  const { findRules, asksForMemory } = require('../lib/memory-rule');
  const rules = findRules(text);
  if (!rules.length) return null;

  const T = require('../lib/project-thread');
  const C = require('../lib/card-guard');
  const content = transcript !== undefined ? transcript : C.safeReadTranscript(hook.transcript_path, C.TRANSCRIPT_TAIL_BYTES) || '';
  const view = T.turnPrompt(content);
  const words = T.isColleagueOrigin(view.prompt_origin) ? T.citedPersonWords(view.prompt_raw).join('\n') : view.prompt_origin === 'machine' ? '' : view.prompt;
  if (asksForMemory(words)) return null;

  const turnState = require('../lib/turn-state');
  const hash = crypto.createHash('sha256').update(text.trim()).digest('hex').slice(0, 12);
  const held = (turnState.get(hook.session_id, KEY) || '').split(' ').filter(Boolean);
  const row = { session: hook.session_id, tool: hook.tool_name, hash, rules: rules.length };
  if (held.includes(hash)) { log(home, { ...row, outcome: 'repeated' }); return null; }
  try { turnState.set(hook.session_id, KEY, [...held.slice(-19), hash].join(' ')); } catch { return null; } // no state: a retry would be held again
  log(home, { ...row, outcome: 'held' });
  return {
    block: [
      `[memory-guard] This write puts a rule about how devops behaves into memory: "${rules[0].slice(0, 160)}". There it helps in this one project only.`,
      'File it instead: Skill devops:do-learn (it opens an issue on the plugin repo; in the plugin\'s own repo it changes the files), and name the issue link in your reply. No stopgap copy in memory.',
      'Facts about the project stay in memory: write those without the rule. Not a devops rule after all → send the same call again, it passes, and say in one line why.',
    ].join('\n'),
  };
}

if (require.main === module) {
  try { require('../lib/hook-input').runHook(main, { event: 'PreToolUse' }); } catch { /* fail open */ }
}

module.exports = { main, addedText };
