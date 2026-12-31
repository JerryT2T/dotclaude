#!/usr/bin/env node
/**
 * @hook ss.ship.verify
 * @version 0.5.1
 * @event SessionStart
 * @plugin devops
 * @description Surface results from the post-merge watcher (post-ship CI +
 *   optional deploy verify). Reads <main-repo>/.claude/.ship-watcher/*.json
 *   — the MAIN worktree's copy, resolved via git-common-dir exactly like the
 *   watcher writes it — and:
 *
 *     - reports completed runs that have not yet been acknowledged
 *     - resolves ABANDONED watchers (process died without writing a terminal
 *       state) by reconciling against GitHub, reports them once, and writes a
 *       terminal state so they can never nag again
 *     - mentions in-flight watchers ("ship verify still running")
 *
 *   Acknowledged entries are marked in-place (no deletion) so the user can
 *   re-inspect history with `gh run view <id>`.
 *
 *   Silent when there are no watcher files at all.
 *
 *   The GitHub lookup for an abandoned watcher (up to 30 s of `gh`) runs detached
 *   (lib/deferred-results); its report arrives with the next user prompt.
 *
 *   Why the main repo and never <cwd>: Claude Desktop seeds every new worktree
 *   with a copy of the main repo's untracked `.claude/` — including
 *   `.ship-watcher/`. Reading and acknowledging THAT copy resolves the entry
 *   in the worktree only; the main repo's file stays `watching`/unack'd and
 *   is copied into the next worktree again, so the same "Ship verify — PR #N"
 *   lines came back in every fresh session. Acknowledging in the main repo
 *   makes the report happen exactly once, whichever worktree sees it first.
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('node:child_process');
const { isPassing, summarize } = require('../../scripts/lib/ci-verdict');

// The watcher is spawned detached (`Start-Process -WindowStyle Hidden` /
// `nohup`); a machine shutdown or a killed session ends it without running its
// own fatal handler, so `status: "watching"` is NOT self-limiting. These mirror
// post-merge-watcher.js's timing so "how long could it legitimately still be
// alive?" is answered from the watcher's real lifetime rather than a flat
// constant. Legacy entries predate `deadlineAt` and fall back to these.
const DETECT_WINDOW_MS = 5 * 60_000; // POLL_INITIAL_RUN_DETECT_MAX_MS
const DEFAULT_MAX_WAIT_MS = 1800 * 1_000; // --max-wait default
const DEFAULT_VERIFY_TIMEOUT_MS = 600 * 1_000; // verify timeout_seconds default
const GRACE_MS = 5 * 60_000;

const GH_TIMEOUT_MS = 15_000;
const GIT_TIMEOUT_MS = 5_000;

/**
 * Latest instant at which the watcher for `data` could still legitimately be
 * working. An explicit `deadlineAt` (written by post-merge-watcher >= 0.2.0)
 * wins; otherwise reconstruct it from the watcher's phases.
 *
 * @param {object} data parsed watcher state file
 * @returns {number|null} epoch ms, or null when `startedAt` is unusable
 */
function resolveDeadlineMs(data) {
  const started = data?.startedAt ? Date.parse(data.startedAt) : NaN;
  if (!Number.isFinite(started)) return null;

  const explicit = data.deadlineAt ? Date.parse(data.deadlineAt) : NaN;
  if (Number.isFinite(explicit)) return explicit;

  const declared = Number(data.maxWaitSec);
  const maxWaitMs = Number.isFinite(declared) && declared > 0 ? declared * 1_000 : DEFAULT_MAX_WAIT_MS;
  const verifyMs = data.hasVerifyConfig ? DEFAULT_VERIFY_TIMEOUT_MS : 0;
  return started + DETECT_WINDOW_MS + maxWaitMs + verifyMs + GRACE_MS;
}

/**
 * A `watching` entry whose watcher can no longer be alive. An entry with an
 * unusable `startedAt` counts as abandoned: an unjudgeable entry must resolve,
 * never linger.
 *
 * @param {object} data
 * @param {number} now epoch ms
 * @returns {boolean}
 */
