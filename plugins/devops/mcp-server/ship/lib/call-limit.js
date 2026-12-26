/**
 * @module ship/lib/call-limit
 * @description Ship steps that outlast the tool-call limit of a cloud container.
 *
 *   claude.ai cloud containers set MCP_TOOL_TIMEOUT=60000: Claude Code drops a tool call after 60 s,
 *   while the ship step goes on in its child process and its result reaches nobody (2026-12-26, the
 *   ship of 0.460.0). Here a call answers shortly before that limit with `needs: "still-running"`, and
 *   the next call of the same tool in the same repo joins the running step instead of starting a second one.
 *
 *   On the person's computer callLimitMs() is null and every call waits for its result, as before.
 */

/** A result nobody fetched is dropped after this time; the ship checkpoint still names the step. */
const KEEP_RESULT_MS = 30 * 60_000;

/** How long one call may wait, or null for "until the step is done". */
export function callLimitMs(env = process.env) {
  if (env.CLAUDE_CODE_REMOTE !== "true") return null;
  const limit = Number(env.MCP_TOOL_TIMEOUT);
  if (!Number.isFinite(limit) || limit <= 0) return null;
  return Math.max(1, limit - Math.min(10_000, limit / 5));
}

/** @type {Map<string, { params: string, startedAt: number, finishedAt: number|null, step: string|null, promise: Promise<object> }>} */
const steps = new Map();

function stillRunning(name, entry, now, sameParams) {
  const body = {
    ok: false, success: false, stage: "running", needs: "still-running",
    detail: { tool: name, runningForSec: Math.round((now - entry.startedAt) / 1000), step: entry.step },
    resume: `The step goes on in the background; a cloud container cuts a tool call off after a minute. Call ${name} again right away with the same params: ` +
      "it waits for this run and returns its result, it never starts a second one. Until then no other ship tool, no commit, push or merge, and do not end the turn.",
  };
  if (!sameParams) body.detail.note = "This call's params differ from the running step's and were not used.";
  return { content: [{ type: "text", text: JSON.stringify(body, null, 2) }] };
}

/**
 * Run a ship step, or join the one that is running for this tool and repo.
 * @param {string} name tool name
 * @param {object} params the call's params (`cwd` tells the repos apart)
 * @param {(onProgress: (msg: string) => void) => Promise<object>} start starts the step, never rejects
 * @param {{ limitMs: number, signal?: AbortSignal, now?: () => number }} o
 */
export async function runWithinLimit(name, params, start, { limitMs, signal, now = Date.now }) {
  const key = `${name}\n${(params && params.cwd) || ""}`;
  const given = JSON.stringify(params || {});
  let entry = steps.get(key);
  if (entry && entry.finishedAt !== null && now() - entry.finishedAt > KEEP_RESULT_MS) entry = undefined;
  if (!entry) {
    const fresh = { params: given, startedAt: now(), finishedAt: null, step: null, promise: null };
    fresh.promise = start((msg) => { fresh.step = msg; }).finally(() => { fresh.finishedAt = now(); });
    steps.set(key, fresh);
    entry = fresh;
  }
  const same = entry.params === given;
  let timer;
  const result = await Promise.race([
    entry.promise,
    new Promise((resolve) => { timer = setTimeout(resolve, limitMs, null); }),
  ]);
  clearTimeout(timer);
  if (!result) return stillRunning(name, entry, now(), same);
  // A call the client gave up on delivers nothing: its result stays for the next one.
  if (!(signal && signal.aborted) && steps.get(key) === entry) steps.delete(key);
  if (same) return result;
  return {
    ...result,
    content: [...result.content, { type: "text", text: `This is the result of the ${name} call that was already running. The params of this call differ and were not used: call again if they still matter.` }],
  };
}
