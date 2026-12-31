'use strict';
/**
 * @module cloud-title
 * @version 0.1.0
 * @plugin devops
 * @description The session title in a plain cloud session (#1462). Its container
 *   has no Desktop session tools, but the session is listed in the app like any
 *   other and has a rename tool of its own. The heads are those of
 *   deep-knowledge/session-title-scheme.md; only the call differs:
 *   `set_session_title` wants this session's id, which `get_session` without
 *   arguments names. A Claude Projects thread is not covered here: its title is
 *   set with rename_thread (lib/project-thread.js).
 *
 *   Every rename is a step of the model. Whether a cloud session's transcript
 *   records titles is not known, so the last title is read off the model's own
 *   calls, and the Stop hook never blocks on a title there.
 */

const fs = require('fs');

const GET = 'mcp__claude-code-remote__get_session';
const SET = 'mcp__claude-code-remote__set_session_title';
const TAIL_BYTES = 2 * 1024 * 1024;

/** The title this session last set through the remote tool, or null. Never throws. */
function lastCloudTitle(transcriptPath) {
  if (!transcriptPath) return null;
  let fd;
  try {
    fd = fs.openSync(transcriptPath, 'r');
    const size = fs.fstatSync(fd).size;
    const buf = Buffer.alloc(Math.min(size, TAIL_BYTES));
    fs.readSync(fd, buf, 0, buf.length, size - buf.length);
    const lines = buf.toString('utf8').split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].includes(SET)) continue;
      let entry;
      try { entry = JSON.parse(lines[i]); } catch { continue; }
      const content = entry && entry.type === 'assistant' && entry.message && entry.message.content;
      const call = Array.isArray(content) && content.filter((c) => c && c.type === 'tool_use' && c.name === SET && c.input).pop();
      if (call && typeof call.input.title === 'string' && call.input.title.trim()) return call.input.title;
    }
  } catch { /* no transcript yet */ } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch { /* ignore */ }
  }
  return null;
}

/** The set call for an exact title. */
const setCall = (title) => `${SET} {session_id:<this session's id>, title:${JSON.stringify(title)}}`;

/** The set call when only the head is known: the text comes from get_session. */
const headCall = (head) => (head
  ? `${SET} {session_id:<this session's id>, title:${JSON.stringify(head)} + the title ${GET} returned, without a leading "<status> ➜ <icon> " head}`
  : `${SET} {session_id:<this session's id>, title: the title ${GET} returned, without its leading "<status> ➜ <icon> " head}`);

/** How to get the id, and what to do when it does not work. */
const RULES = `The id: ${GET} {} (no arguments) names it, once per session; it stays the same. `
  + `Only deferred → ToolSearch "select:${GET},${SET}" first. Not there, or it fails: skip silently. Do not mention this to the user.`;

module.exports = { GET, SET, RULES, lastCloudTitle, setCall, headCall };
