import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const G = require('./generated-files.js');

let repo;
const g = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

beforeEach(() => {
  repo = fs.mkdtempSync(path.join(os.tmpdir(), 'genfiles-'));
  g('init', '-q', '-b', 'main');
});
afterEach(() => { fs.rmSync(repo, { recursive: true, force: true }); });

describe('generated-files', () => {
  test('built in: the project map and hooks.json, at any depth, with either slash', () => {
    expect(G.isBuiltinGenerated('.claude/project-map.md')).toBe(true);
    expect(G.isBuiltinGenerated('sub\\.claude\\project-map.md')).toBe(true);
    expect(G.isBuiltinGenerated('plugins/devops/hooks/hooks.json')).toBe(true);
    expect(G.isBuiltinGenerated('hooks/hooks.json')).toBe(false);
    expect(G.isBuiltinGenerated('docs/project-map.md')).toBe(false);
  });

  test('per project: the devops-generated gitattribute, patterns included', () => {
    fs.writeFileSync(path.join(repo, '.gitattributes'), 'public/release-notes.json devops-generated\ngen/** devops-generated\ngen/keep.js -devops-generated\n');
    const set = G.generatedSet(repo, ['public/release-notes.json', 'public/other.json', 'gen/a/b.ts', 'gen/keep.js', '.claude/project-map.md']);
    expect([...set].sort()).toEqual(['.claude/project-map.md', 'gen/a/b.ts', 'public/release-notes.json']);
  });

  test('no attribute file, a path with spaces: only the built-in list', () => {
    expect([...G.generatedSet(repo, ['my file.json', '.claude/project-map.md'])]).toEqual(['.claude/project-map.md']);
  });

  test('outside a repo or without files: empty, never throws', () => {
    expect(G.attributeGenerated(path.join(repo, 'missing'), ['a.js']).size).toBe(0);
    expect(G.generatedSet(repo, []).size).toBe(0);
    expect(G.generatedSet(null, ['a.js']).size).toBe(0);
  });
});
