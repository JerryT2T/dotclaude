import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { linkedWorktree, isLinkedWorktree } = require('./linked-worktree.js');

let root, main, sub, wt;

function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
}

/** Same folder, other letter case — only meaningful on a case-insensitive win32 volume. */
function otherCase(p) {
  return p.replace(/[A-Za-z]/g, c => (c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase()));
}

beforeAll(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'linkedwt-')));
  main = join(root, 'Main');
  sub = join(main, 'Plugins', 'Devops');
  wt = join(root, 'Wt');
  git(['init', '-q', '-b', 'main', main], root);
  git(['config', 'user.email', 't@example.com'], main);
  git(['config', 'user.name', 'Test'], main);
  mkdirSync(sub, { recursive: true });
  writeFileSync(join(sub, 'a.txt'), 'a');
  git(['add', '.'], main);
  git(['commit', '-qm', 'a'], main);
  git(['worktree', 'add', '-q', '-b', 'feat/x', wt], main);
  mkdirSync(join(wt, 'Plugins', 'Devops'), { recursive: true });
}, 60_000);

afterAll(() => { try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ } });

describe('linkedWorktree', () => {
  it('main checkout root is not linked', () => {
    const r = linkedWorktree(main);
    expect(r).not.toBeNull();
    expect(r.linked).toBe(false);
    expect(isLinkedWorktree(main)).toBe(false);
  });

  it('main checkout subfolder is not linked', () => {
    expect(linkedWorktree(sub).linked).toBe(false);
    expect(isLinkedWorktree(sub)).toBe(false);
  });

  it.skipIf(process.platform !== 'win32')('main checkout subfolder with cwd in other letter case is not linked', () => {
    expect(isLinkedWorktree(otherCase(sub))).toBe(false);
    expect(isLinkedWorktree(otherCase(main))).toBe(false);
  });

  it('a git worktree add worktree is linked (root and subfolder)', () => {
    const r = linkedWorktree(wt);
    expect(r.linked).toBe(true);
    expect(isLinkedWorktree(join(wt, 'Plugins', 'Devops'))).toBe(true);
  });

  it.skipIf(process.platform !== 'win32')('a linked worktree stays linked with cwd in other letter case', () => {
    expect(isLinkedWorktree(otherCase(join(wt, 'Plugins', 'Devops')))).toBe(true);
  });

  it('outside a repo and on bad input it fails open', () => {
    const outside = join(root, 'plain');
    mkdirSync(outside, { recursive: true });
    expect(linkedWorktree(outside)).toBeNull();
    expect(isLinkedWorktree(outside)).toBe(false);
    expect(linkedWorktree('')).toBeNull();
    expect(linkedWorktree(undefined)).toBeNull();
  });
});
