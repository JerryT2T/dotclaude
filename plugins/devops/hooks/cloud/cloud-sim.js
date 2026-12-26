'use strict';
/**
 * @module cloud/cloud-sim
 * @version 0.1.0
 * @plugin devops
 * @description Test harness: a claude.ai cloud container as the hooks see it, observed in a
 *   real one on 2026-12-26. An empty home, `CLAUDE_CODE_REMOTE=true`, no OS language setting,
 *   the session started in the folder ABOVE the clone, prompts in a wake envelope. Events run
 *   through the real dispatcher in a real process. `remote: false` gives the same world on the
 *   person's computer, for the "local output stays the same" half of every test.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const PLUGIN_ROOT = path.resolve(__dirname, '..', '..');
/** Variables of the session that runs the tests: none may leak into the simulated one. */
const LEAKS = /^(?:CI$|CLAUDE|CCR|DEVOPS_|DOTCLAUDE_|GITHUB_|LC_|LANG|npm_)/;

const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout: 30000 });

/** A thread prompt as the runtime sends it. */
function wake(text) {
  return `<wake reason="mention" current-time="2026-12-26T01:05:00Z">\n  <project id="chan_sim" type="project">\n    <thread ts="cmsg_sim">\n      <message trigger="true" from="human" trust="principal" author="T" id="cmsg_1">${text}</message>\n    </thread>\n  </project>\n</wake>`;
}

/**
 * @param {{ remote?: boolean, repos?: string[], files?: Object<string,string>, channel?: string, pluginRoot?: string }} [o]
 *   `files`: extra committed files (repo-relative) of every repo; `channel`: pin it as the
 *   person's computer does; `pluginRoot`: the plugin tree under test
 */
function createWorld({ remote = true, repos = ['app'], files = {}, pluginRoot = PLUGIN_ROOT, channel } = {}) {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cloud-sim-')));
  const home = path.join(base, 'home');
  const start = path.join(base, 'start');
  const tmp = path.join(base, 'tmp');
  for (const d of [home, start, tmp]) fs.mkdirSync(d, { recursive: true });
  const roots = {};
  for (const name of repos) {
    const origin = path.join(base, `${name}.git`);
    git(base, 'init', '-q', '--bare', '-b', 'main', origin);
    const root = path.join(start, name);
    git(base, 'clone', '-q', origin, root);
    git(root, 'checkout', '-q', '-B', 'main');
    for (const [rel, text] of Object.entries({ 'README.md': '# app\n', ...files })) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), text);
    }
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', 'init');
    git(root, 'push', '-q', '-u', 'origin', 'main');
    git(root, 'remote', 'set-head', 'origin', 'main');
    roots[name] = root;
  }
  if (channel) {
    const dir = path.join(home, '.claude', 'plugins');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '.channels.json'), JSON.stringify({ dotclaude: channel }));
  }
  const session = `sim-${Math.random().toString(36).slice(2, 10)}`;
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!LEAKS.test(k)) env[k] = v;
  Object.assign(env, {
    HOME: home, USERPROFILE: home, TMPDIR: tmp, TEMP: tmp, TMP: tmp,
    CLAUDE_PLUGIN_ROOT: pluginRoot, CLAUDE_CODE_SESSION_ID: session, DEVOPS_COMPLETION_NO_USAGE: '1',
  });
  if (remote) env.CLAUDE_CODE_REMOTE = 'true';

  /** Run one hook event through the dispatcher. */
  function run(event, payload = {}, { cwd = start, env: extra = {}, fast = false } = {}) {
    const r = spawnSync(process.execPath, [path.join(pluginRoot, 'hooks', 'dispatch', 'dispatch.js'), event, ...(fast ? ['--fast'] : [])], {
      cwd, env: { ...env, ...extra }, encoding: 'utf8', windowsHide: true, timeout: 60_000,
      input: JSON.stringify({ session_id: session, hook_event_name: event, cwd, ...payload }),
    });
    let context = r.stdout || '';
    try { context = JSON.parse(r.stdout).hookSpecificOutput.additionalContext || ''; } catch { /* plain text */ }
    return { code: r.status, stdout: r.stdout || '', stderr: r.stderr || '', context };
  }

  return {
    base, home, start, tmp, session, env, roots, repo: roots[repos[0]], git, run,
    edit: (file, opts) => run('PreToolUse', { tool_name: 'Edit', tool_input: { file_path: file, old_string: 'a', new_string: 'b' } }, opts),
    bash: (command, opts) => run('PreToolUse', { tool_name: 'Bash', tool_input: { command } }, opts),
    prompt: (text, opts) => run('UserPromptSubmit', { prompt: text }, opts),
    dispose: () => { try { fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* held by a child */ } },
  };
}

module.exports = { createWorld, wake, PLUGIN_ROOT };
