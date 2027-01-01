#!/usr/bin/env node
/**
 * @hook pre.agent.announce
 * @version 0.6.0
 * @event PreToolUse
 * @plugin devops
 * @matcher Agent
 * @description Makes every Agent spawn visible to the user: resolves the
 *   agent's effective model and effort (frontmatter, invocation override,
 *   `inherit` → the session's own model) and hands Claude the agent card
 *   (lib/agent-card.js) to show verbatim — the same template for one agent
 *   or ten. Agents launched in one assistant message share one card: each
 *   tool_use is written to the transcript before its hook runs, so every hook
 *   reads the message's earlier Agent calls and the batch's last card lists
 *   them all. (Before 0.2.0 a one-line announcement; parallel launches then
 *   got summarised in prose instead.) The delegation policy asked for this line
 *   in prose only, and the Quiet output style ("never narrate") swallowed it;
 *   the "show the user … verbatim" marker is the one relay Quiet honours.
 *
 *   Models stay aliases (`opus`, `sonnet`, `fable`): the harness resolves an
 *   alias to the newest model of that family, so no version is pinned here.
 *   Only an inherited model is shown with its version, read from the session
 *   transcript, because that is the one the user did not choose per agent.
 *
 *   Silent inside a subagent (its context is not the user's chat) and for a
 *   spawn pre.strict.agent-gate or pre.agent.model is about to refuse — the
 *   retry announces.
 *   In a cloud thread there is no card: plain text reaches nobody there, so the
 *   first launch of a message asks for one line on the progress checklist.
 *   Never blocks: every failure path exits 0 silently.
 */

require('../lib/plugin-guard');

const fs = require('fs');
const os = require('os');
const path = require('path');

const { renderAgentCard } = require('../lib/agent-card');

const AGENTS_DIR = path.resolve(__dirname, '..', '..', 'agents');
const TRANSCRIPT_TAIL_BYTES = 256 * 1024;

/** Frontmatter `model` / `effort` of an agent markdown file, or null. */
function readFrontmatter(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return null; }
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!m) return null;
  const field = (name) => {
    const f = m[1].match(new RegExp(`^${name}:\\s*(\\S+)\\s*$`, 'm'));
    return f ? f[1].replace(/^["']|["']$/g, '') : null;
  };
  return { model: field('model'), effort: field('effort') };
}

/**
 * Where an agent type is defined: devops plugin agents by `devops:<name>`,
 * plain names in the project's and the user's `.claude/agents/`, then the
 * devops plugin itself. Other plugins' agents and built-ins return null.
 */
function findAgentFile(subagentType, cwd) {
  const type = String(subagentType || '');
  const colon = type.indexOf(':');
  if (colon !== -1) {
    if (type.slice(0, colon) !== 'devops') return null;
    return path.join(AGENTS_DIR, `${type.slice(colon + 1)}.md`);
  }
  const candidates = [
    path.join(cwd, '.claude', 'agents', `${type}.md`),
    path.join(os.homedir(), '.claude', 'agents', `${type}.md`),
    path.join(AGENTS_DIR, `${type}.md`),
  ];
  return candidates.find(f => fs.existsSync(f)) || null;
}

/** `claude-opus-5-5` → `opus 5.5`; anything unrecognised passes through. */
function friendlyModel(id) {
  const m = String(id || '').match(/^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?/);
  if (!m) return id;
  return m[3] ? `${m[1]} ${m[2]}.${m[3]}` : `${m[1]} ${m[2]}`;
}

/** The session's current model id: the hook payload's `model` (Claude Code 2.1.345+), else the transcript tail, or null. */
function sessionModel(transcriptPath, hookModel) {
  if (typeof hookModel === 'string' && /^claude-/.test(hookModel)) return hookModel;
  if (!transcriptPath) return null;
  let fd;
  try {
    fd = fs.openSync(transcriptPath, 'r');
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, TRANSCRIPT_TAIL_BYTES);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    const hits = buf.toString('utf8').match(/"model":"(claude-[^"]+)"/g);
    if (!hits) return null;
    return hits[hits.length - 1].slice('"model":"'.length, -1);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch {}
  }
}

