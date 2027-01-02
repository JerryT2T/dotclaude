#!/usr/bin/env node
/**
 * @hook prompt.thread.notices
 * @version 0.9.0
 * @event UserPromptSubmit
 * @plugin devops
 * @description Five things at the first prompts of a Claude Projects thread.
 *   Feature `project-threads` (mode `on`) only; a Desktop or terminal session
 *   gets nothing.
 *   1. Session-start notices for the Desktop user ("Show the user this line
 *      verbatim") stay out of a thread. The dispatcher already holds them back
 *      by code (lib/thread-notice-hold.js); this hook's one-line request is the
 *      fallback for a thread session WITHOUT the hold marker (started before
 *      that change), once per session.
 *   2. One setup hint per new Claude Project, for entries the plugin cannot
 *      make: devops is enabled once for the claude.ai account (Plugins, not per
 *      project); the devops text and the "Where threads run" block go into
 *      Project settings > Memory > Project instructions; local threads need
 *      Environment > "Your computer" on. On the first wake of a thread in a
 *      project not yet recorded in ~/.claude/devops-thread-seen.json
 *      (`projects`), one context block asks the model to append a short note to
 *      its first reply; the project is recorded when the block is emitted.
 *      When the person asks for the text, the model posts the FIRST fenced
 *      block of the snippet doc (devops text) and the output of
 *      `scripts/thread-location.js block --project <id>` (the location block
 *      for the value in effect there).
 *   3. One block check per project and block version/value. A local thread
 *      starts with the project instructions in its context; a context block asks
 *      the model to look there for the marker line `Where threads run (devops
 *      <value>, v<N>)` and to append ONE hint when it is missing or outdated.
 *      Recorded in the sibling map
 *      `blockChecked` (id → `<value>@v<N>`) when the block is emitted, so a
 *      changed value or a new block version asks again; the same one repeats after
 *      a day, three times in all (`thread-seen.js` `blockDue`). A project that
 *      gets hint 2 in the same prompt gets that note only (it covers the
 *      block). This is a working rule for the model, NOT a check by code: the
 *      plugin cannot read the project instructions.
 *   For 2 and 3 the person copies nothing: the model first runs
 *   `scripts/thread-location.js request --project <id>` and sends that message
 *   (the exact devops text and location block) to the coordinator, which writes
 *   them into the project instructions itself. The devops text carries the marker
 *   line `devops text (v<TEXT_VERSION>)`, and the stamp in `blockChecked` holds
 *   both versions (`lib/thread-location.js` `stamp`), so a new text asks again.
 *   The person-facing hints above are only the fallback when no coordinator
 *   route works.
 *   4. A readable name for the Home pane: the envelope carries only the
 *      project id, so the folder of the first local thread (its main checkout)
 *      is recorded once as the project's name (`projectNames`); a name the user
 *      gave with `scripts/thread-location.js name` stays. The transcript is noted
 *      as the source of the project's own name (`lib/thread-seen.js`).
 *      2 to 4 need a real project id: a test or eval run's made-up one is no project.
 *   6. One line per thread session: a devops rule goes to an issue, not to project memory (#1480).
 *   5. One line per thread session: PRs come from the ship step, `gh pr create` is
 *      blocked by pre.ship.guard (which blocks in every repo).
 *   Neither 2, 3 nor 4 runs in a cloud container (CLAUDE_CODE_REMOTE=true): its state does
 *   not persist, the hint would repeat in every thread.
 */

require('../lib/plugin-guard');

const path = require('path');
const { sessionFile, readSessionFile, writeSessionFile } = require('../lib/session-id');

const FLAG = 'dotclaude-devops-thread-notices';

const LINE =
  '[thread-notices] Session-start notices ("show the user this line verbatim": versions, budget login, ' +
  'orphan / backup / MCP / team lines) are for the Desktop user. Do not post them into this thread.';

const PR_FLAG = 'dotclaude-devops-thread-pr-notice';

/** The ship guard blocks `gh pr create` / `gh pr merge` in every repo, so every thread gets the line. */
const PR_LINE =
  '[thread-pr] PRs in this repo are opened by the devops ship step, not by `gh pr create`: push the branch, ' +
  'then end on the completion card (`ready`), or run do-ship when the person asked to ship. ' +
  '`gh pr create` / `gh pr merge` are blocked here.';

const MEMORY_FLAG = 'dotclaude-devops-thread-memory-notice';

