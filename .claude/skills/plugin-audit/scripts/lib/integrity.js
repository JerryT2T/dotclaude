'use strict';
/**
 * @module plugin-audit/integrity
 * @version 0.1.0
 * @description The 12 integrity checks of the plugin audit. Every check
 *   returns { id, title, status: green|yellow|red|skipped, findings:[{msg,
 *   file?, line?}], durationMs } and never throws (a crash becomes `skipped`).
 *     tests-lint, generated, manifest, references, wiring, mcp-boot,
 *     install-parity, eval-coverage, cc-currency (filled by the research
 *     agent), deps, stale-knowledge, size-trend.
 *   Rules produce the findings; no model is involved here.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { hookCommandPath, run, git, walk, readText, readJson, rel, cmpSemver, check, timed } = require('./util');
const { frontmatter } = require('./footprint');

const MAX_FINDINGS = 40;

function cap(findings, total) {
  if (findings.length <= MAX_FINDINGS) return findings;
  return [...findings.slice(0, MAX_FINDINGS), { msg: `... ${findings.length - MAX_FINDINGS} more (${total || findings.length} total)` }];
}

function plugins(root) {
  try { return fs.readdirSync(path.join(root, 'plugins'), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); } catch { return []; }
}

function mdFiles(root) {
  return walk(path.join(root, 'plugins'), (p) => p.endsWith('.md') && !/[\\/](evals)[\\/]/.test(p));
}

function lineOf(text, index) { return text.slice(0, index).split('\n').length; }

// ---------------------------------------------------------------- 1 tests+lint
// MCP server dirs (plugins/<name>/mcp-server) that declare a package.json but have no node_modules.
function mcpDepsMissing(root) {
  return plugins(root)
    .map((p) => path.join(root, 'plugins', p, 'mcp-server'))
    .filter((d) => fs.existsSync(path.join(d, 'package.json')) && !fs.existsSync(path.join(d, 'node_modules')));
}

function testsLint(root, { skipTests, since }) {
  if (skipTests) return check('tests-lint', 'Tests + Lint', 'skipped', [{ msg: 'skipped by --skip-tests' }]);
  const findings = [];
  const missingDeps = mcpDepsMissing(root);
  if (missingDeps.length) {
    if (!run('npm', ['--version'], { cwd: root, timeout: 30000 }).ok) {
      return check('tests-lint', 'Tests + Lint', 'skipped', [{ msg: `MCP server dependencies missing (${missingDeps.map((d) => rel(root, d)).join(', ')}) and npm is unavailable to install them` }]);
    }
    for (const d of missingDeps) {
      const inst = run('npm', ['install', '--prefix', d, '--no-audit', '--no-fund', '--no-package-lock'], { cwd: root, timeout: 300000 });
      if (!inst.ok) return check('tests-lint', 'Tests + Lint', 'skipped', [{ msg: `MCP server dependencies missing in ${rel(root, d)} and npm install failed (exit ${inst.code}); tests would fail on imports, not on code` }]);
    }
  }
  const lint = run('npm', ['run', 'lint'], { cwd: root, timeout: 300000 });
  if (!lint.ok) findings.push({ msg: `npm run lint failed (exit ${lint.code}): ${(lint.stdout + lint.stderr).trim().split('\n').slice(-6).join(' | ')}` });
  // The full suite is CI's job (it outgrew the audit's limit: 2195 s locally):
  // the CI status of this commit is the main signal, and locally only the
  // test files changed since the last audit run.
  const ci = ciVerdict(root);
  const files = changedTestFiles(root, since);
  let local = { ran: 0, ok: true, ms: 0 };
  if (files.length) {
    local = runTestFiles(root, files);
    findings.push(...local.findings);
  }
  const verdict = testsLintVerdict({ lintOk: lint.ok, localOk: local.ok, localRan: local.ran, ci });
  findings.push({ msg: verdict.note });
  if (verdict.suiteMs !== null && verdict.suiteMs > SUITE_MS_LIMIT) findings.push({ msg: `the full suite takes ${Math.round(verdict.suiteMs / 1000)} s in CI, above the ${SUITE_MS_LIMIT / 1000} s threshold - split or trim the slowest tests` });
  const r = check('tests-lint', 'Tests + Lint', verdict.status, findings);
  r.metrics = { lintMs: lint.ms, localTestFiles: local.ran, localTestMs: local.ms, ci: ci.state, suiteMs: verdict.suiteMs, suiteMsLimit: SUITE_MS_LIMIT };
  return r;
}

const TEST_TIMEOUT_MS = 900000;
/** Longest file list of one vitest call: Windows' cmd.exe (npx is npx.cmd) takes 8191 characters a line. */
const TEST_ARGS_CHARS = 6000;

