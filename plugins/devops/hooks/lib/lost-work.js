/**
 * @module lost-work
 * @version 0.1.1
 * @description What a reboot took from a session (#1472): its last completion
 *   card promised to report back on background work (`pending`), then the
 *   computer went down and the work with it. Nothing ever took that promise
 *   back, so the user read the title as "Claude stopped although it worked".
 *   Work that reported back between that card and the reboot is not lost; work
 *   started after the card does not count, the card never named it.
 *   Read from the transcript's tail; `ss.lost.work` hands it to the resumed
 *   session.
 */

const fs = require('fs');
const os = require('os');

const TAIL_BYTES = 1024 * 1024;
const MAX_NAMES = 5;
const ENDED_RE = /<task-id>\s*([\w-]+)\s*<\/task-id>/g;
/** A background start as its tool result words it: shell command, subagent. */
const STARTED_RE = /(?:running in background with ID: |agentId: )([\w-]+)/g;
const OUTPUT_RE = /Output is being written to: ([^\r\n"]+?\.output)\b/g;

/** Start of this boot in ms. */
function bootTime(now = Date.now()) {
  return now - os.uptime() * 1000;
}

function tail(file) {
  const size = fs.statSync(file).size;
  const len = Math.min(size, TAIL_BYTES);
  const buf = Buffer.alloc(len);
  const fd = fs.openSync(file, 'r');
  try { fs.readSync(fd, buf, 0, len, size - len); } finally { fs.closeSync(fd); }
  return buf.toString('utf8');
}

/** The `pending` names of a card call; the field may arrive as a JSON string. */
function pendingNames(input) {
  let p = input && input.pending;
  if (typeof p === 'string') try { p = JSON.parse(p); } catch { p = [p]; }
  if (!Array.isArray(p)) return [];
  return p.map((x) => (typeof x === 'string' ? x : [x && x.name, x && x.doing].filter(Boolean).join(': ')))
    .map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean).slice(0, MAX_NAMES);
}

/**
 * The background work a reboot ended, or null: no card with `pending` at the end,
 * or the session already answered in this boot.
 * @param {string} transcript path of the session's JSONL
 * @param {{ bootMs?: number }} [o]
 * @returns {{ names: string[], at: number, outputs: string[], ended: number }|null} `ended`: how many tasks reported back after the card
 */
function lostWork(transcript, { bootMs = bootTime() } = {}) {
  let text;
  try { text = tail(transcript); } catch { return null; }
  if (!text.includes('render_completion_card')) return null;
  let card = null;
  let last = 0;
  let outputs = [];
  const ended = new Set(); // tasks that reported back after the card
  const later = new Set(); // tasks started after the card
  for (const line of text.split('\n')) {
    if (card) for (const m of line.matchAll(STARTED_RE)) later.add(m[1]);
    if (card && line.includes('<task-notification>')) for (const m of line.matchAll(ENDED_RE)) if (!later.has(m[1])) ended.add(m[1]);
    if (line.includes('Output is being written to: ')) {
      try { for (const m of JSON.stringify(JSON.parse(line).message || '').matchAll(OUTPUT_RE)) outputs.push(JSON.parse(`"${m[1]}"`)); } catch { /* cut or foreign line */ }
    }
    if (!line.includes('"assistant"')) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (e.type !== 'assistant' || e.isSidechain) continue;
    const at = Date.parse(e.timestamp);
    if (Number.isFinite(at)) last = Math.max(last, at);
    for (const b of (e.message && Array.isArray(e.message.content) ? e.message.content : [])) {
      if (b && b.type === 'tool_use' && /__render_completion_card$/.test(String(b.name))) {
        card = { names: pendingNames(b.input), at };
        ended.clear();
        later.clear();
      }
    }
  }
  if (!card || !card.names.length || !last || last >= bootMs || ended.size >= card.names.length) return null;
  outputs = [...new Set(outputs)].slice(-MAX_NAMES);
  return { names: card.names, at: last, outputs, ended: ended.size };
}

module.exports = { lostWork, bootTime };