/** Stands against the thread prompt's own "save lasting facts to project memory" (#1480). */
const MEMORY_LINE =
  '[thread-memory] A correction or rule about how devops behaves (skill, hook, card, thread title, ship, burn, concept, web guide, load governor) is a plugin learning: ' +
  'do-learn, which files an issue on the plugin repo, and the issue link in your reply. Never save it to project memory or auto-memory, not as a stopgap either. Only when the person asks for memory in so many words.';

/** Once per thread session; a cloud thread reads the same in its `[cloud]` block (ss.cloud.rules). */
function memoryNotice({ mode, said, cloud = false }) {
  return mode === 'on' && !said && !cloud ? MEMORY_LINE : '';
}

const SNIPPET_REL = 'deep-knowledge/project-instructions-snippet.md';

/**
 * The setup note once the coordinator was asked to write the instructions itself:
 * only what the coordinator cannot change is left for the person.
 */
function setupSentText(lang) {
  if (lang === 'en') {
    return 'Setup for this project: it is new to devops. ' +
      '(1) devops is enabled once for your claude.ai account under Plugins, not per project. ' +
      '(2) I asked the project chat to write the devops text and the "Where threads run" block into the project instructions itself: you copy nothing. ' +
      '(3) For local threads: Project settings > Environment > "Your computer" on.';
  }
  return 'Einrichtung für dieses Projekt: es ist neu für devops. ' +
    '(1) devops wird einmal für dein claude.ai-Konto unter Plugins aktiviert, nicht pro Projekt. ' +
    '(2) Den devops-Text und den Block „Where threads run“ habe ich beim Projekt-Chat beantragt, er trägt sie selbst in die Projektanweisungen ein: du kopierst nichts. ' +
    '(3) Für lokale Threads: Umgebung > „Dein Computer“ einschalten.';
}

/** The line a later thread adds when it asked the coordinator to update outdated instructions (de + en). */
const SENT_TEXT = {
  en: 'The devops part of the project instructions was missing or outdated: I asked the project chat to update it itself, you copy nothing.',
  de: 'Der devops-Teil der Projektanweisungen fehlte oder war veraltet: Ich habe den Projekt-Chat gebeten, ihn selbst zu aktualisieren, du kopierst nichts.',
};

/**
 * The working rule that sends the coordinator the update request: the person
 * copies nothing. The coordinator loads no plugin, so the script prints the
 * exact blocks into the message.
 */
function sendRule(pluginRoot, projectId) {
  return `run \`${requestCmd(pluginRoot, projectId)}\` and send its plain output VERBATIM to this project's coordinator yourself, ` +
    'over the coordinator route your thread instructions name (SendMessage to the "bridge:…" address they give, and then never send_message; ' +
    'else send_message to "@parent" with visibility "sent_to_shared_agent", or message_coordinator; never a project-chat post by the person). This is a request to a colleague, not a progress note.';
}

/** The setup note when no coordinator route works. */
function setupText(lang) {
  if (lang === 'en') {
    return 'Setup for this project: it is new to devops, and some entries are probably still missing (the plugin cannot verify them). ' +
      '(1) devops is enabled once for your claude.ai account under Plugins, not per project. ' +
      '(2) Project settings > Memory > Project instructions: add the devops text and the "Where threads run" block. ' +
      '(3) For local threads: Project settings > Environment > "Your computer" on. ' +
      'Reply "show the text" and I post them here, or ask Claude in the project chat to add them.';
  }
  return 'Einrichtung für dieses Projekt: es ist neu für devops, und einige Einträge fehlen vermutlich noch (das Plugin kann sie nicht prüfen). ' +
    '(1) devops wird einmal für dein claude.ai-Konto unter Plugins aktiviert, nicht pro Projekt. ' +
    '(2) Projekteinstellungen > Gedächtnis > Projektanweisungen: den devops-Text und den Block „Where threads run“ eintragen. ' +
    '(3) Für lokale Threads: Umgebung > „Dein Computer“ einschalten. ' +
    'Antworte „Text zeigen“, dann poste ich sie hier, oder bitte Claude im Projekt-Chat, sie einzutragen.';
}

/** The setup note (de + en). */
const HINT_TEXT = { en: setupText('en'), de: setupText('de') };

/** The note when the project's "Where threads run" block is missing or outdated (de + en). */
const BLOCK_TEXT = {
  en: (m) => `The "Where threads run" block in this project's instructions is missing or outdated (current: ${m}). ` +
    'Reply "show the text" and I post the current block here. Paste it into Project settings > Memory > Project instructions.',
  de: (m) => `Der Block „Where threads run“ in den Projektanweisungen fehlt oder ist veraltet (aktuell: ${m}). ` +
    'Antworte „Text zeigen“, dann poste ich den aktuellen Block hier. Trage ihn unter Projekteinstellungen > Gedächtnis > Projektanweisungen ein.',
};