/** The model named at the spawn, or the one pre.agent.model fills in when it would inherit the session's; null otherwise. */
function chosenModel(input, frontmatterModel) {
  if (typeof input.model === 'string' && input.model) return input.model;
  try { return require('../lib/agent-model-gate').filledModel(input, frontmatterModel || null); } catch { return null; }
}

/**
 * The effective `model · effort` of a spawn. An invocation override shows as
 * `default → override`, for the model and for the effort alike.
 */
function resolve(input, cwd, transcriptPath, hookModel) {
  const file = findAgentFile(input.subagent_type || 'general-purpose', cwd);
  const fm = (file && readFrontmatter(file)) || {};
  const base = fm.model || 'inherit';
  const override = chosenModel(input, fm.model);

  const inheritedLabel = () => {
    const id = sessionModel(transcriptPath, hookModel);
    return id ? `${friendlyModel(id)} (session)` : 'session model';
  };
  const label = (m) => (m === 'inherit' ? inheritedLabel() : m);

  let model = label(base);
  if (override && override !== base) model = `${model} → ${override}`;

  let effort = fm.effort || null;
  if (!effort) effort = base === 'inherit' || !file ? 'session effort' : 'default effort';
  const effortOverride = typeof input.effort === 'string' && input.effort ? input.effort : null;
  if (effortOverride && effortOverride !== fm.effort) effort = fm.effort ? `${fm.effort} → ${effortOverride}` : effortOverride;
  return { model, effort };
}

/**
 * The raw effective model of a spawn (invocation override, else frontmatter,
 * else the session's model id; `inherit` when that is unknown) - one token,
 * no spaces, for the audit marker.
 */
function effectiveModel(input, cwd, transcriptPath, hookModel) {
  const file = findAgentFile(input.subagent_type || 'general-purpose', cwd);
  const fm = (file && readFrontmatter(file)) || {};
  const override = chosenModel(input, fm.model);
  if (override) return override;
  if (fm.model && fm.model !== 'inherit') return fm.model;
  return sessionModel(transcriptPath, hookModel) || 'inherit';
}

/**
 * Parseable one-liner for the plugin audit (mining.js reads it from the
 * transcript's hook context): `[agent-model] id=<tool_use_id> type=<t> model=<m>`.
 * Null without a tool_use_id - nothing to join the spawn on.
 */
function modelMarker(input, cwd, transcriptPath, toolUseId, hookModel) {
  if (!toolUseId) return null;
  const type = String(input.subagent_type || 'general-purpose').replace(/\s+/g, '_');
  const model = effectiveModel(input, cwd, transcriptPath, hookModel).replace(/\s+/g, '_');
  return `[agent-model] id=${toolUseId} type=${type} model=${model} (audit marker - do not show)`;
}

function buildLine(input, cwd, transcriptPath, hookModel) {
  const type = input.subagent_type || 'general-purpose';
  const { model, effort } = resolve(input, cwd, transcriptPath, hookModel);
  const mode = input.run_in_background === false ? 'foreground' : 'background';
  const desc = String(input.description || '').replace(/\s+/g, ' ').trim();
  return `→ Agent ${type} · ${model} · ${effort} · ${mode}${desc ? ` — ${desc}` : ''}`;
}

/**
 * The Agent inputs launched in the same assistant message as this spawn, in
 * order, up to and including it. Parallel tool_uses of one message are
 * separate transcript lines sharing `message.id`, each written before its
 * PreToolUse hook runs. Falls back to `[input]` when the transcript cannot
 * place this spawn.
 */
function batchInputs(input, transcriptPath, toolUseId) {
  if (!transcriptPath) return [input];
  let text;
  let fd;
  try {
    fd = fs.openSync(transcriptPath, 'r');
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, TRANSCRIPT_TAIL_BYTES);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    text = buf.toString('utf8');
  } catch {
    return [input];
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch {}
  }

  const calls = []; // { msgId, id, input }
  for (const line of text.split('\n')) {
    if (!line.includes('"Agent"')) continue;
    let j;
    try { j = JSON.parse(line); } catch { continue; }
    if (j.type !== 'assistant' || j.isSidechain || !Array.isArray(j.message?.content)) continue;
    for (const c of j.message.content) {
      if (c.type === 'tool_use' && c.name === 'Agent') calls.push({ msgId: j.message.id, id: c.id, input: c.input || {} });
    }
  }
  const same = (c) => c.input.prompt === input.prompt && c.input.description === input.description;
  let at = toolUseId ? calls.findIndex(c => c.id === toolUseId) : -1;
  if (at === -1) for (let i = calls.length - 1; i >= 0; i--) if (same(calls[i])) { at = i; break; }
  if (at === -1 || !calls[at].msgId) return [input];
  const msgId = calls[at].msgId;
  return calls.slice(0, at + 1).filter(c => c.msgId === msgId).map(c => c.input);
}