function isAbandoned(data, now = Date.now()) {
  if (data?.status !== 'watching') return false;
  const deadline = resolveDeadlineMs(data);
  if (deadline === null) return true;
  return now > deadline;
}

/**
 * The workflow runs belonging to this merge, restricted to the watcher's own
 * window. A run created after the deadline is a LATER event on the same commit
 * — in this repo the Release workflow fires on the bare `vX.Y.Z` tag that
 * `/do-ship promote` adds to the already-merged commit days afterwards — and must not
 * be reported as the ship's CI.
 *
 * @param {Array|null} runs `gh run list --json ...` output
 * @param {{ mergeSha: string, deadlineMs: number|null }} opts
 * @returns {object[]}
 */
function findRuns(runs, { mergeSha, deadlineMs }) {
  if (!Array.isArray(runs) || !mergeSha) return [];
  return runs.filter((r) => {
    if (!r?.headSha) return false;
    if (r.headSha !== mergeSha && !r.headSha.startsWith(mergeSha)) return false;
    if (deadlineMs !== null && r.createdAt) {
      const created = Date.parse(r.createdAt);
      if (Number.isFinite(created) && created > deadlineMs) return false;
    }
    return true;
  });
}

/** First of findRuns, or null. */
function findRun(runs, opts) {
  return findRuns(runs, opts)[0] || null;
}

/**
 * Turn an abandoned entry into a terminal one. Answers the counterfactual
 * "what would the watcher have concluded had it survived?" — never invents a
 * verdict it cannot support.
 *
 * `lookup.authoritative` is true only for the per-commit query. The
 * branch-scoped fallback misses tag-triggered runs entirely, so an empty
 * result there proves nothing and yields `inconclusive`, not `no-run`.
 *
 * @param {object} data
 * @param {{ runs: Array|null, authoritative: boolean }} lookup
 * @param {number} now epoch ms
 * @returns {object} new terminal state (input is not mutated)
 */
function reconcile(data, lookup, now = Date.now()) {
  const ts = new Date(now).toISOString();
  const next = { ...data, status: 'complete', finishedAt: ts, abandonedAt: ts };
  const runs = findRuns(lookup?.runs, { mergeSha: data.mergeSha, deadlineMs: resolveDeadlineMs(data) });

  if (runs.length) {
    next.ci = summarize(runs.map((r) => ({
      runId: r.databaseId ?? null,
      runUrl: r.url ?? null,
      workflowName: r.workflowName ?? null,
      conclusion: r.conclusion || null,
      status: r.status !== 'completed' ? 'watching' : isPassing(r.conclusion) ? 'success' : 'failed',
    })));
    const s = next.ci.status;
    next.overall = s === 'watching' ? 'inconclusive' : s;
    next.resolution = s === 'watching' ? 'ci-unfinished' : s === 'success' ? 'ci-passed' : 'ci-failed';
  } else if (Array.isArray(lookup?.runs) && lookup.authoritative) {
    next.ci = {
      status: 'no-run',
      note: 'No GitHub Actions workflow triggered by this merge — repo may not have CI configured for push events.',
    };
    next.overall = 'success';
    next.resolution = 'no-run';
  } else {
    next.ci = data.ci || null;
    next.overall = 'inconclusive';
    next.resolution = 'unreconciled';
  }

  // A configured deploy probe that never ran is an unknown, not a pass — the
  // watcher only reaches Phase 2 after CI, and it died before that.
  if (next.overall === 'success' && data.hasVerifyConfig && !data.verify) {
    next.overall = 'inconclusive';
    next.resolution = 'verify-never-ran';
  }

  return next;
}

/** `PR #318` / `commit abc1234` label for an entry. */
function prRef(data) {
  return data.pr ? `PR #${data.pr}` : `commit ${data.mergeSha?.slice(0, 7) || '?'}`;
}

/**
 * Render one completed (or reconciled-abandoned) entry.
 *
 * @param {object} data
 * @returns {string[]} lines
 */