/** @returns {string|null} the context line, or null (not a thread, feature off, already said, or held back by code). */
function decide({ mode, said, held = false }) {
  if (mode !== 'on' || said || held) return null;
  return LINE;
}

/** In a cloud container the platform's own rule applies: pushed work gets its pull request at once. */
const PR_LINE_CLOUD =
  '[thread-pr] Cloud container: after a push open the pull request at once, as your session instructions say, ' +
  'with the ship tool `ship_open_pr` or `gh api repos/<owner>/<repo>/pulls`. `gh pr create` / `gh pr merge` fail here ' +
  '(GitHub allows only REST) and are blocked by devops. Merging, the version number and tags belong to the ship step (do-ship), ' +
  'only when the person asked to ship.';

/** @returns {string|null} the PR line once per thread session, or null. */
function prNotice({ mode, said, cloud = false }) {
  if (mode !== 'on' || said) return null;
  return cloud ? PR_LINE_CLOUD : PR_LINE;
}

const scriptCmd = (pluginRoot, projectId) =>
  `node "${path.join(pluginRoot, 'scripts', 'thread-location.js').replace(/\\/g, '/')}" block --project ${projectId}`;

const requestCmd = (pluginRoot, projectId) =>
  `node "${path.join(pluginRoot, 'scripts', 'thread-location.js').replace(/\\/g, '/')}" request --project ${projectId}`;

/**
 * The one-time setup hint for a project, or null. One combined note: it also
 * covers the "Where threads run" block, so the block check is not asked again.
 * @param {{ mode: string, projectId: string, hinted: boolean, remote: boolean, lang?: string, pluginRoot?: string }} o
 * @returns {string|null}
 */
function hint({ mode, projectId, hinted, remote, lang = 'de', pluginRoot = path.resolve(__dirname, '..', '..') }) {
  if (mode !== 'on' || !projectId || hinted || remote) return null;
  const snippet = path.join(pluginRoot, SNIPPET_REL).replace(/\\/g, '/');
  const l = lang === 'en' ? 'en' : 'de';
  const how =
    `When the person asks for the text, post two things as replies in this thread: (a) the devops text: read ${snippet} and post its FIRST fenced block verbatim, ` +
      `(b) the location block for this project: run \`${scriptCmd(pluginRoot, projectId)}\` and post its plain output verbatim.`;
  return '[thread-hint] This Claude Project is new to devops (once per project, never again). ' +
    `First, ${sendRule(pluginRoot, projectId)} ` +
    "Then append a short note to your FIRST reply in this thread (the thread post, in the person's language), in these words: " +
    `"${setupSentText(l)}" ` +
    'Only when no route reaches the coordinator (the send is missing or refused): append this note instead: ' +
    `"${setupText(l)}" ${how}`;
}

/**
 * The once-per-project-and-block-version request to check the project
 * instructions for the "Where threads run" block, or null. A working rule for
 * the thread's model: the plugin cannot read the project instructions, so
 * nothing here verifies that the block is present or current.
 * @param {{ mode: string, projectId: string, remote: boolean, checked: boolean, value: string, version: number, lang?: string, pluginRoot?: string }} o
 *   `checked`: this project was already asked for this value and version.
 * @returns {string|null}
 */
function blockCheck({ mode, projectId, remote, checked, value, version, lang = 'de', pluginRoot = path.resolve(__dirname, '..', '..'), textMarker = require('../lib/thread-location').TEXT_MARKER }) {
  if (mode !== 'on' || !projectId || remote || checked || !value) return null;
  const l = lang === 'en' ? 'en' : 'de';
  const intro = '[thread-block-check] Once per project and text/block version. A local thread starts with this project\'s instructions in its context: look there yourself, nothing else checks it. ';
  const tail = "append ONE short hint to your FIRST reply in this thread (the thread post, in the person's language), in these words: ";
  const send = `${sendRule(pluginRoot, projectId)} Then ${tail}"${SENT_TEXT[l]}" Only when no route reaches the coordinator (the send is missing or refused): `;
  const textLine = `\`${textMarker}\``;
  const marker = `devops ${value}, v${version}`;
  return `${intro}Search them for the line ${textLine} and the line \`Where threads run (${marker})\`. Both found: say nothing. ` +
    `One is missing, or carries another value or an older version: ${send}${tail}"${BLOCK_TEXT[l](marker)}" ` +
    `When the person asks to show the text: run \`${scriptCmd(pluginRoot, projectId)}\` and post its plain output verbatim as a reply in this thread.`;
}

