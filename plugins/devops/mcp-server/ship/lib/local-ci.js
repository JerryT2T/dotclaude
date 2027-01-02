/**
 * @module ship/lib/local-ci
 * @description Private repos test where the session runs, and GitHub leaves that work out.
 *
 *   A private repo pays for every Actions minute, and its CI repeats what the ship just ran. Two halves:
 *
 *   1. ship_build runs the commands of the repo's test jobs itself (runLocalCi) and records every green job for
 *      the exact git tree (test-results.js).
 *   2. ship_release writes `Locally-Green=<head sha>` into the PR body BEFORE the push and `Locally-Green=<tree>`
 *      into the merge commit. The job carries SKIP_IF, which GitHub evaluates without a runner: a job it skips
 *      costs no minute and reports "Success", also as a required check. (`[skip ci]` would leave a required check
 *      pending and block the merge, and would stop every other workflow too.)
 *
 *   The mark names one commit or one tree, so any other state runs on GitHub as before. So does everything
 *   uncertain: a job whose commands cannot be run here, a red run, a repo that is public or whose visibility
 *   GitHub did not tell. The ship never relies on the mark: it only saves a run.
 *
 *   adoptSkip adds SKIP_IF to the test jobs of a private repo in the ship itself, as one commit of its own.
 *   Off: `# local-first: off` in the workflow file, or env DEVOPS_SHIP_LOCAL_FIRST=0 for the whole machine.
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { triggersOf } from "./ci-workflow-guard.js";
import { isPrivateRepo } from "./ci-quota.js";
import { findGreen, normalizeCmd, recordResult, treeKey } from "./test-results.js";

const DIR = ".github/workflows";
export const MARK = "Locally-Green=";
/** No `: ` inside: the line is a plain YAML scalar. */
export const SKIP_IF =
  `\${{ !contains(github.event.pull_request.body || github.event.head_commit.message, format('${MARK}{0}', github.event.pull_request.head.sha || github.event.head_commit.tree_id)) }}`;
const COMMENT = "# Left out when the ship saw exactly this state green on its own machine (devops do-ship, quality-gates.md)";
const OPT_OUT = /#\s*local-first:\s*off\b/i;
const COMMIT_MESSAGE = "ci: leave out test jobs that were already green locally";

/** Is this a private repo whose tests run here first? Unknown visibility: no. */
export function localFirst(cwd, { env = process.env, api } = {}) {
  if (env.DEVOPS_SHIP_LOCAL_FIRST === "0") return false;
  try { return isPrivateRepo(cwd, api ? { api } : {}); } catch { return false; }
}

// ── workflow reading (light YAML; whatever it does not understand runs on GitHub) ──────────────────────────