/** The agent card for this spawn and the ones launched with it. */
function buildCard(input, cwd, transcriptPath, toolUseId, lang, hookModel) {
  const agents = batchInputs(input, transcriptPath, toolUseId).map((inp) => {
    const { model, effort } = resolve(inp, cwd, transcriptPath, hookModel);
    return {
      type: inp.subagent_type || 'general-purpose',
      description: inp.description,
      model,
      effort,
      mode: inp.run_in_background === false ? 'foreground' : 'background',
    };
  });
  return renderAgentCard({ kind: 'start', agents, lang });
}

// Without a session id getLocale would fall back to ANY session's newest file.
function sessionLang(sessionId) {
  if (!sessionId) return 'en';
  try { return require('../lib/locale').getLocale(sessionId); } catch { return 'en'; }
}

/** True when pre.strict.agent-gate will refuse this spawn. */
function strictWillBlock(cwd, prompt) {
  try {
    const S = require('../lib/strict-state');
    const ev = S.evaluate(cwd, { inherit: true });
    return !!ev.active && !S.hasContract(prompt);
  } catch {
    return false;
  }
}

/** True when pre.agent.model refuses this spawn (a Fable session; it runs in parallel). */
function modelGateWillRefuse(input, cwd, transcriptPath, hookModel) {
  try {
    const file = findAgentFile(input.subagent_type || 'general-purpose', cwd);
    const fm = (file && readFrontmatter(file)) || {};
    const text = require('../lib/agent-card-relay').readTail(transcriptPath);
    return require('../lib/agent-model-gate').wouldRefuse(input, fm.model || null, text, hookModel);
  } catch {
    return false;
  }
}

/** True when pre.agent.apicredit refuses this spawn (api-credit first, #1013). */
function apiCreditWillRefuse(input, cwd, transcriptPath, toolUseId) {
  try {
    const G = require('../lib/agent-apicredit-gate');
    const text = require('../lib/agent-card-relay').readTail(transcriptPath);
    return G.wouldRefuse(input, text, toolUseId, { cwd });
  } catch {
    return false;
  }
}

/** True when pre.ship.delegate refuses this spawn (a bare ship spawn, or a delegated ship below the threshold). */
function shipDelegateWillRefuse(prompt, transcriptPath) {
  try {
    const D = require('../lib/ship-delegate');
    if (D.bareShipSpawn(prompt)) return true;
    if (!D.mentionsShip(prompt)) return false;
    const tokens = require('../lib/context-size').currentContextTokens(transcriptPath);
    return D.delegatedSpawnTooSmall({ prompt, tokens });
  } catch {
    return false;
  }
}

/**
 * Does this model return mid-turn text as progress updates (lib/agent-card-relay.js)?
 * Never when the session opted out (CLAUDE_CODE_THINKING_DISPLAY_UPDATES=0).
 */
function progressUpdatesModel(model, env = process.env) {
  const relay = require('../lib/agent-card-relay');
  return typeof model === 'string' && !relay.updatesOptedOut(env) && relay.PROGRESS_UPDATE_MODELS.test(model);
}

/**
 * Progress updates for this session: a narration block in the transcript is
 * proof and outranks the opt-out env (lib/agent-card-relay.js
 * `narrationSeen`); without one, the model and the env decide.
 */
function progressUpdatesSession(transcriptPath, env = process.env, sessionId = null) {
  try {
    const relay = require('../lib/agent-card-relay');
    if (relay.narrationSticky(relay.readTail(transcriptPath), sessionId)) return true;
  } catch { /* fall back to the model */ }
  return progressUpdatesModel(sessionModel(transcriptPath), env);
}