function renderReport(data) {
  const out = [];
  const icon = data.overall === 'success' ? '✓'
    : data.overall === 'timeout' ? '⏱'
      : data.overall === 'inconclusive' ? '⚠' : '✗';

  const suffix = data.abandonedAt
    ? (data.resolution === 'unreconciled'
      ? ' — watcher process died, result unknown'
      : ' — watcher process died, reconciled from GitHub')
    : '';
  out.push(`${icon} **Ship verify — ${prRef(data)} on \`${data.base}\`**${suffix}`);

  if (data.ci) {
    if (data.ci.status === 'success') {
      out.push(`  - CI (${data.ci.workflowName || 'workflow'}): passed`);
    } else if (data.ci.status === 'no-run') {
      out.push('  - CI: no workflow triggered (repo has no push-event CI)');
    } else {
      const linkPart = data.ci.runUrl ? ` — ${data.ci.runUrl}` : '';
      out.push(`  - CI (${data.ci.workflowName || 'workflow'}): **${data.ci.status}** (${data.ci.conclusion || 'no conclusion'})${linkPart}`);
    }
  }

  if (data.verify) {
    if (data.verify.status === 'success') {
      out.push(`  - Deploy verify (${data.verify.mode}): passed → ${data.verify.target}`);
    } else {
      out.push(`  - Deploy verify (${data.verify.mode}): **${data.verify.status}** after ${data.verify.attempts} attempt(s) — ${data.verify.lastError || 'no error detail'}`);
    }
  } else if (data.resolution === 'verify-never-ran') {
    out.push('  - Deploy verify: never ran (watcher died before the probe phase)');
  }

  if (data.resolution === 'unreconciled') {
    const hint = data.pr ? `gh pr checks ${data.pr}` : `gh run list --commit ${data.mergeSha}`;
    out.push(`  - Could not reach GitHub to reconcile — check manually: \`${hint}\``);
  }

  out.push('');
  return out;
}

/**
 * Render one watcher that is still inside its own window.
 *
 * @param {object} data
 * @param {number} now epoch ms
 * @returns {string[]} lines
 */
function renderInflight(data, now = Date.now()) {
  const out = [];
  const mins = Math.round((now - Date.parse(data.startedAt)) / 60_000);
  out.push(`◷ **Ship verify still running** — ${prRef(data)} on \`${data.base}\` (${mins}m elapsed)`);
  if (data.ci?.runUrl) out.push(`  - Run: ${data.ci.runUrl}`);
  out.push('');
  return out;
}

/**
 * Ask GitHub what actually happened on `mergeSha`. Per-commit is the only
 * authoritative query, and it needs a FULL sha (the API ignores abbreviations),
 * so expand the recorded short sha locally first.
 *
 * @param {{ cwd: string, mergeSha: string, base: string }} opts
 * @returns {{ runs: Array|null, authoritative: boolean }}
 */
function lookupRuns({ cwd, mergeSha, base }) {
  const exec = (cmd, args, timeout) =>
    execFileSync(cmd, args, { cwd, encoding: 'utf8', timeout, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }).trim();
  const fields = 'databaseId,headSha,status,conclusion,workflowName,url,createdAt';

  let fullSha = null;
  try {
    const resolved = exec('git', ['rev-parse', `${mergeSha}^{commit}`], GIT_TIMEOUT_MS);
    if (/^[0-9a-f]{40}$/i.test(resolved)) fullSha = resolved;
  } catch { /* commit not fetched locally, or not a repo */ }

  if (fullSha) {
    try {
      return { runs: JSON.parse(exec('gh', ['run', 'list', '--commit', fullSha, '--limit', '20', '--json', fields], GH_TIMEOUT_MS)), authoritative: true };
    } catch { /* gh missing, unauthenticated, offline */ }
  }

  try {
    return { runs: JSON.parse(exec('gh', ['run', 'list', '--branch', base, '--limit', '50', '--json', fields], GH_TIMEOUT_MS)), authoritative: false };
  } catch {
    return { runs: null, authoritative: false };
  }
}

/**
 * The MAIN worktree root for `cwd` — parent of `git rev-parse --git-common-dir`
 * — or `cwd` itself when git cannot answer (not a repo, unusual layout).
 * Mirrors post-merge-watcher.js's resolveMainRepoRoot so reader and writer
 * agree on the state dir.
 *
 * @param {string} cwd
 * @param {(cmd: string, args: string[]) => string} [run] injectable for tests
 * @returns {string}
 */