const indentOf = (l) => /^ */.exec(l)[0].length;
const blank = (l) => !l.trim() || /^\s*#/.test(l);
function scalar(v) {
  const s = v.trim();
  const q = /^(["'])(.*?)\1\s*(?:#.*)?$/.exec(s);
  return q ? q[2] : s.replace(/(^|\s+)#.*$/, "").trim();
}

/** The keys of a block map: `{ key: { inline, body[] , at } }`; `at` is the line's index in `lines`. */
function readMap(lines) {
  const first = lines.find((l) => !blank(l));
  const map = {};
  if (!first) return map;
  const indent = indentOf(first);
  let cur = null;
  lines.forEach((l, at) => {
    if (indentOf(l) === indent && !blank(l)) {
      const m = /^\s*["']?([\w.-]+)["']?\s*:(?:\s+(.*))?$/.exec(l);
      cur = m ? (map[m[1]] = { inline: scalar(m[2] || ""), body: [], at }) : null;
    } else if (cur) cur.body.push(l);
  });
  return map;
}

const valuesOf = (entry) => Object.fromEntries(Object.entries(readMap(entry?.body || [])).map(([k, v]) => [k, v.inline]));

/** The items of a block list, each as the lines of its map. */
function readList(lines) {
  const first = lines.find((l) => !blank(l));
  if (!first || !/^\s*- /.test(first)) return [];
  const indent = indentOf(first);
  const items = [];
  for (const l of lines) {
    if (indentOf(l) === indent && /^\s*- /.test(l)) items.push([l.replace(/^(\s*)-( +)/, "$1 $2")]);
    else if (items.length) items.at(-1).push(l);
  }
  return items;
}

function listOf(entry) {
  if (!entry) return [];
  const inline = entry.inline.replace(/^\[|\]$/g, "").split(",").map((x) => scalar(x)).filter(Boolean);
  return inline.length ? inline : entry.body.filter((l) => !blank(l)).map((l) => scalar(l.replace(/^\s*-\s*/, "")));
}

function stepOf(lines) {
  const m = readMap(lines);
  const block = m.run && /^[|>]/.test(m.run.inline);
  return {
    uses: m.uses?.inline || null,
    run: !m.run ? [] : block ? m.run.body.filter((l) => !blank(l)).map((l) => l.trim()) : [m.run.inline],
    if: m.if?.inline || null,
    env: valuesOf(m.env),
    with: valuesOf(m.with),
    dir: m["working-directory"]?.inline || null,
  };
}

/** `{ name, triggers, env, jobs: [{ id, line, if, needs, runsOn, special, env, dir, steps }] }` */
export function readWorkflow(text) {
  const lines = String(text).replace(/\r/g, "").split("\n");
  const top = readMap(lines);
  const jobs = Object.entries(readMap(top.jobs?.body || [])).map(([id, job]) => {
    const m = readMap(job.body);
    const run = readMap(readMap(m.defaults?.body || []).run?.body || []);
    return {
      id,
      line: top.jobs.at + 1 + job.at,
      keyIndent: indentOf(job.body.find((l) => !blank(l)) || "    "),
      if: m.if ? m.if.inline || "?" : null,
      needs: listOf(m.needs),
      runsOn: listOf(m["runs-on"]).join(" "),
      special: ["uses", "services", "container", "strategy", "environment", "outputs"].find((k) => m[k]) || null,
      env: valuesOf(m.env),
      dir: run["working-directory"]?.inline || null,
      steps: readList(m.steps?.body || []).map(stepOf),
    };
  });
  return { name: top.name?.inline || null, triggers: triggersOf(text), env: valuesOf(top.env), jobs };
}

// ── what a job needs, as commands for this machine ─────────────────────────────────────────────────────────

const SETUP_USES = /^(actions\/(checkout|setup-node|setup-python|setup-go|setup-dotnet|cache)|dtolnay\/rust-toolchain|Swatinem\/rust-cache)@/;
/** Never run here: packagesCurrent checks that this machine has what it would install. */
const SETUP_RUN = /^npm (ci|i|install)( -[\w=-]+)*$/;
const CHECK_RUN = /^(npm (test|t|run [\w:.-]+)|npx (vitest|jest|tsc|eslint)|(python3? -m )?pytest|cargo (test|check|clippy|build|fmt)|go (test|vet|build)|dotnet (test|build))( |$)/;
const TEST_RUN = /^(npm (test|t)|npm run test(:[\w:.-]+)?|npx (vitest|jest)|(python3? -m )?pytest|cargo test|go test|dotnet test)( |$)/;
/** npm scripts with an effect outside the checkout, or that need a browser: GitHub's job. */
const OUTWARD = /^npm run \S*(deploy|publish|release|e2e|playwright|migrat|upload|push|seed)/i;
const SHELL_CHARS = /[;&|<>$`"'\\()%^*?!]/;

/**
 * The job's check commands `{ commands: [{ cmd, dir, env }], installs: [dir] }`, or `{ blocked: reason }` when this machine
 * cannot stand in for the whole job.
 */
export function planJob(job, wfEnv = {}) {
  const blocked = (reason) => ({ blocked: reason });
  if (job.special) return blocked(`uses \`${job.special}\``);
  if (!/^(ubuntu|windows|macos)-[\w.-]+$/.test(job.runsOn)) return blocked("does not name a GitHub runner");
  const commands = [];
  const installs = [];
  for (const s of job.steps) {
    if (s.uses) {
      if (/^actions\/upload-artifact@/.test(s.uses) && /failure\(\)/.test(s.if || "")) continue;
      if (!SETUP_USES.test(s.uses)) return blocked(`step ${s.uses.split("@")[0]}`);
      if (s.with.ref || s.with.repository) return blocked("checks out another state");
      continue;
    }
    if (!s.run.length) return blocked("a step that could not be read");
    if (s.if) return blocked("a step with a condition");
    const env = { ...wfEnv, ...job.env, ...s.env };
    const dir = s.dir || job.dir || "";
    if ([dir, ...Object.values(env)].some((v) => v.includes("${{"))) return blocked("values only GitHub knows");
    if (/^([/\\]|[A-Za-z]:)|\.\./.test(dir)) return blocked("a directory outside the repo");
    for (const cmd of s.run) {
      if (SETUP_RUN.test(cmd)) { installs.push(dir); continue; }
      if (!CHECK_RUN.test(cmd) || OUTWARD.test(cmd) || SHELL_CHARS.test(cmd)) return blocked(`\`${cmd.slice(0, 60)}\``);
      commands.push({ cmd, dir, env });
    }
  }
  return commands.some((c) => TEST_RUN.test(c.cmd)) ? { commands, installs } : blocked("runs no test suite");
}

function workflows(cwd) {
  let names = [];
  try { names = readdirSync(join(cwd, DIR)).filter((f) => /\.ya?ml$/i.test(f)).sort(); } catch { return []; }
  return names.map((file) => {
    const text = readFileSync(join(cwd, DIR, file), "utf8");
    return { file, text, ...readWorkflow(text) };
  });
}

/** Jobs that carry the condition: `[{ file, job, key, commands } | { file, job, blocked }]`. */
export function skippableJobs(cwd) {
  try {
    return workflows(cwd).flatMap((w) => w.jobs.filter((j) => (j.if || "").includes(MARK)).map((j) => {
      const plan = planJob(j, w.env);
      // The commands are part of the key: an edited job is a job nobody ran yet.
      const key = plan.commands && normalizeCmd(`ci ${w.file}#${j.id} ${JSON.stringify(plan.commands)}`);
      return { file: w.file, job: j.id, ...(key ? { key } : {}), ...plan };
    }));
  } catch { return []; }
}

/** Test jobs on pull requests that could carry the condition and do not yet. */
export function adoptableJobs(cwd) {
  try {
    const all = workflows(cwd);
    return all.filter((w) => w.triggers.includes("pull_request") && !OPT_OUT.test(w.text)).flatMap((w) => {
      // A skipped job skips everything behind it, and a run of skipped jobs is no "success" for a workflow that waits for it.
      const awaited = all.some((o) => o !== w && /^\s*workflow_run\s*:/m.test(o.text) && o.text.includes(w.name || w.file));
      if (awaited) return [];
      return w.jobs.filter((j) => !j.if && !w.jobs.some((o) => o.needs.includes(j.id)) && planJob(j, w.env).commands)
        .map((j) => ({ file: w.file, job: j.id, line: j.line, keyIndent: j.keyIndent }));
    });
  } catch { return []; }
}

/** Do this repo's ships test here first and spare GitHub the run? Asks GitHub only when a job could be spared. */
export function sparesGithub(cwd, o) {
  return (skippableJobs(cwd).length > 0 || adoptableJobs(cwd).length > 0) && localFirst(cwd, o);
}

/**
 * Does the checkout have the packages `npm ci` would install in `dir`? npm notes what it installed in
 * node_modules/.package-lock.json; a worktree uses the node_modules of a directory above it. A package that is
 * missing counts only when it is not one npm may leave out (optional, for another platform).
 */
export function packagesCurrent(cwd, dir = "") {
  const packages = (p) => JSON.parse(readFileSync(p, "utf8")).packages || {};
  try {
    const want = packages(join(cwd, dir, "package-lock.json"));
    let at = resolve(cwd, dir);
    while (!existsSync(join(at, "node_modules", ".package-lock.json"))) {
      if (dirname(at) === at) return false;
      at = dirname(at);
    }
    const have = packages(join(at, "node_modules", ".package-lock.json"));
    return Object.entries(want).every(([path, p]) => !path.includes("node_modules/") || p.link ||
      (have[path] ? have[path].version === p.version && have[path].integrity === p.integrity : !!(p.optional || p.devOptional || p.os || p.cpu)));
  } catch { return false; }
}

// ── half 1: run and record ─────────────────────────────────────────────────────────────────────────────────

/**
 * Run what the skippable jobs run and this build has not run yet; record each green job for the tree.
 * A red command here is not a red ship: GitHub decides then, as it did before.
 * @param {{ cwd: string, done: string[], exec: (cmd: string, dir: string, env: object) => Promise<{success: boolean, output?: string}> }} o
 *   `done`: commands this build already ran green in the repo root, without extra variables
 * @returns {Promise<null | { green: string[], onGithub: { job: string, reason: string }[] }>} null: nothing to do here
 */
export async function runLocalCi({ cwd, done = [], exec, file, ...o }) {
  const jobs = skippableJobs(cwd);
  if (!jobs.length || !localFirst(cwd, o)) return null;
  const out = { green: [], onGithub: [] };
  const before = treeKey(cwd)?.treeHash;
  const id = ({ cmd, dir, env }) => JSON.stringify([normalizeCmd(cmd), dir, env]);
  const ran = new Map(done.map((cmd) => [id({ cmd, dir: "", env: {} }), null]));
  const runOne = async (c) => {
    const at = join(cwd, c.dir);
    if (!existsSync(at)) return `${c.dir} does not exist`;
    const r = await exec(c.cmd, at, c.env);
    return r.success ? null : `\`${c.cmd}\` was not green here`;
  };
  const green = [];
  for (const j of jobs) {
    const name = `${j.file}: ${j.job}`;
    let reason = j.blocked || (before ? null : "the state of the checkout could not be read");
    const stale = reason ? undefined : j.installs.find((d) => !packagesCurrent(cwd, d));
    if (stale !== undefined) reason = `the installed packages${stale ? ` in ${stale}` : ""} are not those of package-lock.json`;
    if (!reason && !findGreen(cwd, { treeHash: before, testCmd: j.key, file })) {
      for (const c of j.commands) {
        if (!ran.has(id(c))) ran.set(id(c), await runOne(c));
        reason = ran.get(id(c));
        if (reason) break;
      }
    }
    if (reason) out.onGithub.push({ job: name, reason });
    else green.push({ name, key: j.key });
  }
  if (green.length && treeKey(cwd)?.treeHash !== before) {
    out.onGithub.push(...green.map((g) => ({ job: g.name, reason: "the commands changed files of the repo" })));
    return out;
  }
  for (const g of green) {
    recordResult(cwd, { treeHash: before, testCmd: g.key, passed: true, source: "local-ci", file });
    out.green.push(g.name);
  }
  return out;
}

// ── half 2: tell GitHub ────────────────────────────────────────────────────────────────────────────────────

function git(cwd, args) {
  return execFileSync("git", args, { windowsHide: true, cwd, encoding: "utf8", timeout: 30_000, maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
}

const SEMVER = /\d+\.\d+\.\d+/g;

/**
 * Do two trees differ only by the ship's own release commit: the CHANGELOG, and one version number replaced by
 * one other? The tests ran before the bump, and ci-suite's release-only gate draws the same line.
 */
export function onlyVersionDiffers(cwd, from, to) {
  if (from === to) return true;
  try {
    const fields = git(cwd, ["diff-tree", "-r", "-z", "--no-renames", "--name-status", from, to]).split("\0").filter(Boolean);
    let pair = null;
    for (let i = 0; i < fields.length; i += 2) {
      const [status, path] = [fields[i], fields[i + 1]];
      if (/(^|\/)CHANGELOG\.md$/.test(path) && status !== "D") continue;
      if (status !== "M") return false;
      const [a, b] = [from, to].map((t) => git(cwd, ["show", `${t}:${path}`]).split("\n"));
      if (a.length !== b.length) return false;
      for (let k = 0; k < a.length; k++) {
        if (a[k] === b[k]) continue;
        const [va, vb] = [a[k].match(SEMVER) || [], b[k].match(SEMVER) || []];
        const at = va.findIndex((v, n) => v !== vb[n]);
        if (at < 0) return false;
        pair ||= [va[at], vb[at]];
        if (a[k].replaceAll(pair[0], pair[1]) !== b[k].replaceAll(pair[0], pair[1])) return false;
      }
    }
    return true;
  } catch { return false; }
}

/**
 * The marks for HEAD, or null: every skippable job must have been green here within 24 h on HEAD's content.
 * One mark covers all of them, so one missing proof sends all of them to GitHub.
 * @returns {null | { sha: string, tree: string, jobs: string[], prLine: string, mergeLine: string }}
 */
export function localProof(cwd, { file, now, ...o } = {}) {
  try {
    const jobs = skippableJobs(cwd);
    if (!jobs.length || jobs.some((j) => j.blocked) || !localFirst(cwd, o)) return null;
    const [sha, tree] = git(cwd, ["rev-parse", "HEAD", "HEAD^{tree}"]).trim().split("\n");
    const proven = (key) => findGreen(cwd, { testCmd: key, accept: (t) => onlyVersionDiffers(cwd, t, tree), file, ...(now ? { now } : {}) });
    if (!jobs.every((j) => proven(j.key))) return null;
    return { sha, tree, jobs: jobs.map((j) => `${j.file}: ${j.job}`), prLine: `<!-- ${MARK}${sha} -->`, mergeLine: `${MARK}${tree}` };
  } catch { return null; }
}

/** `body` with this ship's mark as its last line, in place of an older one. */
export function withMark(body, line) {
  const rest = String(body || "").replace(new RegExp(`\\n*<!-- ${MARK}[0-9a-f]* -->`, "g"), "").trimEnd();
  return `${rest}${rest ? "\n\n" : ""}${line}`;
}

const CO_AUTHOR = /^co-authored-by:/i;

/**
 * Subject and body of the merge commit: what GitHub would write, plus the mark for the run on the base branch.
 * `commits`: a squash lists the commits it swallows; a merge commit keeps them in the history.
 */
export function mergeText(cwd, { title, number, base, line, commits: list = true }) {
  const subject = `${title} (#${number})`;
  if (!list) return { subject, body: line };
  const commits = git(cwd, ["log", "--reverse", "--no-merges", "--format=%B%x00", `origin/${base}..HEAD`]).split("\0").map((c) => c.trim()).filter(Boolean);
  const text = commits.length === 1 ? commits[0].split("\n").slice(1).join("\n") : commits.map((c) => `* ${c}`).join("\n\n");
  const lines = text.split("\n");
  const authors = [...new Set(lines.filter((l) => CO_AUTHOR.test(l.trim())).map((l) => l.trim()))];
  const kept = lines.filter((l) => !CO_AUTHOR.test(l.trim())).join("\n").replace(/\n{3,}/g, "\n\n").trim().slice(0, 6000);
  return { subject, body: [kept, line, authors.join("\n")].filter(Boolean).join("\n\n") };
}

// ── the condition itself ───────────────────────────────────────────────────────────────────────────────────

/**
 * Add SKIP_IF to the test jobs of a private repo and commit it on the ship's branch. Never stops a ship.
 * @returns {null | { added: true, sha: string, paths: string[], jobs: string[] } | { added: false, reason: string }}
 */
export function adoptSkip({ cwd, mode, intermediate }, o = {}) {
  if (mode !== "git" || intermediate) return null;
  const jobs = adoptableJobs(cwd);
  if (!jobs.length || !localFirst(cwd, o)) return null;
  const paths = [...new Set(jobs.map((j) => `${DIR}/${j.file}`))];
  const original = new Map(paths.map((p) => [p, readFileSync(join(cwd, p), "utf8")]));
  try {
    for (const [p, text] of original) {
      const eol = text.includes("\r\n") ? "\r\n" : "\n";
      const lines = text.split(/\r?\n/);
      for (const j of jobs.filter((x) => p === `${DIR}/${x.file}`).sort((a, b) => b.line - a.line)) {
        const pad = " ".repeat(j.keyIndent);
        lines.splice(j.line + 1, 0, `${pad}${COMMENT}`, `${pad}if: ${SKIP_IF}`);
      }
      writeFileSync(join(cwd, p), lines.join(eol));
    }
    // The edit must read back as meant, or it is none.
    const now = skippableJobs(cwd);
    if (!jobs.every((j) => now.some((n) => n.file === j.file && n.job === j.job && n.commands))) throw new Error("the edited workflow did not read back");
    git(cwd, ["add", "--", ...paths]);
    git(cwd, ["commit", "-m", COMMIT_MESSAGE, "--", ...paths]);
    return { added: true, sha: git(cwd, ["rev-parse", "HEAD"]).trim(), paths, jobs: jobs.map((j) => `${j.file}: ${j.job}`) };
  } catch (e) {
    for (const [p, text] of original) writeFileSync(join(cwd, p), text);
    try { git(cwd, ["reset", "-q", "--", ...paths]); } catch { /* nothing was staged */ }
    return { added: false, reason: String(e.stderr || e.message || e).trim().split("\n")[0].slice(0, 200) };
  }
}