/** Split a file list into packages whose joined length fits one command line. */
function testPackages(files, max = TEST_ARGS_CHARS) {
  const out = [];
  let len = Infinity;
  for (const f of files) {
    if (len + f.length + 1 > max) { out.push([]); len = 0; }
    out[out.length - 1].push(f);
    len += f.length + 1;
  }
  return out;
}

/**
 * Run the changed test files, package by package, within TEST_TIMEOUT_MS
 * together. Time used up is no failed test: the rest is named as not run.
 * @returns {{ran:number, ok:boolean, ms:number, findings:Array<{msg:string}>}} `ran` = files of the finished packages
 */
function runTestFiles(root, files, exec = run) {
  const r = { ran: 0, ok: true, ms: 0, findings: [] };
  for (const pack of testPackages(files)) {
    const left = TEST_TIMEOUT_MS - r.ms;
    const t = left > 0 ? exec('npx', ['vitest', 'run', ...pack], { cwd: root, timeout: left }) : { error: 'timeout', ms: 0 };
    r.ms += t.ms;
    if (/^timeout/.test(t.error || '')) {
      r.findings.push({ msg: `time limit of ${TEST_TIMEOUT_MS / 1000} s reached: ${files.length - r.ran} of ${files.length} changed test file(s) not run locally` });
      break;
    }
    r.ran += pack.length;
    if (t.ok) continue;
    r.ok = false;
    r.findings.push({ msg: `npx vitest run (${pack.length} changed test file(s)) failed (exit ${t.code}${t.error ? ', ' + t.error : ''}): ${(t.stdout + t.stderr).trim().split('\n').slice(-6).join(' | ')}` });
  }
  return r;
}

/** The full suite's duration (CI run) above which tests-lint turns yellow, so further growth shows up. */
const SUITE_MS_LIMIT = 1800000;

/**
 * Test files changed since the last audit (`since`, ISO time; none -> 14 days)
 * - the test files themselves, plus the `.test.js` next to a changed source file.
 * @returns {string[]} repo-relative, forward-slash paths that exist
 */
function changedTestFiles(root, since, exec = run) {
  const when = since || new Date(Date.now() - 14 * 86400000).toISOString();
  const r = exec('git', ['log', `--since=${when}`, '--name-only', '--format=', '--diff-filter=AM'], { cwd: root, timeout: 30000 });
  if (!r.ok) return [];
  const out = new Set();
  for (const f of r.stdout.split('\n').map((x) => x.trim()).filter(Boolean)) {
    const test = /\.test\.(js|mjs)$/.test(f) ? f : /\.(js|mjs)$/.test(f) ? f.replace(/\.(js|mjs)$/, '.test.$1') : null;
    if (test && fs.existsSync(path.join(root, test))) out.add(test);
  }
  return [...out].sort();
}

/**
 * The CI result for the commit under audit: the checks of the pull request
 * whose merge commit is HEAD (the subject's `(#N)`), since this repo runs CI
 * on pull requests, not on pushes. `suiteMs` is the span of the checks.
 * @returns {{state:'success'|'failure'|'none', detail:string, suiteMs?:number|null}}
 */
