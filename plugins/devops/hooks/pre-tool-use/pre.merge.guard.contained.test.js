import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { main } = require('./pre.merge.guard.js');

let root;
let repo;
const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, encoding: 'utf8' }).trim();
const put = (name, text, msg) => { fs.writeFileSync(path.join(repo, name), text); git('add', '-A'); git('commit', '-qm', msg); };
const blocked = (command, cwd = repo, tool_name = 'Bash') => Boolean(main({ tool_name, cwd, tool_input: { command } }));

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ours-'));
  repo = path.join(root, 'r');
  fs.mkdirSync(repo);
  git('init', '-q', '-b', 'main');
  put('a', '1', 'base');
  // squash: main gets the whole branch as one commit, the branch works on
  git('switch', '-qc', 'feat');
  put('b', '1', 'one');
  put('b', '2', 'two');
  git('switch', '-q', 'main');
  git('merge', '-q', '--squash', 'feat');
  git('commit', '-qm', 'squash of feat');
  git('branch', 'squashed');
  // the same squash plus a change of somebody else
  put('c', 'theirs', 'other work');
  git('branch', 'ahead');
  git('switch', '-q', 'feat');
  put('b', '3', 'three');
  // the other side reverts to a state from before the branch
  git('switch', '-qc', 'reverted', 'feat~3');
  put('a', '2', 'change');
  git('branch', 'keeps');
  put('a', '1', 'revert');
  git('switch', '-q', 'keeps');
  put('d', '1', 'on top');
  // a side line, whose equal state the merge into the own line did not take
  git('switch', '-qc', 'side', 'feat');
  git('switch', '-qc', 'took-none', 'feat~3');
  put('e', '1', 'own');
  git('merge', '-q', '-s', 'ours', '-m', 'none of it', 'side~1');
  git('switch', '-q', 'feat');
}, 60000);
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

describe('git merge -s ours of the own squash', () => {
  test.each([
    'git merge -s ours squashed',
    'git merge -q -s ours --no-edit squashed',
    'git merge --strategy=ours -m "main: squash of feat" squashed',
    'T="text\n\ntrailer"\ngit merge -q -s ours -m "squash$T" squashed && git log --oneline -2',
  ])('passes: %j', (cmd) => { expect(blocked(cmd)).toBe(false); });

  test('passes behind a cd', () => {
    expect(blocked('cd r && git merge -s ours squashed', root)).toBe(false);
    expect(blocked(`cd ${repo.replace(/\\/g, '/')}; git merge -s ours squashed`, os.tmpdir())).toBe(process.platform === 'win32');
  });

  test.each([
    ['work of somebody else on top', 'git merge -s ours ahead'],
    ['an unknown head', 'git merge -s ours nowhere'],
    ['no head', 'git merge -s ours'],
    ['two heads', 'git merge -s ours squashed ahead'],
    ['a head in a variable', 'git merge -s ours $X'],
    ['a head from a command', 'git merge -s ours $(git rev-parse squashed)'],
    ['a fetch in front that can move the head', 'git fetch -q; git merge -s ours squashed'],
    ['a reset in front', 'git reset -q ahead && git merge -s ours squashed'],
    ['another repository', 'GIT_DIR=/x/.git git merge -s ours squashed'],
    ['another repository, exported', 'GIT_DIR=/x/.git; git merge -s ours squashed'],
    ['a repository by option', 'git -C /x merge -s ours squashed'],
    ['a strategy option', 'git merge -X ours squashed'],
    ['a rebase', 'git rebase -s ours squashed'],
    ['a pull', 'git pull -s ours . squashed'],
    ['an unknown option', 'git merge -s ours --allow-unrelated-histories squashed'],
    ['a second pick behind it', 'git merge -s ours squashed; git merge -s ours ahead'],
    ['a side pick behind it', 'git merge -s ours squashed && git checkout --theirs b'],
    ['a pipe in front', 'yes | git merge -s ours squashed'],
    ['another shell', "bash -c 'git merge -s ours squashed'"],
  ])('stays blocked: %s', (_name, cmd) => { expect(blocked(cmd)).toBe(true); });

  test('stays blocked when the other side is a revert to a state before the branch', () => {
    git('switch', '-q', 'keeps');
    try { expect(blocked('git merge -s ours reverted')).toBe(true); } finally { git('switch', '-q', 'feat'); }
  });

  test('stays blocked when only a side line had that state', () => {
    git('switch', '-q', 'took-none');
    try { expect(blocked('git merge -s ours squashed')).toBe(true); } finally { git('switch', '-q', 'feat'); }
  });

  test('stays blocked outside a repository', () => {
    expect(blocked('git merge -s ours squashed', root)).toBe(true);
  });
});
