import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';

const require = createRequire(import.meta.url);
const { SIZE_TREND_CONFIG, checkReferences, refResolves, extractPaths, sizeTrend, wiring, mcpDepsMissing, ciVerdict, testsLintVerdict, changedTestFiles, testPackages, runTestFiles, SUITE_MS_LIMIT } = require('./lib/integrity.js');
const { branchesFromReport } = require('./lib/hygiene.js');
const { hookCommandPath } = require('./lib/util.js');
const { frontmatter, mcpToolsOfSource } = require('./lib/footprint.js');

function tree(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-int-'));
  for (const [rel, text] of Object.entries(files)) {
    const f = path.join(root, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, text);
  }
  return root;
}

describe('plugin-audit integrity', () => {
  it('reference check finds missing {PLUGIN_ROOT} paths, dead md links and unknown skill names', () => {
    const root = tree({
      'plugins/devops/skills/foo/SKILL.md': '---\nname: foo\ndescription: x\n---\n',
      'plugins/devops/agents/bar.md': '---\nname: bar\ndescription: y\n---\n',
      'plugins/devops/deep-knowledge/a.md': [
        'ok `{PLUGIN_ROOT}/deep-knowledge/a.md` and agent devops:bar and skill devops:foo',
        'bad {PLUGIN_ROOT}/deep-knowledge/missing.md here',
        'link [dead](nope.md) and [alive](a.md#x) and [web](https://x.y/z.md)',
        'ghost devops:ghost-skill',
        '<!--devops:count:skills-->',
        '```',
        '{PLUGIN_ROOT}/in/fence.md',
        '```',
      ].join('\n'),
    });
    const msgs = checkReferences(root).map((f) => f.msg);
    expect(msgs).toContain('{PLUGIN_ROOT}/deep-knowledge/missing.md does not exist');
    expect(msgs).toContain('relative link nope.md does not resolve');
    expect(msgs).toContain('devops:ghost-skill names no skill or agent');
    expect(msgs.some((m) => /in\/fence/.test(m))).toBe(false);
    expect(msgs.some((m) => /devops:(bar|foo|count)/.test(m))).toBe(false);
    expect(msgs).toHaveLength(3);
    const f = checkReferences(root).find((x) => /missing\.md/.test(x.msg));
    expect(f.file).toBe('plugins/devops/deep-knowledge/a.md');
    expect(f.line).toBe(2);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('backtick file references resolve relative to the doc, skill, plugin, mcp-server or repo root; fakes are findings', () => {
    const root = tree({
      'plugins/devops/skills/foo/SKILL.md': [
        '---\nname: foo\ndescription: x\n---',
        'real `mcp-server/ship/lib/ship-turn.js` and `deep-knowledge/own.md` and `lib/helper.js` and `scripts/tool.js`',
        'dead `lib/ship-turn.js` (bare, as the ship docs once had it) and `lib/gone.js` and `deep-knowledge/missing.md`',
        'placeholder `deep-knowledge/<slug>.md` glob `lib/*.js` url `https://x.y/a/b.md` consumer `.claude/rules/x.md` docs `docs/x/y.md`',
        '```',
        'example `lib/in-fence.js`',
        '```',
      ].join('\n'),
      'plugins/devops/skills/foo/deep-knowledge/own.md': 'x',
      'plugins/devops/skills/foo/lib/helper.js': 'x',
      'plugins/devops/scripts/tool.js': 'x',
      'plugins/devops/mcp-server/ship/lib/ship-turn.js': 'x',
    });
    const dead = checkReferences(root).map((f) => f.msg);
    expect(dead).toEqual(['dead file reference `lib/ship-turn.js`', 'dead file reference `lib/gone.js`', 'dead file reference `deep-knowledge/missing.md`']);
    expect(refResolves(root, path.join(root, 'plugins/devops/deep-knowledge'), 'lib/ship-turn.js')).toBe(false);
    expect(refResolves(root, path.join(root, 'plugins/devops/deep-knowledge'), 'mcp-server/ship/lib/ship-turn.js')).toBe(true);
    expect(extractPaths('`a/b.js` `<x>/y.js` `*/z.md` `c.md`').map((x) => x.p)).toEqual(['a/b.js']);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('a bracketed brief marker is not a name, a bracketed link text still is', () => {
    const root = tree({
      'plugins/devops/skills/foo/SKILL.md': '---\nname: foo\ndescription: x\n---\n',
      'plugins/devops/deep-knowledge/a.md': [
        'the brief carries `[devops:handoff]` or [devops:deliver] and then',
        'a link [devops:ghost-link](a.md) and a bare devops:ghost-bare',
      ].join('\n'),
    });
    const msgs = checkReferences(root).map((f) => f.msg);
    expect(msgs).toEqual(['devops:ghost-link names no skill or agent', 'devops:ghost-bare names no skill or agent']);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('CI of the commit is the main test signal; the CI suite duration is its own threshold', () => {
    const ok = (stdout) => ({ ok: true, stdout });
    const t = (m) => `2026-01-01T00:${String(m).padStart(2, '0')}:00Z`;
    const gh = (rollup, oid = 'abc123') => (cmd) => (cmd === 'git'
      ? ok('abc123 feat: something (#42)\n')
      : ok(JSON.stringify({ mergeCommit: { oid }, statusCheckRollup: rollup })));
    expect(ciVerdict('.', gh([{ conclusion: 'SUCCESS' }, { conclusion: 'SKIPPED' }]))).toMatchObject({ state: 'success', suiteMs: null });
    expect(ciVerdict('.', gh([{ conclusion: 'SUCCESS', startedAt: t(0), completedAt: t(10) }, { conclusion: 'SUCCESS', startedAt: t(1), completedAt: t(40) }]))).toMatchObject({ state: 'success', suiteMs: 40 * 60000 });
    expect(ciVerdict('.', gh([{ conclusion: 'SUCCESS' }, { conclusion: 'FAILURE' }]))).toMatchObject({ state: 'failure' });
    expect(ciVerdict('.', gh([{ conclusion: 'SUCCESS' }], 'other'))).toMatchObject({ state: 'none' });
    expect(ciVerdict('.', gh([]))).toMatchObject({ state: 'none' });
    expect(ciVerdict('.', () => ok('abc123 chore: no pr here\n'))).toMatchObject({ state: 'none' });
    expect(ciVerdict('.', (cmd) => (cmd === 'git' ? ok('abc123 x (#7)\n') : { ok: false, stdout: '' }))).toMatchObject({ state: 'none' });

    const base = { lintOk: true, localOk: true, localRan: 3 };
    const pass = (suiteMs) => ({ state: 'success', detail: 'CI passed', suiteMs });
    expect(testsLintVerdict({ ...base, ci: pass(600000) }).status).toBe('green');
    expect(testsLintVerdict({ ...base, ci: pass(SUITE_MS_LIMIT + 1) })).toMatchObject({ status: 'yellow', suiteMs: SUITE_MS_LIMIT + 1 });
    expect(testsLintVerdict({ ...base, ci: pass(null) }).status).toBe('green');
    expect(testsLintVerdict({ ...base, ci: { state: 'failure', detail: 'CI red' } }).status).toBe('red');
    expect(testsLintVerdict({ ...base, ci: { state: 'none', detail: 'no pr' } })).toMatchObject({ status: 'yellow', note: expect.stringMatching(/full suite was not run/) });
    expect(testsLintVerdict({ ...base, localOk: false, ci: pass(1) }).status).toBe('red');
    expect(testsLintVerdict({ ...base, lintOk: false, ci: pass(1) }).status).toBe('red');
    expect(testsLintVerdict({ lintOk: true, localOk: true, localRan: 0, ci: pass(1) }).note).toMatch(/no test file changed/);
  });

  it('locally only the test files changed since the last audit run', () => {
    const root = tree({ 'a/x.js': '', 'a/x.test.js': '', 'a/y.test.js': '', 'a/z.js': '', 'a/note.md': '' });
    const exec = () => ({ ok: true, stdout: 'a/x.js\n\na/y.test.js\na/z.js\na/note.md\na/deleted.test.js\na/x.test.js\n' });
    expect(changedTestFiles(root, '2026-01-01T00:00:00Z', exec)).toEqual(['a/x.test.js', 'a/y.test.js']);
    expect(changedTestFiles(root, null, () => ({ ok: false, stdout: '' }))).toEqual([]);
    fs.rmSync(root, { recursive: true, force: true });
  });

  // 408 changed files made one call of 25,000 characters: cmd.exe refused it, no test ran (audit v0.470.0, 2026-12-31).
  it('runs many test files in packages that fit one command line', () => {
    const files = Array.from({ length: 408 }, (_, n) => `plugins/devops/hooks/some-event/some.hook.name.${n}.test.js`);
    const packs = testPackages(files);
    expect(packs.length).toBeGreaterThan(1);
    expect(packs.flat()).toEqual(files);
    for (const p of packs) expect(['npx', 'vitest', 'run', ...p].join(' ').length).toBeLessThan(8191);
    expect(testPackages([])).toEqual([]);
    const calls = [];
    const red = runTestFiles('/r', files, (cmd, args) => { calls.push(args.length - 2); return { ok: calls.length !== 2, code: 1, ms: 5, stdout: 'x', stderr: '' }; });
    expect(calls).toHaveLength(packs.length);
    expect(red).toMatchObject({ ran: 408, ok: false });
    expect(red.findings).toHaveLength(1);
  });

  it('time used up is not a failed test', () => {
    const files = Array.from({ length: 300 }, (_, n) => `plugins/devops/hooks/some-event/some.hook.name.${n}.test.js`);
    let n = 0;
    const r = runTestFiles('/r', files, () => (n++ ? { ok: false, code: null, ms: 1, stdout: '', stderr: '', error: 'timeout after 5 ms' } : { ok: true, code: 0, ms: 1, stdout: '', stderr: '' }));
    expect(r.ok).toBe(true);
    expect(r.ran).toBe(testPackages(files)[0].length);
    expect(r.findings[0].msg).toMatch(/not run locally/);
  });

  it('size trend holds a configurable byte budget per area', () => {
    const now = { skills: { bytes: 1080 }, hooks: { bytes: 1080 }, deepKnowledge: { bytes: 1120 }, agents: { bytes: 5 } };
    const prev = { skills: { bytes: 1000 }, hooks: { bytes: 1000 }, deepKnowledge: { bytes: 1000 }, agents: { bytes: 0 } };
    expect(SIZE_TREND_CONFIG.maxGrowth).toBe(0.1);
    const def = sizeTrend('.', { previousSizes: prev, now });
    expect(def.status).toBe('yellow');
    expect(def.findings.map((f) => f.msg.split(' ')[0])).toEqual(['deepKnowledge']);
    const tight = sizeTrend('.', { previousSizes: prev, now, config: { maxGrowth: 0.1, areas: { hooks: { maxGrowth: 0.05 } } } });
    expect(tight.findings.map((f) => f.msg.split(' ')[0])).toEqual(['hooks', 'deepKnowledge']);
    expect(sizeTrend('.', { previousSizes: prev, now, config: { maxGrowth: 0.2, areas: {} } }).status).toBe('green');
  });

  it('size trend flags growth over 10 percent against the previous audit', () => {
    const root = tree({ 'plugins/devops/skills/foo/SKILL.md': 'x'.repeat(2000) });
    const green = sizeTrend(root, { previousSizes: { skills: { bytes: 1950 }, hooks: { bytes: 0 }, deepKnowledge: { bytes: 0 } } });
    expect(green.status).toBe('green');
    const yellow = sizeTrend(root, { previousSizes: { skills: { bytes: 1000 } } });
    expect(yellow.status).toBe('yellow');
    expect(sizeTrend(root, { previousSizes: null }).findings[0].msg).toMatch(/baseline/);
    fs.rmSync(root, { recursive: true, force: true });
  });
});

describe('plugin-audit footprint parsing', () => {
  it('parses folded frontmatter descriptions', () => {
    const fm = frontmatter('---\nname: x\nversion: 1\ndescription: >-\n  one two\n  three\n---\nbody');
    expect(fm.name).toBe('x');
    expect(fm.description).toBe('one two three');
  });
  it('counts registerTool head text but not the handler', () => {
    const items = mcpToolsOfSource('registerTool("t1", "Title", "A description", { a: z.string().describe("desc a") }, async (p) => { return "handler body ignored ".repeat(50); });', 'x.js');
    expect(items).toHaveLength(1);
    expect(items[0].id).toBe('t1');
    expect(items[0].chars).toBeLessThan(120);
  });
});

describe('plugin-audit hook command paths and MCP deps', () => {
  it('extracts the script path from quoted commands with args', () => {
    expect(hookCommandPath('node "${CLAUDE_PLUGIN_ROOT}/hooks/dispatch/dispatch.js" PreToolUse')).toBe('hooks/dispatch/dispatch.js');
    expect(hookCommandPath('node ${CLAUDE_PLUGIN_ROOT}/hooks/a.js')).toBe('hooks/a.js');
    expect(hookCommandPath('echo hi')).toBeNull();
  });

  it('wiring does not report quoted existing hook files as missing', () => {
    const root = tree({
      'plugins/devops/hooks/hooks.json': JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ command: 'node "${CLAUDE_PLUGIN_ROOT}/hooks/dispatch/dispatch.js" PreToolUse' }] }] } }),
      'plugins/devops/hooks/dispatch/dispatch.js': '',
    });
    const r = wiring(root);
    expect(r.findings.filter((f) => /missing/.test(f.msg))).toEqual([]);
  });

  it('detects MCP servers without node_modules', () => {
    const root = tree({
      'plugins/devops/mcp-server/package.json': '{}',
      'plugins/other/mcp-server/package.json': '{}',
      'plugins/other/mcp-server/node_modules/.keep': '',
    });
    expect(mcpDepsMissing(root).map((d) => path.relative(root, d).replace(/\\/g, '/'))).toEqual(['plugins/devops/mcp-server']);
  });

  it('branches check: a partial orphan-scan report is yellow with the counts, no report is skipped', () => {
    const partial = { reposScanned: 2, reposTotal: 5, unchecked: ['/r/c'], unitsScanned: 30, unitsTotal: 80, incompleteFolders: 4, budgetMs: 180000 };
    const y = branchesFromReport({ repos: [{ atRisk: [], parked: [], landedLeftovers: 0 }], partial });
    expect(y.status).toBe('yellow');
    expect(y.findings[0].msg).toMatch(/partial: scanned 2 of 5 repo\(s\), 30 of 80 .*4 worktree folder\(s\) cut short.*unchecked.*\/r\/c/);
    expect(y.metrics).toMatchObject({ partial: true, reposScanned: 2, reposTotal: 5, unitsScanned: 30, unitsTotal: 80 });
    expect(branchesFromReport({ repos: [{ atRisk: [], landedLeftovers: 0 }], partial: { ...partial, inProgress: true } }).findings[0].msg).toMatch(/stopped before it finished/);
    expect(branchesFromReport({ repos: [{ atRisk: [], landedLeftovers: 0 }] }).status).toBe('green');
    expect(branchesFromReport(null, 'timeout after 240000 ms').status).toBe('skipped');
  });
});