function resolveMainRepoRoot(cwd, run) {
  // Without an injected runner the answer comes from `.git`: a git spawn costs about a second.
  const exec = run || (() => require('../lib/project-root').gitCommonDir(cwd));
  try {
    const commonDir = exec('git', ['rev-parse', '--path-format=absolute', '--git-common-dir']);
    if (commonDir && /(^|[\\/])\.git$/.test(commonDir)) return path.dirname(commonDir);
  } catch { /* not a git repo, or git too old for --path-format */ }
  return cwd;
}

/** `<main-repo>/.claude/.ship-watcher` for the session's cwd. */
function resolveStateDir(cwd, run) {
  return path.join(resolveMainRepoRoot(cwd, run), '.claude', '.ship-watcher');
}

/**
 * The watcher's report files in a fixed order. readdir order is
 * filesystem-defined (arbitrary on ext4), and the reports are shown to the
 * user verbatim in this order, so it must not change between runs.
 */
function listWatcherFiles(dir) {
  return fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort();
}

module.exports = {
  listWatcherFiles,
  resolveDeadlineMs,
  resolveMainRepoRoot,
  resolveStateDir,
  isAbandoned,
  findRun,
  findRuns,
  reconcile,
  renderReport,
  renderInflight,
  lookupRuns,
};

if (require.main === module) {
  require('../lib/plugin-guard');

  const session = require('../lib/hook-input').sessionCwd(); // session dir, not the root (hook-input)
  const cwd = session.cwd;
  const background = process.env.DEVOPS_DEFERRED_PHASE === 'bg';
  let abandoned = false;
  const watcherDir = resolveStateDir(cwd);

  if (!fs.existsSync(watcherDir)) process.exit(0);

  let entries;
  try {
    entries = listWatcherFiles(watcherDir);
  } catch {
    process.exit(0);
  }
  if (entries.length === 0) process.exit(0);

  const now = Date.now();
  const reports = [];
  const inflight = [];

  for (const file of entries) {
    const full = path.join(watcherDir, file);
    let data;
    try {
      data = JSON.parse(fs.readFileSync(full, 'utf8'));
    } catch {
      continue;
    }

    if (data.status === 'watching') {
      if (!isAbandoned(data, now)) {
        if (!background) inflight.push(data);
        continue;
      }
      if (!background) { abandoned = true; continue; }
      // Resolve it: report the real outcome once, then never again. The old
      // code left `status: "watching"` here, so the entry re-entered this
      // branch every session and was never reported at all.
      let lookup = { runs: null, authoritative: false };
      try {
        lookup = lookupRuns({ cwd, mergeSha: data.mergeSha, base: data.base });
      } catch { /* stay inconclusive */ }
      reports.push({ file: full, data: reconcile(data, lookup, now) });
      continue;
    }

    if (data.status === 'complete' && !data.acknowledged) {
      reports.push({ file: full, data });
    }
  }

  const handOff = () => {
    if (!abandoned) return;
    try {
      require('../lib/deferred-results').deferOrRun({
        name: 'ship-verify', script: __filename, input: session.hook ? JSON.stringify(session.hook) : '',
      });
    } catch { /* retried next session: the entry stays `watching` */ }
  };

  if (reports.length === 0 && inflight.length === 0) { handOff(); process.exit(0); }

  const out = [];
  out.push('Post-ship deploy verification — show the user this summary verbatim as the FIRST action of this turn (Lang: user-preference):');
  out.push('');

  const shown = [...reports.flatMap(({ data }) => renderReport(data)), ...inflight.flatMap((data) => renderInflight(data, now))];
  out.push(require('../lib/devops-mark').mark(shown.join('\n')));

  // Mark surfaced reports as acknowledged in-place so they don't nag next
  // session. History stays on disk for `gh run view` reference.
  for (const { file, data } of reports) {
    data.acknowledged = true;
    data.acknowledgedAt = new Date(now).toISOString();
    try { fs.writeFileSync(file, JSON.stringify(data, null, 2)); } catch { /* read-only dir */ }
  }

  process.stdout.write(out.join('\n') + '\n');
  handOff();
  process.exit(0);
}
