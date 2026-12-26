import { describe, it, expect, afterAll } from 'vitest';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { wipCommit } = require('./wip-commit.js');
const { autosave } = require('./session-autosave.js');
const { main: agentWip } = require('../subagent-stop/substop.agent.wip.js');

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wip-commit-')));
afterAll(() => fs.rmSync(base, { recursive: true, force: true }));

const git = (cwd, ...a) => execFileSync('git', ['-c', 'protocol.file.allow=always', '-c', 'user.name=t', '-c', 'user.email=t@t', ...a],
  { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const put = (dir, rel, text) => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
};
let n = 0;
/** A repo with one commit on main and a linked worktree `name` on branch work. */
function setup(name = 'agent-a1') {
  const root = path.join(base, `r${n++}`);
  fs.mkdirSync(root);
  git(root, 'init', '-q', '-b', 'main');
  put(root, 'a.txt', 'a\n');
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'init');
  const wt = path.join(root, '.claude', 'worktrees', name);
  git(root, 'worktree', 'add', '-q', '-b', 'work', wt);
  return { root, wt };
}
const inHead = (wt) => git(wt, 'show', '--name-only', '--format=', 'HEAD').split('\n').filter(Boolean);

describe('wipCommit: one odd path never costs the rest of the work', () => {
  it('a file staged and then deleted again', async () => {
    const { wt } = setup();
    put(wt, 'gone.txt', 'x');
    git(wt, 'add', 'gone.txt');
    fs.unlinkSync(path.join(wt, 'gone.txt'));
    put(wt, 'work.txt', 'x');
    expect((await wipCommit(wt, 'wip')).committed).toBe(true);
    expect(inHead(wt)).toEqual(['work.txt']);
  });

  it('an ignored file that was staged with -f', async () => {
    const { wt } = setup();
    put(wt, '.gitignore', '*.log\n');
    put(wt, 'keep.log', 'x');
    git(wt, 'add', '-f', 'keep.log');
    expect((await wipCommit(wt, 'wip')).committed).toBe(true);
    expect(inHead(wt)).toEqual(['.gitignore', 'keep.log']);
  });

  it('CRLF files under core.safecrlf=true', async () => {
    const { wt } = setup();
    git(wt, 'config', 'core.autocrlf', 'input');
    git(wt, 'config', 'core.safecrlf', 'true');
    put(wt, 'win.txt', 'a\r\nb\r\n');
    expect((await wipCommit(wt, 'wip')).committed).toBe(true);
    expect(inHead(wt)).toEqual(['win.txt']);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('a file nobody may read', async () => {
    const { wt } = setup();
    put(wt, 'locked.db', 'x');
    fs.chmodSync(path.join(wt, 'locked.db'), 0);
    put(wt, 'work.txt', 'x');
    const res = await wipCommit(wt, 'wip');
    expect(res).toMatchObject({ committed: true, skipped: [{ path: 'locked.db', why: 'unreadable' }] });
  });

  it.each([['without a commit', false], ['with a commit', true]])('a nested repo %s is left out and named', async (_, commit) => {
    const { wt } = setup();
    put(wt, 'app/x.txt', 'x');
    git(path.join(wt, 'app'), 'init', '-q');
    if (commit) { git(path.join(wt, 'app'), 'add', '.'); git(path.join(wt, 'app'), 'commit', '-qm', 'x'); }
    put(wt, 'work.txt', 'x');
    const res = await wipCommit(wt, 'wip');
    expect(res).toMatchObject({ committed: true, skipped: [{ path: 'app/', why: 'nested repo' }] });
    expect(inHead(wt)).toEqual(['work.txt']);
  });
});

describe('nothing is reported as saved that is not', () => {
  function withSubmodule(name) {
    const lib = setup().root;
    const { wt } = setup(name);
    git(wt, 'submodule', 'add', '-q', lib, 'lib');
    git(wt, 'commit', '-qm', 'submodule');
    put(wt, 'lib/a.txt', 'changed\n');
    return wt;
  }

  it('an agent that only changed files inside a submodule: no commit, and the parent hears where they are', async () => {
    const wt = withSubmodule();
    const before = git(wt, 'rev-parse', 'HEAD');
    const reply = await agentWip({ cwd: wt, agent_id: 'a1', agent_type: 'devops:builder' });
    expect(git(wt, 'rev-parse', 'HEAD')).toBe(before);
    expect(reply.context).toContain('NOT saved');
    expect(reply.context).toContain('lib');
  });

  it('a file that differs only in line endings makes no commit and no autosave message', async () => {
    const { wt } = setup('s1');
    git(wt, 'config', 'core.autocrlf', 'true');
    put(wt, 'a.txt', 'a\r\n');
    // Git for Windows compares the content here and calls it clean already.
    if (process.platform !== 'win32') expect(git(wt, 'status', '--porcelain')).toBe('M a.txt');
    expect(await autosave({ cwd: wt, stateFile: path.join(base, 'state.json') })).toBeNull();
    expect((await wipCommit(wt, 'wip')).committed).toBe(false);
  });
});

describe('a tracked file replaced by a folder of the same name', () => {
  it('takes the new files, never what git ignores in there', async () => {
    const { wt } = setup();
    put(wt, 'conf', 'x');
    put(wt, '.gitignore', '.env\nbig/\n');
    git(wt, 'add', '.');
    git(wt, 'commit', '-qm', 'conf');
    fs.rmSync(path.join(wt, 'conf'));
    put(wt, 'conf/.env', 'KEY=1');
    put(wt, 'conf/big/b', 'b');
    put(wt, 'conf/new.txt', 'n');
    expect((await wipCommit(wt, 'wip')).committed).toBe(true);
    expect(git(wt, 'ls-tree', '-r', '--name-only', 'HEAD').split('\n').filter((f) => f.startsWith('conf'))).toEqual(['conf/new.txt']);
  });

  it('a nested repo in its place does not stop the save', async () => {
    const { wt } = setup();
    put(wt, 'conf', 'x');
    git(wt, 'add', '.');
    git(wt, 'commit', '-qm', 'conf');
    fs.rmSync(path.join(wt, 'conf'));
    put(wt, 'conf/x.txt', 'x');
    git(path.join(wt, 'conf'), 'init', '-q');
    put(wt, 'work.txt', 'w');
    expect((await wipCommit(wt, 'wip')).committed).toBe(true);
    expect(git(wt, 'ls-tree', '-r', '--name-only', 'HEAD').split('\n')).toContain('work.txt');
  });
});