/**
 * The instruction around the card. On a progress-update model, text written
 * between tool calls reaches the user only as a rephrased summary, so "the
 * next text you write" cannot carry the card verbatim — it goes into the
 * final text of the turn instead (stop.agent.relay checks that once).
 */
function announceText(card, progressUpdates) {
  if (progressUpdates) {
    return (
      'Agent card — show the user this card verbatim in the FINAL text of the turn (after your last ' +
      'tool call), also under the Quiet output style: on this model, text written between tool calls ' +
      'reaches the user only as a rephrased progress summary, so a card written before your next tool ' +
      'call does not arrive verbatim. When the turn ends with the completion card, its pending field ' +
      'names the agents instead. Agents launched in one message each hand you a card that grows by one ' +
      'row: show only the LAST card of the message. This card never ends a work turn: end it with ' +
      'render_completion_card, whose pending field names these agents and replaces this card:\n' +
      card
    );
  }
  return (
    'Agent card — show the user this card verbatim in the next text you write (before your next ' +
    'tool call if you would otherwise stay silent), also under the Quiet output style. Agents ' +
    'launched in one message each hand you a card that grows by one row: show only the LAST ' +
    'card of the message — it lists them all; never a prose summary in its place. Until it is shown, ' +
    'your next tool call is held back once (pre.agent.relay). This card never ends a work turn: end it ' +
    'with render_completion_card, whose pending field names these agents:\n' +
    card
  );
}

const THREAD_AGENTS_LINE = '[agents] Cloud thread: no agent card and no reply about this launch. Name the running agents in one line ' +
  'on the progress checklist (mcp__hearthbot__update_progress_checklist).';

function main() {
  let inputData = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', d => { inputData += d; });
  process.stdin.on('end', () => {
    try {
      let hook;
      try { hook = JSON.parse(inputData); } catch { process.exit(0); }
      if (hook.tool_name && hook.tool_name !== 'Agent') process.exit(0);
      if (hook.agent_id) process.exit(0);

      const input = hook.tool_input || {};
      const cwd = hook.cwd || process.cwd();
      const prompt = typeof input.prompt === 'string' ? input.prompt : '';
      if (strictWillBlock(cwd, prompt)) process.exit(0);
      if (modelGateWillRefuse(input, cwd, hook.transcript_path, hook.model)) process.exit(0);
      if (shipDelegateWillRefuse(prompt, hook.transcript_path)) process.exit(0);
      if (apiCreditWillRefuse(input, cwd, hook.transcript_path, hook.tool_use_id)) process.exit(0);

      let marker = null;
      try { marker = modelMarker(input, cwd, hook.transcript_path, hook.tool_use_id, hook.model); } catch { /* card still goes out */ }
      // Concept infrastructure like the bridge's waker, no work to announce: only the audit marker.
      const infra = require('../lib/pending-tasks').isConceptWatcher(input.subagent_type);
      if (infra && !marker) process.exit(0);
      // A cloud thread shows no plain text: no card, one line per launch message.
      if (!infra && require('../lib/environment').isCloudThread(hook)) {
        const first = batchInputs(input, hook.transcript_path, hook.tool_use_id).length === 1;
        const context = [first ? THREAD_AGENTS_LINE : null, marker].filter(Boolean).join('\n');
        if (context) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: context } }));
        process.exit(0);
      }
      const card = infra ? null : buildCard(input, cwd, hook.transcript_path, hook.tool_use_id, sessionLang(hook.session_id), hook.model);
      process.stdout.write(JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          additionalContext: infra ? marker
            : announceText(card, progressUpdatesSession(hook.transcript_path, process.env, hook.session_id)) + (marker ? `\n${marker}` : ''),
        },
      }));
      process.exit(0);
    } catch {
      process.exit(0);
    }
  });
}

if (require.main === module) main();

module.exports = { effectiveModel, modelMarker, readFrontmatter, findAgentFile, friendlyModel, sessionModel, resolve, buildLine, batchInputs, buildCard, strictWillBlock, modelGateWillRefuse, apiCreditWillRefuse, shipDelegateWillRefuse, progressUpdatesModel, progressUpdatesSession, announceText };