/**
 * A readable name for the project in the Home pane: the wake envelope carries
 * only the id, so the folder of the first local thread stands in (its main
 * checkout, never a worktree folder). Only a git repository names a project:
 * a parent folder that holds several projects would name it "Projects". A name already recorded stays, also one
 * the user gave with `scripts/thread-location.js name`. Not in a cloud
 * container: its state does not persist.
 * @returns {string} the name recorded now, or ''
 */
function nameProject({ seen, projectId, remote, cwd, home }) {
  if (!projectId || remote || !cwd) return '';
  try {
    if (seen.projectName(projectId, home)) return '';
    if (!require('../lib/project-root').findRepoRoot(cwd)) return '';
    const name = path.basename(require('../lib/devops-config').mainCheckoutRoot(cwd));
    return name && seen.setProjectName(projectId, name, { home, overwrite: false, from: 'folder' }) ? name : '';
  } catch { return ''; }
}

/** True when this prompt is none of this hook's business: no reply, nothing written (dispatch/idle.js). */
function idle(hook) {
  return require('../lib/project-thread').threadMode(hook, { deep: true }) !== 'on';
}

if (require.main === module) {
  let input = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (d) => { input += d; });
  process.stdin.on('end', () => {
    let hook;
    try { hook = JSON.parse(input); } catch { process.exit(0); }
    try {
      const P = require('../lib/project-thread');
      const mode = P.threadMode(hook, { deep: true });
      if (mode !== 'on') process.exit(0);
      const parts = [];
      const held = require('../lib/thread-notice-hold').holdActive(hook.session_id);
      const said = readSessionFile(FLAG, hook.session_id, { exact: true }) !== null;
      const line = decide({ mode, said, held });
      if (line) {
        try { writeSessionFile(sessionFile(FLAG, hook.session_id), '1'); } catch { /* advisory: worst case the line repeats */ }
        parts.push(line);
      }
      try {
        const prSaid = readSessionFile(PR_FLAG, hook.session_id, { exact: true }) !== null;
        const pr = prNotice({ mode, said: prSaid, cloud: require('../lib/environment').isCloud() });
        if (pr) {
          try { writeSessionFile(sessionFile(PR_FLAG, hook.session_id), '1'); } catch { /* advisory */ }
          parts.push(pr);
        }
      } catch { /* advisory */ }
      try {
        const memorySaid = readSessionFile(MEMORY_FLAG, hook.session_id, { exact: true }) !== null;
        const memory = memoryNotice({ mode, said: memorySaid, cloud: require('../lib/environment').isCloud() });
        if (memory) {
          try { writeSessionFile(sessionFile(MEMORY_FLAG, hook.session_id), '1'); } catch { /* advisory */ }
          parts.push(memory);
        }
      } catch { /* advisory */ }
      try {
        const seen = require('../lib/thread-seen');
        const wakeId = P.projectId(typeof hook.prompt_raw === 'string' ? hook.prompt_raw : hook.prompt);
        const id = seen.isProjectId(wakeId) ? wakeId : '';
        let lang = 'de';
        // Not the stored one: on a first prompt prompt.knowledge.dispatch writes it at the same moment.
        try { lang = require('../lib/locale').promptLocale(hook.session_id, hook.prompt, { cwd: hook.cwd }); } catch { /* default */ }
        const remote = process.env.CLAUDE_CODE_REMOTE === 'true';
        nameProject({ seen, projectId: id, remote, cwd: hook.cwd });
        if (!remote) seen.noteNameSource(id, hook.transcript_path);
        const TL = require('../lib/thread-location');
        const value = TL.effective(id).value;
        const stamp = TL.stamp(value);
        const text = hint({ mode, projectId: id, hinted: seen.projectHinted(id), remote, lang });
        if (text) {
          // One combined note: the setup hint also covers the location block.
          seen.markProjectHinted(id);
          seen.markBlockChecked(id, stamp);
          parts.push(text);
        } else {
          const check = blockCheck({ mode, projectId: id, remote, checked: !seen.blockDue(id, stamp), value, version: TL.BLOCK_VERSION, lang });
          if (check) { seen.markBlockChecked(id, stamp); parts.push(check); }
        }
      } catch { /* advisory */ }
      if (!parts.length) process.exit(0);
      process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: parts.join('\n\n') } }));
    } catch { /* advisory */ }
    process.exit(0);
  });
}

module.exports = { idle, decide, memoryNotice, MEMORY_LINE, prNotice, PR_LINE, PR_LINE_CLOUD, PR_FLAG, hint, blockCheck, nameProject, LINE, FLAG, HINT_TEXT, BLOCK_TEXT, SENT_TEXT, setupSentText };