function ciVerdict(root, exec = run) {
  const none = (detail) => ({ state: 'none', detail, suiteMs: null });
  const head = exec('git', ['log', '-1', '--format=%H %s'], { cwd: root, timeout: 30000 });
  if (!head.ok) return none('HEAD could not be read');
  const [sha, ...rest] = head.stdout.trim().split(' ');
  const pr = /\(#(\d+)\)\s*$/.exec(rest.join(' '));
  if (!pr) return none('HEAD names no pull request');
  const view = exec('gh', ['pr', 'view', pr[1], '--json', 'mergeCommit,statusCheckRollup'], { cwd: root, timeout: 60000 });
  if (!view.ok) return none(`pull request #${pr[1]} could not be read`);
  let data;
  try { data = JSON.parse(view.stdout); } catch { return none(`pull request #${pr[1]} gave no JSON`); }
  if (!data.mergeCommit || data.mergeCommit.oid !== sha) return none(`pull request #${pr[1]} is not the merge of HEAD`);
  const rollup = data.statusCheckRollup || [];
  const checks = rollup.map((c) => String(c.conclusion || c.state || '').toUpperCase()).filter(Boolean);
  if (!checks.length) return none(`pull request #${pr[1]} has no checks`);
  const starts = rollup.map((c) => Date.parse(c.startedAt)).filter(Number.isFinite);
  const ends = rollup.map((c) => Date.parse(c.completedAt)).filter(Number.isFinite);
  const suiteMs = starts.length && ends.length ? Math.max(0, Math.max(...ends) - Math.min(...starts)) : null;
  const bad = checks.filter((c) => !['SUCCESS', 'SKIPPED', 'NEUTRAL'].includes(c));
  return bad.length
    ? { state: 'failure', detail: `CI of pull request #${pr[1]} is not green (${bad.length} of ${checks.length} checks)`, suiteMs }
    : { state: 'success', detail: `CI of pull request #${pr[1]} passed for this commit (${checks.length} checks)`, suiteMs };
}

/**
 * Status of the tests+lint check: CI of the commit is the main signal, the
 * locally run changed test files and lint can only make it worse; a CI run
 * above SUITE_MS_LIMIT makes it yellow; no CI result is yellow, never green.
 */
function testsLintVerdict({ lintOk, localOk, localRan, ci }) {
  const suiteMs = ci && Number.isFinite(ci.suiteMs) ? ci.suiteMs : null;
  const local = localRan ? `${localRan} changed test file(s) ${localOk ? 'passed' : 'FAILED'} locally` : 'no test file changed since the last audit';
  if (!lintOk || !localOk) return { status: 'red', suiteMs, note: `${local}${lintOk ? '' : '; lint failed'}.` };
  if (ci && ci.state === 'failure') return { status: 'red', suiteMs, note: `${ci.detail}; ${local}.` };
  if (ci && ci.state === 'success') return { status: suiteMs !== null && suiteMs > SUITE_MS_LIMIT ? 'yellow' : 'green', suiteMs, note: `${ci.detail}; ${local}.` };
  return { status: 'yellow', suiteMs, note: `no CI result for this commit (${ci ? ci.detail : 'not asked'}); ${local} - the full suite was not run.` };
}

// ------------------------------------------------------------------ 2 generated
function generated(root) {
  const findings = [];
  const node = (args) => run('node', args, { cwd: root, timeout: 120000 });
  const dev = path.join(root, 'plugins/devops');
  if (!fs.existsSync(dev)) return check('generated', 'Generated artefacts current', 'skipped', [{ msg: 'plugins/devops missing' }]);
  const readme = node(['plugins/devops/scripts/gen-readme-sections.mjs', '--check', root]);
  if (!readme.ok) findings.push({ msg: 'README / architecture marker blocks are stale (gen-readme-sections --check)', file: 'README.md' });
  const trig = node(['plugins/devops/scripts/gen-trigger-evals.js', '--check']);
  if (!trig.ok) findings.push({ msg: 'evals/triggers differs from cases.json (gen-trigger-evals --check)', file: 'plugins/devops/evals/triggers' });
  // .claude/project-map.md is a local file where git ignores it: the token
  // guard rebuilds it before the first repo-wide search of a session, so a
  // stale copy there is the normal state between sessions, not a defect.
  if (!run('git', ['check-ignore', '-q', '.claude/project-map.md'], { cwd: root, timeout: 30000 }).ok) {
    const pmap = node(['plugins/devops/scripts/gen-project-map.mjs', '--check', root]);
    if (!pmap.ok) findings.push({ msg: '.claude/project-map.md is stale (gen-project-map --check)', file: '.claude/project-map.md' });
  }
  // In place, never on a copy: the generator reads features.json beside the
  // directory to leave gated docs out, and a copy has none (false "stale").
  const dkIndex = node(['plugins/devops/scripts/gen-dk-index.mjs', '--check']);
  if (!dkIndex.ok) findings.push({ msg: 'deep-knowledge/INDEX.md is stale (gen-dk-index --check)', file: 'plugins/devops/deep-knowledge/INDEX.md' });
  return check('generated', 'Generated artefacts current', findings.length ? 'red' : 'green', findings);
}

// ------------------------------------------------------------------- 3 manifest
function manifest(root) {
  const findings = [];
  const versions = {};
  for (const p of plugins(root)) {
    const j = readJson(path.join(root, 'plugins', p, '.claude-plugin/plugin.json'));
    if (j && j.version) versions[p] = j.version;
  }
  const mk = readJson(path.join(root, '.claude-plugin/marketplace.json'), {});
  for (const e of mk.plugins || []) {
    if (versions[e.name] && e.version !== versions[e.name]) findings.push({ msg: `marketplace.json lists ${e.name} ${e.version}, plugin.json says ${versions[e.name]}`, file: '.claude-plugin/marketplace.json' });
  }
  const dev = versions.devops;
  if (mk.metadata && dev && mk.metadata.version !== dev) findings.push({ msg: `marketplace metadata.version ${mk.metadata.version} != devops ${dev}`, file: '.claude-plugin/marketplace.json' });
  const cl = readText(path.join(root, 'CHANGELOG.md')) || '';
  const top = /^## \[(\d+\.\d+\.\d+)\]/m.exec(cl);
  if (top && dev && top[1] !== dev) findings.push({ msg: `CHANGELOG top entry ${top[1]} != plugin.json ${dev}`, file: 'CHANGELOG.md', line: lineOf(cl, top.index) });
  let status = findings.length ? 'red' : 'green';
  const ls = run('git', ['ls-remote', '--tags', 'origin'], { cwd: root, timeout: 30000 });
  const channels = {};
  if (!ls.ok) {
    findings.push({ msg: `git ls-remote --tags origin failed: ${(ls.error || ls.stderr).trim().slice(0, 120)} - tag checks skipped` });
    if (status === 'green') status = 'yellow';
  } else {
    const best = { alpha: null, beta: null, stable: null, bare: null };
    for (const line of ls.stdout.split('\n')) {
      const m = /refs\/tags\/(?:(alpha|beta|stable)\/)?v(\d+\.\d+\.\d+)$/.exec(line.trim());
      if (!m) continue;
      const k = m[1] || 'bare';
      if (!best[k] || cmpSemver(m[2], best[k]) > 0) best[k] = m[2];
    }
    Object.assign(channels, best);
    if (dev && best.alpha && cmpSemver(dev, best.alpha) > 0) { findings.push({ msg: `plugin.json ${dev} is ahead of the newest alpha tag ${best.alpha} (unreleased)` }); if (status === 'green') status = 'yellow'; }
    if (dev && best.alpha && cmpSemver(dev, best.alpha) < 0) { findings.push({ msg: `plugin.json ${dev} is BEHIND the newest alpha tag ${best.alpha} (stale checkout - sync with origin/main and rerun)` }); if (status === 'green') status = 'yellow'; }
    if (best.stable && best.bare && best.stable !== best.bare) { findings.push({ msg: `stable tag ${best.stable} != bare alias ${best.bare}` }); if (status === 'green') status = 'yellow'; }
    for (const [hi, lo] of [['alpha', 'beta'], ['beta', 'stable']]) {
      if (best[hi] && best[lo] && cmpSemver(best[lo], best[hi]) > 0) { findings.push({ msg: `${lo} tag ${best[lo]} is newer than ${hi} ${best[hi]} (channel order broken)` }); status = 'red'; }
    }
  }
  const r = check('manifest', 'Manifest / version / tags', status, findings);
  r.metrics = { versions, channels };
  return r;
}

// ----------------------------------------------------------------- 4 references
/** Backtick file references (`dir/file.ext`) of a doc text; placeholders (<x>, *, {x}), URLs, `.claude/...` and `docs/...` never match. */
function extractPaths(text) {
  const out = [];
  for (const m of text.matchAll(/`([A-Za-z0-9_.@/-]+\/[A-Za-z0-9_.@/-]*\.(?:js|mjs|md|json|py|sh))`/g)) {
    const p = m[1];
    if (/YYYY|NN|^\.|^(?:attachments|docs)\//.test(p)) continue;
    out.push({ p, index: m.index });
  }
  return out;
}

/**
 * Does the backtick reference `p` of a doc in `dir` resolve? The way the docs
 * mean it: relative to the doc or any parent up to the repo root, the repo
 * root, a plugin root, its skills / scripts / mcp-server / mcp-server/ship /
 * hooks / hooks/lib dirs, or any of `extraBases`.
 */
function refResolves(root, dir, p, extraBases = []) {
  const up = []; for (let d = dir; d.length >= root.length; d = path.dirname(d)) up.push(d);
  const pls = plugins(root).map((pl) => path.join(root, 'plugins', pl));
  const sub = ['skills', 'scripts', 'mcp-server', 'hooks', 'hooks/lib'].flatMap((d) => pls.map((pl) => path.join(pl, d)));
  return [...up, root, ...pls, ...sub, ...extraBases].some((b) => fs.existsSync(path.join(b, p)));
}

/** Docs whose backtick file references are checked: skills and deep-knowledge (not evals). */
function knowledgeDocs(root) {
  return walk(path.join(root, 'plugins'), (f) => f.endsWith('.md') && /[\\/](deep-knowledge|skills)[\\/]/.test(f) && !/[\\/]evals[\\/]/.test(f));
}

/** Findings for dead backtick file references of one doc text (code blocks are example paths and skipped). */
function deadDocRefs(root, file, text, label, extraBases = []) {
  const scanned = text.replace(/```[\s\S]*?```/g, (b) => b.replace(/[^\n]/g, ' '));
  const out = [];
  for (const { p, index } of extractPaths(scanned)) {
    if (!refResolves(root, path.dirname(file), p, extraBases)) out.push({ msg: `dead file reference \`${p}\``, file: label, line: lineOf(scanned, index) });
  }
  return out;
}

function checkReferences(root) {
  const findings = [];
  const skillNames = new Set(); const agentNames = new Set();
  for (const p of plugins(root)) {
    try { fs.readdirSync(path.join(root, 'plugins', p, 'skills'), { withFileTypes: true }).filter((d) => d.isDirectory()).forEach((d) => skillNames.add(d.name)); } catch { /* none */ }
    try { fs.readdirSync(path.join(root, 'plugins', p, 'agents')).filter((f) => f.endsWith('.md')).forEach((f) => agentNames.add(f.replace(/\.md$/, ''))); } catch { /* none */ }
  }
  let legacy = new Set();
  let skillNamesLib = null;
  try { skillNamesLib = require(path.join(root, 'plugins/devops/hooks/lib/skill-names.js')); } catch { /* optional */ }
  if (skillNamesLib) {
    legacy = new Set([...Object.keys(skillNamesLib.RENAMED || {}), ...Object.keys(skillNamesLib.FOLDED || {})]);
    for (const [k, v] of Object.entries(skillNamesLib.RENAMED || {})) if (!skillNames.has(v)) findings.push({ msg: `skill-names RENAMED ${k} -> ${v}: target skill does not exist`, file: 'plugins/devops/hooks/lib/skill-names.js' });
    for (const [k, v] of Object.entries(skillNamesLib.FOLDED || {})) if (!skillNames.has(v.skill)) findings.push({ msg: `skill-names FOLDED ${k} -> ${v.skill}: target skill does not exist`, file: 'plugins/devops/hooks/lib/skill-names.js' });
  }
  for (const f of mdFiles(root)) {
    const text = readText(f) || '';
    const relf = rel(root, f);
    const pm = /^plugins\/([^/]+)\//.exec(relf);
    const pluginDir = pm ? path.join(root, 'plugins', pm[1]) : root;
    const scanned = text.replace(/```[\s\S]*?```/g, (b) => b.replace(/[^\n]/g, ' '));
    for (const m of scanned.matchAll(/\{PLUGIN_ROOT\}\/([A-Za-z0-9_./@-]+)/g)) {
      const p = m[1].replace(/[.,;:)]+$/, '');
      if (/[<*{$]|YYYY|NN/.test(p) || !p.includes('/') && !/\.\w+$/.test(p)) continue;
      if (!fs.existsSync(path.join(pluginDir, p))) findings.push({ msg: `{PLUGIN_ROOT}/${p} does not exist`, file: relf, line: lineOf(scanned, m.index) });
    }
    for (const m of scanned.matchAll(/\]\(([^)\s#]+?)(?:#[^)\s]*)?\)/g)) {
      const l = m[1];
      if (/^(https?:|mailto:|\/|[A-Za-z]:|<|\{)/.test(l) || !/\.md$/.test(l)) continue;
      if (!fs.existsSync(path.resolve(path.dirname(f), l))) findings.push({ msg: `relative link ${l} does not resolve`, file: relf, line: lineOf(scanned, m.index) });
    }
    for (const m of scanned.matchAll(/(?<![:\w-])(?<!<!--)(devops|local-llm):([a-z][a-z0-9-]+)\b(?!:)/g)) {
      const n = m[2];
      // `[devops:handoff]` is a brief marker of a side session, not a name; `[devops:x](…)` is a link text and stays checked
      const end = m.index + m[0].length;
      if (scanned[m.index - 1] === '[' && scanned[end] === ']' && scanned[end + 1] !== '(') continue;
      if (skillNames.has(n) || agentNames.has(n) || legacy.has(n)) continue;
      if (/^(mcp|plugin)/.test(n)) continue;
      findings.push({ msg: `${m[1]}:${n} names no skill or agent`, file: relf, line: lineOf(scanned, m.index) });
    }
  }
  for (const f of knowledgeDocs(root)) findings.push(...deadDocRefs(root, f, readText(f) || '', rel(root, f)));
  return findings;
}

function references(root) {
  const f = checkReferences(root);
  const status = f.length === 0 ? 'green' : f.length > 10 ? 'red' : 'yellow';
  return check('references', 'Reference integrity', status, cap(f, f.length), { metrics: { total: f.length } });
}

// --------------------------------------------------------------------- 5 wiring
function wiring(root) {
  const findings = [];
  const registered = new Set();
  for (const p of plugins(root)) {
    const base = path.join(root, 'plugins', p);
    // hooks.json plus the dispatcher manifest (the per-hook roster behind it)
    const cfgs = [readJson(path.join(base, 'hooks/hooks.json')), readJson(path.join(base, 'hooks/dispatch/manifest.json'))].filter((c) => c && c.hooks);
    for (const groups of cfgs.flatMap((c) => Object.values(c.hooks))) {
      for (const g of groups) {
        for (const h of g.hooks || []) {
          const hp = hookCommandPath(h.command);
          if (!hp) continue;
          registered.add(path.join(base, hp));
          if (!fs.existsSync(path.join(base, hp))) findings.push({ msg: `hooks.json registers ${hp} but the file is missing`, file: rel(root, path.join(base, 'hooks/hooks.json')) });
        }
      }
    }
  }
  const textFiles = walk(root, (p) => /\.(js|mjs|md|json|py|sh|html)$/.test(p) && !/\.test\.js$/.test(p) && !/(^|\/)(\.claude\/worktrees|docs\/concepts|__fixtures__)\//.test(rel(root, p)) &&!/CHANGELOG\.md$/.test(p));
  const cache = new Map();
  const content = (f) => { if (!cache.has(f)) cache.set(f, readText(f) || ''); return cache.get(f); };
  const referencedElsewhere = (file) => {
    const stem = path.basename(file).replace(/\.[^.]+$/, '');
    const base = path.basename(file);
    for (const f of textFiles) {
      if (f === file) continue;
      const c = content(f);
      if (c.includes(base) || c.includes(`/${stem}'`) || c.includes(`/${stem}"`) || c.includes(`./${stem}`) || c.includes(`'${stem}'`)) return true;
    }
    return false;
  };
  for (const p of plugins(root)) {
    const base = path.join(root, 'plugins', p);
    const hookFiles = walk(path.join(base, 'hooks'), (f) => /\.(js|mjs)$/.test(f) && !/\.test\.js$/.test(f) && !/[\\/]lib[\\/]/.test(f));
    for (const f of hookFiles) if (!registered.has(f) && !referencedElsewhere(f)) findings.push({ msg: 'hook file is neither registered in hooks.json nor referenced anywhere (orphan candidate)', file: rel(root, f) });
    const scripts = walk(path.join(base, 'scripts'), (f) => /\.(js|mjs|py|sh)$/.test(f) && !/\.test\.js$/.test(f) && path.dirname(f) === path.join(base, 'scripts'));
    for (const f of scripts) if (!referencedElsewhere(f)) findings.push({ msg: 'script is referenced nowhere else (orphan candidate)', file: rel(root, f) });
  }
  const missing = findings.filter((f) => /missing/.test(f.msg)).length;
  return check('wiring', 'Hook / script wiring', missing ? 'red' : findings.length ? 'yellow' : 'green', cap(findings, findings.length));
}

// ------------------------------------------------------------------- 6 mcp-boot
function mcpBoot(root) {
  const probe = path.join(root, 'plugins/devops/scripts/mcp-boot-probe.js');
  if (!fs.existsSync(probe)) return check('mcp-boot', 'MCP boot probe', 'skipped', [{ msg: 'mcp-boot-probe.js missing' }]);
  if (!fs.existsSync(path.join(root, 'plugins/devops/mcp-server/node_modules'))) {
    return check('mcp-boot', 'MCP boot probe', 'skipped', [{ msg: 'no node_modules next to the MCP servers in this checkout; the probe would create a junction into it (unsafe in worktrees)' }]);
  }
  const r = run('node', [probe, '--budget-ms', '5000'], { cwd: root, timeout: 180000 });
  const findings = [];
  for (const line of r.stdout.split('\n')) {
    try { const j = JSON.parse(line); if (!j.ok) findings.push({ msg: `server ${j.server} failed or exceeded the budget (${j.ms} ms${j.error ? ', ' + j.error : ''})` }); } catch { /* not a result line */ }
  }
  if (!r.ok && !findings.length) findings.push({ msg: `probe exited ${r.code}: ${(r.stderr || r.error || '').trim().slice(0, 160)}` });
  return check('mcp-boot', 'MCP boot probe', findings.length ? 'red' : 'green', findings);
}

// -------------------------------------------------------------- 7 install-parity
function installParity(root) {
  const findings = [];
  let status = 'green';
  const script = path.join(root, 'plugins/devops/scripts/deploy-parity.js');
  if (fs.existsSync(script)) {
    const tmp = path.join(os.tmpdir(), `plugin-audit-parity-${process.pid}.json`);
    const parityTrees = () => (git(['worktree', 'list', '--porcelain'], root) || '').split('\n').filter((l) => l.startsWith('worktree ') && /devops-parity-/.test(l)).map((l) => l.slice(9));
    const before = new Set(parityTrees());
    const r = run('node', [script, '--cwd', root, '--out', tmp, '--timeout-sec', '240'], { cwd: root, timeout: 300000 });
    // deploy-parity leaves its (locked, already deleted) temp worktree registered: drop only the ones this run created.
    for (const t of parityTrees()) if (!before.has(t)) { git(['worktree', 'unlock', t], root); git(['worktree', 'remove', '--force', t], root); }
    git(['worktree', 'prune'], root);
    const j = readJson(tmp) || (() => { try { return JSON.parse(r.stdout.trim().split('\n').pop()); } catch { return null; } })();
    try { fs.rmSync(tmp, { force: true }); } catch { /* best effort */ }
    const st = j && (j.status || j.result);
    if (st === 'failed') { status = 'red'; findings.push({ msg: `deploy-parity build failed: ${String(j.reason || j.summary || '').slice(0, 160)}` }); }
    else if (st === 'inconclusive') { status = 'yellow'; findings.push({ msg: `deploy-parity inconclusive: ${String(j.reason || (j.outputTail || '').slice(-160))}` }); }
    else if (st === 'skipped') findings.push({ msg: `deploy-parity skipped (${j.reason || 'disabled in devops-config'})` });
    else if (!st) { status = 'yellow'; findings.push({ msg: `deploy-parity gave no result (exit ${r.code})` }); }
  }
  const cacheBase = path.join(os.homedir(), '.claude/plugins/cache/dotclaude/devops');
  let installed = [];
  try { installed = fs.readdirSync(cacheBase).filter((v) => /^\d+\.\d+\.\d+$/.test(v)).sort(cmpSemver); } catch { /* not installed */ }
  const src = (readJson(path.join(root, 'plugins/devops/.claude-plugin/plugin.json')) || {}).version;
  if (installed.length && src) {
    const newest = installed[installed.length - 1];
    if (cmpSemver(newest, src) < 0) { findings.push({ msg: `installed cache has devops ${newest}, source is ${src} (expected on the stable pin until promotion)` }); if (status === 'green') status = 'yellow'; }
  }
  return check('install-parity', 'Install / deploy parity', status, findings);
}

// --------------------------------------------------------------- 8 eval-coverage
function evalCoverage(root) {
  const findings = [];
  const skills = path.join(root, 'plugins/devops/skills');
  let names = [];
  try { names = fs.readdirSync(skills, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); } catch { return check('eval-coverage', 'Eval coverage', 'skipped', [{ msg: 'no devops skills dir' }]); }
  for (const n of names) if (!fs.existsSync(path.join(root, 'plugins/devops/evals/skills', n))) findings.push({ msg: `skill ${n} has no evals/skills/${n}`, file: `plugins/devops/skills/${n}/SKILL.md` });
  return check('eval-coverage', 'Eval coverage', findings.length ? 'yellow' : 'green', findings, { metrics: { skills: names.length, uncovered: findings.length } });
}

// ---------------------------------------------------------------- 9 cc-currency
function ccCurrency() {
  return check('cc-currency', 'Claude Code currency', 'skipped', [{ msg: 'filled by research agent' }]);
}

// ---------------------------------------------------------------------- 10 deps
function deps(root) {
  const findings = [];
  let status = 'green';
  const netErr = (r) => /ENOTFOUND|ECONN|EAI_AGAIN|network|ETIMEDOUT|timeout|registry/i.test(`${r.stderr}${r.error || ''}`);
  const out = run('npm', ['outdated', '--json'], { cwd: root, timeout: 120000 });
  if (!out.stdout.trim() && (out.error || netErr(out))) { status = 'yellow'; findings.push({ msg: `npm outdated unavailable: ${(out.error || out.stderr).trim().slice(0, 120)}` }); }
  else {
    try {
      const o = JSON.parse(out.stdout || '{}');
      for (const [name, v] of Object.entries(o)) {
        const major = v.current && v.latest && String(v.current).split('.')[0] !== String(v.latest).split('.')[0];
        if (major) { findings.push({ msg: `${name} ${v.current} -> ${v.latest} (major behind)`, file: 'package.json' }); status = 'yellow'; }
      }
    } catch { /* ignore unparsable */ }
  }
  const aud = run('npm', ['audit', '--json'], { cwd: root, timeout: 120000 });
  try {
    const a = JSON.parse(aud.stdout || '{}');
    const sev = (a.metadata && a.metadata.vulnerabilities) || {};
    if (a.error) { if (status === 'green') status = 'yellow'; findings.push({ msg: `npm audit unavailable: ${String(a.error.summary || a.error.code).slice(0, 120)}` }); }
    else {
      const hi = (sev.high || 0) + (sev.critical || 0);
      const lo = (sev.moderate || 0) + (sev.low || 0);
      if (hi) { status = 'red'; findings.push({ msg: `npm audit: ${hi} high/critical vulnerabilities` }); }
      else if (lo) { if (status === 'green') status = 'yellow'; findings.push({ msg: `npm audit: ${lo} moderate/low vulnerabilities` }); }
    }
  } catch { if (status === 'green') status = 'yellow'; findings.push({ msg: `npm audit gave no JSON (${(aud.error || aud.stderr).trim().slice(0, 100)})` }); }
  return check('deps', 'Dependencies', status, findings);
}

// ------------------------------------------------------------ 11 stale-knowledge
function memoryDir(root) {
  const mangled = path.resolve(root).replace(/[^A-Za-z0-9]/g, '-');
  return path.join(os.homedir(), '.claude/projects', mangled, 'memory');
}

function staleKnowledge(root, { memoryRoot } = {}) {
  const findings = [];
  const home = [path.join(root, 'plugins/devops/hooks'), path.join(os.homedir(), '.claude')];
  const dks = knowledgeDocs(root);
  for (const f of dks) findings.push(...deadDocRefs(root, f, readText(f) || '', rel(root, f), home));
  const mem = memoryRoot || memoryDir(root);
  let memFiles = [];
  try { memFiles = fs.readdirSync(mem).filter((n) => n.endsWith('.md')); } catch { /* no memory dir */ }
  for (const n of memFiles) findings.push(...deadDocRefs(root, path.join(mem, n), readText(path.join(mem, n)) || '', `memory/${n}`, home));
  const status = findings.length === 0 ? 'green' : findings.length > 15 ? 'red' : 'yellow';
  return check('stale-knowledge', 'Stale knowledge', status, cap(findings, findings.length), { metrics: { total: findings.length, docs: dks.length, memoryFiles: memFiles.length } });
}

// ------------------------------------------------------------------ 12 size-trend
function sizeMetrics(root) {
  const group = (files) => files.reduce((a, f) => {
    const t = readText(f) || '';
    a.bytes += Buffer.byteLength(t); a.lines += t.split('\n').length; a.files++;
    return a;
  }, { files: 0, bytes: 0, lines: 0 });
  const all = (re, filter = () => true) => plugins(root).flatMap((p) => walk(path.join(root, 'plugins', p), (f) => re.test(f) && filter(f)));
  return {
    skills: group(all(/[\\/]skills[\\/][^\\/]+[\\/]SKILL\.md$/)),
    hooks: group(all(/[\\/]hooks[\\/].+\.(js|mjs)$/, (f) => !/\.test\.js$/.test(f))),
    deepKnowledge: group(all(/[\\/]deep-knowledge[\\/].+\.md$/)),
    agents: group(all(/[\\/]agents[\\/][^\\/]+\.md$/)),
  };
}

/**
 * Byte budget per area: an area growing more than `maxGrowth` (fraction)
 * since the last audit turns size-trend yellow (a ship warning). `areas`
 * overrides the default for one area, e.g. { hooks: { maxGrowth: 0.05 } }.
 */
const SIZE_TREND_CONFIG = { maxGrowth: 0.1, areas: {} };

function sizeTrend(root, { previousSizes, config = SIZE_TREND_CONFIG, now = sizeMetrics(root) }) {
  const findings = [];
  let status = 'green';
  if (!previousSizes) findings.push({ msg: 'no previous audit - baseline recorded' });
  else {
    for (const k of Object.keys(now)) {
      const prev = previousSizes[k]; if (!prev || !prev.bytes) continue;
      const budget = (config.areas && config.areas[k] && config.areas[k].maxGrowth) ?? config.maxGrowth;
      const growth = (now[k].bytes - prev.bytes) / prev.bytes;
      if (growth > budget) { status = 'yellow'; findings.push({ msg: `${k} grew ${(growth * 100).toFixed(1)}% since the last audit, over its budget of ${(budget * 100).toFixed(0)}% (${prev.bytes} -> ${now[k].bytes} bytes)` }); }
    }
  }
  return check('size-trend', 'Size trend', status, findings, { metrics: { sizes: now, maxGrowth: config.maxGrowth } });
}

/**
 * Run all 12 checks.
 * @param {{root?:string, skipTests?:boolean, previousSizes?:object, only?:string[], memoryRoot?:string, since?:string}} opts
 */
async function runIntegrity({ root = process.cwd(), skipTests = false, previousSizes = null, only, memoryRoot, since } = {}) {
  const defs = [
    ['tests-lint', 'Tests + Lint', () => testsLint(root, { skipTests, since })],
    ['generated', 'Generated artefacts current', () => generated(root)],
    ['manifest', 'Manifest / version / tags', () => manifest(root)],
    ['references', 'Reference integrity', () => references(root)],
    ['wiring', 'Hook / script wiring', () => wiring(root)],
    ['mcp-boot', 'MCP boot probe', () => mcpBoot(root)],
    ['install-parity', 'Install / deploy parity', () => installParity(root)],
    ['eval-coverage', 'Eval coverage', () => evalCoverage(root)],
    ['cc-currency', 'Claude Code currency', () => ccCurrency()],
    ['deps', 'Dependencies', () => deps(root)],
    ['stale-knowledge', 'Stale knowledge', () => staleKnowledge(root, { memoryRoot })],
    ['size-trend', 'Size trend', () => sizeTrend(root, { previousSizes })],
  ];
  const out = [];
  for (const [id, title, fn] of defs) {
    if (only && !only.includes(id)) continue;
    out.push(await timed(id, title, fn));
  }
  return out;
}

module.exports = { runIntegrity, refResolves, extractPaths, deadDocRefs, checkReferences, references, ciVerdict, testsLintVerdict, changedTestFiles, testPackages, runTestFiles, SUITE_MS_LIMIT, staleKnowledge, sizeMetrics, sizeTrend, SIZE_TREND_CONFIG, wiring, manifest, frontmatter, git, mcpDepsMissing };
