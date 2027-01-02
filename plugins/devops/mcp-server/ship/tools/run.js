/**
 * ship_run — the whole ship pipeline in code, in one call (M7).
 *
 * Drives the existing tool handlers in a fixed order, in-process:
 *   the repo's ship turn (lib/ship-turn.js: ships of one repo run one after
 *   another, first come first served; a ship that is not first waits without
 *   building) →
 *   preflight (earlyPush) → conflict-free merge loop (origin/<base> merged in,
 *   never rebased) → survival gate → early CI-quota probe →
 *   build (→ early-push re-probe, full-suite switch) → [Codex gate return] →
 *   CHANGELOG entry + version bump → release (merge/full-suite retries; the
 *   survival gate runs again right before the PR merge) → cleanup → deferred hygiene.
 *
 * Survival gate (lib/merge-integrate.js → hooks/lib/survival.js): every change
 * on <base> since the knowledge anchor must still be in the branch. Lost hunks
 * that are neither restored nor decided return needs "merge-decisions"; the
 * re-call carries `mergeDecisions.resolved` (persisted in the checkpoint, so a
 * later resume keeps them). `decided` items with an aspect are written to the
 * tracked ledger .claude/merge-decisions.json and committed.
 *
 * Every sub-call goes through the same path ship/cli.js uses: zod parse,
 * handler, recordTiming (M0 telemetry), recordShipStep (checkpoint). ship_run's
 * own stage data lives in the checkpoint under `run`, so a re-call skips what
 * landed: a recorded bump, PR, merge or tag is never repeated.
 *
 * It returns early ONLY at real decision points:
 *   { ok:false, stage, needs, detail, resume, partial }
 * otherwise one final result the completion card is built from.
 * Env DEVOPS_SHIP_RUN=0 disables it (the model runs the step-by-step pipeline,
 * skills/do-ship/deep-knowledge/manual-pipeline.md).
 */

import { z } from "zod";
import { createRequire } from "node:module";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isCloudSession } from "../lib/tag-handoff.js";
import { addTagWorkflow, dropTagWorkflow } from "../lib/tag-workflow-step.js";
import { isWorkflowScopeRefusal } from "../lib/tag-workflow-scaffold.js";
import { baseVersionOf, semverAbove } from "../lib/base-version.js";
import { gitTry, dirtyState } from "../lib/git.js";
import { fetchLandedEarlier, releasedEarlier } from "../lib/landed-merge.js";
import { eolOf } from "../lib/eol.js";
import { readVersion, bumpVersion, verifyVersionFiles, updateVersionFiles } from "../lib/version.js";
import { versionFilesSchema } from "./version-bump.js";
import { recordTiming, summarizeShip, shipDurationTest } from "../lib/ship-timings.js";
import { probeCiQuota } from "../lib/ci-quota-probe.js";
import { adoptSkip, sparesGithub } from "../lib/local-ci.js";
import { readPRForLand, landEligibility, mergePR, deleteRemoteBranch, isTransientProbeError } from "../lib/github.js";
import { detectRepoMode, refusesGitWrites } from "../lib/repo-mode.js";
import { mergeOnto, survivalGate, gateDetail, recordDecisions } from "../lib/merge-integrate.js";
import { enterShipTurn, DEFAULT_TURN_WAIT_MS } from "../lib/ship-turn.js";

const validationItems = z.preprocess(
  (v) => { if (typeof v !== "string") return v; try { return JSON.parse(v); } catch { return v; } },
  z.array(z.object({
    requirement: z.string(),
    status: z.enum(["met", "partial", "unmet"]).optional(),
    evidence: z.string().optional(),
    waitsOn: z.enum(["user", "deploy", "external", "pending"]).optional(),
  })).optional(),
);

/** A timed-out build step is retried this often, the limit doubling each time up to the cap (the schema's max). */
export const BUILD_TIMEOUT_RETRIES = 2;
export const BUILD_TIMEOUT_CAP_SEC = 3600;

export const NEEDS = [
  "preflight-failed", "uncommitted-work", "conflict", "rebase-required", "validation-gaps", "build-red", "codex-judgment",
  "bump-required", "major-bump", "bump-mismatch", "full-suite-required", "checks-failed", "release-failed", "tool-error", "land-refused",
  "merge-decisions", "turn-wait",
];

/**
 * Decision points the model answers at once and calls ship_run again: the ship keeps its place in the repo's
 * turn order for this long (the ticket is parked). Every other `needs` gives the turn back — a ship that waits
 * for a person or for a fix must not hold up the ships behind it.
 * codex-judgment: the Codex review has a 5 min hard limit, plus a fix commit.
 */
export const TURN_PARK_MS = Object.freeze({
  "codex-judgment": 10 * 60_000,
  "bump-required": 3 * 60_000,
  "uncommitted-work": 3 * 60_000,
});
/** Progress line while waiting for the turn. */
const TURN_NOTE_MS = 30_000;
const fmtMin = (ms) => `${Math.floor(ms / 60_000)}:${String(Math.floor((ms % 60_000) / 1000)).padStart(2, "0")} min`;

const LEDGER_PATH = ".claude/merge-decisions.json";

/** One restored or decided lost hunk (needs "merge-decisions" → re-call). */
export const resolvedHunkSchema = z.object({
  hunk: z.string().describe("The lost hunk's id (needs.detail.lost[].id)."),
  action: z.enum(["restored", "decided"]).describe("restored = the upstream change is back in the branch (committed); decided = the last shipper chose a value for an overlapping aspect."),
  aspect: z.string().optional().describe("decided only: ledger aspect id `<file>›<element/selector or symbol>›<property>` — recorded in .claude/merge-decisions.json."),
  value: z.string().optional().describe("decided only: the chosen value, short (e.g. `color: yellow`)."),
  by: z.string().optional().describe("Who decided (the shipper). Default: git user.name."),
  ship: z.string().optional().describe("This ship's PR/branch label for the ledger chain. Default: the branch."),
  chain: z.array(z.object({ ship: z.string().optional(), by: z.string().optional(), value: z.string().optional() })).optional()
    .describe("decided only: the earlier values shown to the user (other shipper(s)), appended to the ledger chain."),
});

export const schema = z.object({
  cwd: z.string().describe("Working directory of the target repo (required — must be passed by the caller)"),
  title: z.string().optional().describe("PR title (conventional commit, ≤70 chars). Not needed with landPr."),
  landPr: z.number().int().positive().optional().describe("Land this existing GREEN Dependabot PR (squash, delete branch) instead of shipping the cwd branch: no preflight, bump or changelog. Refuses with needs \"land-refused\" unless the PR is Dependabot-authored, non-draft, mergeable and every check is green."),
  body: z.string().optional().describe("PR body (Closes #N first when applicable). Not needed with landPr."),
  bump: z.enum(["patch", "minor", "major", "none"]).optional().describe("Bump decided by the model (final ship to main). Omitted on a final ship → returns needs \"bump-required\". Ignored for intermediate ships."),
  majorConfirmed: z.boolean().default(false).describe("The USER confirmed a major bump. Without it bump \"major\" returns needs \"major-bump\"."),
  changelogEntry: z.string().nullable().default(null).describe("The CHANGELOG entry body the model wrote (markdown sections, no heading needed). ship_run inserts it at the top under a heading in the repo's existing format (e.g. `## [X.Y.Z] — YYYY-MM-DD`) before ship_version_bump. Skipped when that version's heading already exists."),
  commitMessage: z.string().nullable().default(null).describe("Commit message for the bump/CHANGELOG commit (default `chore(release): v<version>`)."),
  tag: z.string().nullable().optional().describe("Passed to ship_release (omit = v<version>)."),
  mergeStrategy: z.enum(["squash", "merge", "rebase"]).optional().describe("Omit: squash, or merge when the final preflight reports file-overlap."),
  validation: validationItems.describe("The card's requirement items — passed to preflight (early gap gate) and release (final gate)."),
  acceptGaps: z.boolean().default(false).describe("Only when the USER said to ship as-is."),
  interactive: z.boolean().default(false).describe("true in an interactive (non-lockout) ship."),
  quotaDecision: z.enum(["skip-checks", "wait", "revoke"]).optional().describe("The USER's answer to a CI-quota question (needs \"checks-failed\" with ciQuotaDecisionNeeded)."),
  skipChecks: z.boolean().default(false).describe("Hot-fix bypass of the CI gate (the full-suite invariant still holds)."),
  checksTimeoutSec: z.number().int().min(30).max(3600).optional(),
  shipTurn: z.boolean().default(true).describe("Take a place in the repo's turn order before preflight: ships of the SAME repo run one after another, first come first served, so each builds once on a base that no longer moves. A ship that is not first waits without building (progress lines name its place). false (or env DEVOPS_SHIP_TURN=0) switches it off. Result: turn { outcome, waitedMs, position }."),
  turnWaitSec: z.number().int().min(0).max(2400).optional().describe("Longest wait for the turn inside this call (default 2400). Past it the place is kept and the call returns needs \"turn-wait\": call again with the same params."),
  outOfBandGlobs: z.array(z.string()).nullable().default(null),
  versionFiles: versionFilesSchema,
  base: z.string().optional().describe("Base override; omit to auto-detect."),
  earlyPush: z.boolean().default(true).describe("Preflight pushes + opens a draft PR so CI runs during the build."),
  build: z.object({
    buildCmd: z.string().nullable().optional(),
    lintCmd: z.string().nullable().optional(),
    testCmd: z.string().nullable().optional(),
    stepTimeoutSec: z.number().int().min(30).max(3600).optional(),
    loadWaitSec: z.number().int().min(0).max(3600).optional(),
    ciSuite: z.boolean().nullable().optional(),
  }).default({}).describe("ship_build params (project extension commands)."),
  codexGate: z.boolean().default(false).describe("Codex is installed: return after a green build with stage \"build-done\", needs \"codex-judgment\". Re-call with `codex` set once the review is handled."),
  codex: z.object({ rc: z.number().int().optional(), outcome: z.string().optional(), note: z.string().optional() }).nullable().default(null)
    .describe("The handled Codex review (rc + outcome, e.g. clean | fixed | rc75 | timeout). Present → the Codex gate counts as passed."),
  keep: z.boolean().optional().describe("Keep-mode cleanup (sentinel only). Default: true inside a worktree (harness worktree, #442), else false."),
  queued: z.boolean().default(false).describe("--queued ship: no hygiene."),
  lang: z.enum(["de", "en"]).default("de"),
  mergeDecisions: z.object({
    resolved: z.array(resolvedHunkSchema).default([]),
  }).nullable().default(null).describe("Answer to needs \"merge-decisions\": the lost upstream hunks you restored (and committed) or the user decided. Accumulates in the checkpoint across re-calls; a hunk listed here no longer blocks the ship."),
});

const MAX_REBASE_ROUNDS = 3;

/** git's own words for "no network", next to the ones gh uses (isTransientProbeError). */
const noAnswer = (msg) => isTransientProbeError(msg) || /could not resolve host|unable to access|could not read from remote|network is unreachable|operation timed out/i.test(msg);

/** Union of resolved hunks (checkpoint + this call); a later entry wins per hunk id. */
export function mergeResolved(...lists) {
  const byId = new Map();
  for (const list of lists) for (const r of list || []) if (r && r.hunk) byId.set(r.hunk, { ...(byId.get(r.hunk) || {}), ...r });
  return [...byId.values()];
}

/** A manual `git merge` would destroy the very files the integration just stopped for. */
const ignoredHint = (rb, base) => (rb.reason === "ignored-overwrite"
  ? `do NOT merge by hand yet: origin/${base} brings files that exist here ignored by git, and git merge overwrites them without a word. ` +
    `Move or rename the local files in detail.files (compare with git show origin/${base}:<path>; they may be the user's only copy, so never delete them), then call ship_run again`
  : null);
const RESOLVE_HINT = "per lost hunk: verdict unseen-lost/moved → restore the upstream change into the branch (commit); " +
  "same-aspect-candidate/overlap-candidate → classify (merge-safety.md): orthogonal → restore; same element + same property, or rule-vs-exception → " +
  "the user decides (visual → concept page, logic → question; BLOCK/park under lockout). Then call ship_run again with mergeDecisions.resolved.";

/** Today as YYYY-MM-DD (local). */
function today(now) {
  const d = new Date(now);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/**
 * Insert a CHANGELOG entry for `version` at the top, in the format of the
 * newest existing version heading. Pure on strings.
 * @returns {string|null} the new text, or null when the version already has a heading
 */
export function insertChangelogEntry(text, version, entry, now = Date.now()) {
  const src = text || "";
  const esc = version.replace(/\./g, "\\.");
  if (new RegExp(`^##\\s.*\\bv?${esc}\\b`, "m").test(src)) return null;
  const body = String(entry || "").replace(/^\s*##\s[^\n]*\n+/, "").trim().replace(/\r\n/g, "\n");
  const eol = eolOf(src);
  const lines = src.split("\n"); // a line keeps its own ending
  const idx = lines.findIndex((l) => /^##\s.*\d+\.\d+\.\d+/.test(l));
  let heading = `## [${version}] — ${today(now)}`;
  if (idx !== -1) {
    heading = lines[idx].replace(/\r$/, "")
      .replace(/\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/, version)
      .replace(/\d{4}-\d{2}-\d{2}/, today(now));
  }
  const block = `${heading}\n\n${body}\n`;
  if (idx === -1) {
    const pre = src.trim() ? src.replace(/\s*$/, eol + eol) : `# Changelog${eol}${eol}`;
    return pre + block.replace(/\n/g, eol);
  }
  return [...lines.slice(0, idx), `${block.replace(/\n/g, eol)}${eol}${lines[idx]}`, ...lines.slice(idx + 1)].join("\n");
}

/** No entry, or one CHANGELOG.md has already: these params were written for an earlier ship. */
function isReleasedEntry(cwd, entry) {
  const flat = (t) => String(t || "").replace(/\r/g, "").trim();
  if (!flat(entry)) return true;
  const file = join(gitTry(["rev-parse", "--show-toplevel"], { cwd }) || cwd, "CHANGELOG.md");
  return existsSync(file) && flat(readFileSync(file, "utf8")).includes(flat(entry));
}

/** Bump targets (everything verifyVersionFiles checks except the editorial CHANGELOG/README) that do not carry `vNew`. */
export function bumpTargetDrift(cwd, vNew, versionFiles = []) {
  try {
    return verifyVersionFiles(vNew, cwd, versionFiles || [])
      .mismatches.map((m) => m.file).filter((f) => !/(^|\s|\))(CHANGELOG|README)\.md/.test(f));
  } catch { return []; }
}

/**
 * #1191: the bump this branch already carries although no checkpoint names it (a blocked exit + ship_cleanup removed
 * the checkpoint): the current version has its release commit on the branch, not on `origin/<base>`, and is above
 * the base's version. Derived from git state alone, so a resumed ship never bumps a second time. Null when nothing
 * landed (or git cannot tell, which only means "bump as usual").
 * @returns {{ vNew: string, vOld: string|null, commit: string } | null}
 */
export function landedBump(cwd, base, version, commitMessage = null, versionFiles = []) {
  if (!cwd || !base || !version) return null;
  const subjects = new Set([`chore(release): v${version}`, ...(commitMessage ? [String(commitMessage).split("\n")[0].trim()] : [])]);
  const log = gitTry(["log", "--format=%H%x09%s", `origin/${base}..HEAD`], { cwd });
  if (!log) return null;
  const hit = log.split("\n").map((l) => l.split("\t")).find(([, subj]) => subj && subjects.has(subj.trim()));
  if (!hit) return null;
  // The base must not already be at (or past) this version — then the commit is a leftover, not this ship's bump.
  const baseVersion = (() => {
    try { return baseVersionOf(cwd, base, readVersion(cwd, versionFiles || []).file); } catch { return null; }
  })();
  if (baseVersion && !semverAbove(version, baseVersion)) return null;
  return { vNew: version, vOld: baseVersion, commit: hit[0] };
}

/**
 * PR title and body for a ship_run call that passed none. ship_release requires both; a
 * missing body used to end the ship after a green build with "ship_release params invalid".
 * Title: the branch's oldest work commit subject (release and merge commits skipped), else
 * the branch name. Body: the CHANGELOG entry, else the work commit subjects as a list.
 * @returns {{ title: string, body: string, defaulted: string[] }}
 */
export function prTextDefaults(params, { cwd, base, branch }, log = gitTry) {
  const defaulted = [];
  const subjects = () => String(log(["log", "--no-merges", "--reverse", "--format=%s", `origin/${base}..HEAD`], { cwd }) || "")
    .split("\n").map((l) => l.trim()).filter((l) => l && !/^chore\(release\): v\d/.test(l));
  let list = null;
  let title = typeof params.title === "string" && params.title.trim() ? params.title : null;
  if (!title) {
    list = subjects();
    title = list[0] || branch || "ship";
    defaulted.push("title");
  }
  let body = typeof params.body === "string" ? params.body : null;
  if (body === null) {
    const entry = typeof params.changelogEntry === "string" ? params.changelogEntry.trim() : "";
    list = list || (entry ? [] : subjects());
    body = entry || list.map((l) => `- ${l}`).join("\n");
    defaulted.push("body");
  }
  return { title, body, defaulted };
}

function defaultTools() {
  // Imported lazily so a test can inject mocks without loading the real handlers.
  return Promise.all([
    import("./preflight.js"), import("./build.js"), import("./version-bump.js"),
    import("./release.js"), import("./cleanup.js"), import("./hygiene.js"),
  ]).then(([pf, b, vb, r, c, h]) => ({
    ship_preflight: [pf.schema, pf.handler],
    ship_build: [b.schema, b.handler],
    ship_version_bump: [vb.schema, vb.handler],
    ship_release: [r.schema, r.handler],
    ship_cleanup: [c.schema, c.handler],
    ship_hygiene: [h.schema, h.handler],
  }));
}

function defaultDeps() {
  const require = createRequire(import.meta.url);
  const cp = require("../../../hooks/lib/ship-checkpoint.js");
  return {
    tools: null,
    rebase: mergeOnto,
    turn: enterShipTurn,
    survival: survivalGate,
    recordDecisions,
    probe: probeCiQuota,
    treeHash: async (cwd, opts) => {
      try { return (await import("../lib/test-results.js")).treeKey(cwd, opts)?.treeHash || null; } catch { return null; }
    },
    checkpoint: { open: (cwd, o) => cp.openCheckpoint(cwd, o), write: cp.writeCheckpoint, record: cp.recordShipStep },
    localCi: { first: sparesGithub, adopt: adoptSkip },
    tagWorkflow: { add: addTagWorkflow, drop: dropTagWorkflow, clearOffer: require("../../../hooks/lib/setup-offer.js").clearOffer },
    recordTiming,
    summarize: summarizeShip,
    now: () => Date.now(),
    landedBump,
    landed: fetchLandedEarlier,
    released: releasedEarlier,
    github: { readPR: readPRForLand, merge: mergePR, deleteBranch: deleteRemoteBranch },
    repoMode: detectRepoMode,
  };
}

/** landPr mode (#955): merge one green Dependabot PR; no worktree, preflight, bump or changelog. */
async function landDependabotPr(params, deps) {
  const { cwd, landPr } = params;
  const refuse = (reason, extra = {}) => ({ ok: false, stage: "land", needs: "land-refused", detail: { pr: landPr, reason, ...extra }, resume: {}, partial: { ok: false, stage: "land", stagesRun: [], stagesSkipped: [], warnings: [] } });
  const mode = deps.repoMode(cwd);
  if (refusesGitWrites(mode) || mode === "git-no-remote") return refuse(`repo mode "${mode}" cannot land a PR`);
  let pr;
  try { pr = deps.github.readPR(landPr, { cwd }); } catch (e) { return refuse(`could not read PR #${landPr}: ${e.message}`); }
  const verdict = landEligibility(pr);
  if (!verdict.ok) return refuse(verdict.reason);
  let merged;
  if (verdict.alreadyMerged) merged = { sha: pr.mergeSha ? pr.mergeSha.slice(0, 8) : null, verified: true };
  else try { merged = deps.github.merge(landPr, pr.baseRefName, { cwd }, { strategy: "squash", skipDeleteBranch: true, headSha: pr.headSha }); } catch (e) {
    return { ok: false, stage: "land", needs: "tool-error", detail: { pr: landPr, error: e.message }, resume: {}, partial: { ok: false, stage: "land", stagesRun: [], stagesSkipped: [], warnings: [] } };
  }
  const warnings = merged.warning ? [merged.warning] : [];
  const del = pr.headRefName ? deps.github.deleteBranch(pr.headRefName, { cwd, expectSha: pr.headSha }) : { ok: false, error: "no head ref" };
  if (!del.ok) warnings.push(`remote branch ${pr.headRefName} not deleted: ${del.error || "unknown"}`);
  return { ok: true, stage: "land", landed: { pr: landPr, base: pr.baseRefName, branch: pr.headRefName, mergeSha: merged.sha, verified: merged.verified, ...(verdict.alreadyMerged ? { alreadyMerged: true } : {}) }, stagesRun: [], stagesSkipped: [], warnings };
}

/** Where the repo's own CI test jobs ran: the card line of a private repo, else null. */
export function localCiTest(rel, build, lang) {
  const en = lang === "en";
  // Only what GitHub reports as skipped counts as left out, never the mark alone.
  const spared = rel && rel.localCi && rel.localCi.leftOut > 0 ? rel.localCi.jobs : [];
  const open = (build && build.localCi && build.localCi.onGithub) || [];
  if (!spared.length && !open.length) return null;
  return {
    method: en ? "CI on GitHub" : "CI auf GitHub",
    result: spared.length
      ? (en ? `left out, this exact state was green here (${spared.join(", ")})` : `ausgelassen, genau dieser Stand war hier schon grün (${spared.join(", ")})`)
      : (en ? "ran there" : "lief dort") + (open.length ? `: ${open.map((o) => `${o.job}, ${o.reason}`).join("; ")}` : ""),
  };
}

function overlapStrategy(pre) {
  const c = (pre.checks || []).find((x) => x && x.name === "file-overlap");
  return c && c.ok === false ? "merge" : "squash";
}

function buildTests(build, lang) {
  if (!build) return [];
  const de = lang !== "en";
  const out = (build.steps || []).filter((s) => s && s.step).map((s) => ({
    method: `ship_build: ${s.step}`,
    result: s.optional ? (de ? "hier nicht grün, GitHub prüft es" : "not green here, GitHub decides") : s.skipped ? (de ? "übersprungen" : "skipped") : s.reused ? (de ? "grün (wiederverwendet)" : "green (reused)") : s.success ? (de ? "grün" : "green") : (de ? "rot" : "red"),
  }));
  if (build.testScope) {
    out.push({
      method: de ? "Test-Scope" : "Test scope",
      result: build.testScope === "related"
        ? `related${build.relatedFiles ? ` (${build.relatedFiles.length})` : ""} · ${de ? "volle Suite via CI" : "full suite via CI"}`
        : `full · ${build.fullSuiteVia === "local" ? "lokal" : build.fullSuiteVia || ""}`.trim(),
    });
  }
  return out;
}

/**
 * The checkpoint this call may resume: it belongs to the branch checked out now, and when its release already
 * merged, nothing was committed since. Otherwise the call would report an earlier ship's merge for work that
 * never left this branch.
 */
function openOwnCheckpoint(cwd, deps) {
  const branch = gitTry(["rev-parse", "--abbrev-ref", "HEAD"], { cwd }) || null;
  const mergedIn = (c) => (c && c.steps && c.steps.release && c.steps.release.merged) || null;
  let cp = deps.checkpoint.open(cwd, { branch });
  if (!cp) {
    // The cleanup of a merged ship moves to the base first: what is left of it goes on from there.
    const any = deps.checkpoint.open(cwd);
    if (any && branch && mergedIn(any) === branch) cp = any;
  }
  const at = mergedIn(cp) && cp.branch === branch && cp.steps.release.commit;
  if (at && Number(gitTry(["rev-list", "--count", "--no-merges", "HEAD", `^${at}`, `^origin/${mergedIn(cp)}`], { cwd })) > 0) {
    cp = { ...cp, steps: {}, run: {}, startedAt: deps.now() };
    delete cp.lastError;
    deps.checkpoint.write(cwd, cp);
  }
  return cp;
}

export async function handler(params, injected = {}) {
  if (process.env.DEVOPS_SHIP_RUN === "0") {
    return { ok: false, disabled: true, reason: "DEVOPS_SHIP_RUN=0", fallback: "skills/do-ship/deep-knowledge/manual-pipeline.md" };
  }
  const deps = { ...defaultDeps(), ...injected };
  if (params.landPr) return landDependabotPr(params, deps);
  // The repo's ship turn (lib/ship-turn.js) is held from the start of the stages to the merge. When the call
  // ends it is given back — or parked for a moment at a decision point the model answers right away, so the
  // ship keeps its place for the next call.
  const held = { turn: null };
  let result;
  try {
    result = await runStages(params, deps, held);
  } catch (e) {
    // Nothing that throws past the stages may keep the place: the next ship would wait for a heartbeat to expire.
    try { if (held.turn && held.turn.held) held.turn.leave(); } catch { /* the ticket frees itself once this process is gone */ }
    throw e;
  }
  const turn = held.turn;
  if (turn && turn.held) {
    const parkMs = result && result.ok === false ? TURN_PARK_MS[result.needs] || 0 : 0;
    if (parkMs > 0 && turn.park(parkMs)) {
      if (result.partial && result.partial.turn) result.partial.turn = { ...result.partial.turn, parkedForSec: Math.round(parkMs / 1000) };
    } else {
      turn.leave();
    }
  }
  return result;
}

async function runStages(params, deps, held) {
  const tools = deps.tools || await defaultTools();
  const { cwd, lang } = params;
  const out = { ok: true, stage: "start", stagesRun: [], stagesSkipped: [], warnings: [] };
  let stage = "preflight";

  const call = async (name, p) => {
    const [toolSchema, fn] = tools[name];
    const parsed = toolSchema.safeParse({ ...p, cwd });
    if (!parsed.success) throw new Error(`${name} params invalid: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
    const startedAt = deps.now();
    try {
      const result = await fn(parsed.data, { progress: deps.progress });
      deps.recordTiming({ cwd, tool: name, startedAt, durationMs: deps.now() - startedAt, result });
      deps.checkpoint.record(name, parsed.data, result);
      out.stagesRun.push(name);
      return result;
    } catch (e) {
      deps.recordTiming({ cwd, tool: name, startedAt, durationMs: deps.now() - startedAt, outcome: "error" });
      throw e;
    }
  };
  // A build step the time limit stopped is a harness stop, not a red test: retry it with a doubled limit before
  // the ship ends as build-red, instead of handing the restart to the caller. Not when ship_build already raised
  // the limit in place (limitStretched: the machine was under load and the step got its extra time up to the
  // call ceiling) — a restart from zero under the same load only repeats the wait. Nor when the build's own time
  // guard ended it (inner): a higher step limit does not move that guard (#1405).
  const noteLoad = (b) => {
    if (!b || (!b.loadWait && !b.limitStretched && !b.heldBack)) return;
    const m = out.machineLoad || { waitedMs: 0, stretched: [] };
    const heldMs = (m.heldMs || 0) + (b.heldBack || []).reduce((n, h) => n + h.heldMs, 0);
    out.machineLoad = { waitedMs: m.waitedMs + ((b.loadWait && b.loadWait.waitedMs) || 0), stretched: [...m.stretched, ...(b.limitStretched || [])], ...(heldMs ? { heldMs } : {}) };
  };
  const stretchedStep = (b) => (b.limitStretched || []).some((x) => x.step === b.timeoutHit.step);
  const buildCall = async (p) => {
    let q = p;
    let b = await call("ship_build", q);
    noteLoad(b);
    for (let tries = 0; b && !b.success && b.timeoutHit && !b.timeoutHit.inner && !stretchedStep(b) && tries < BUILD_TIMEOUT_RETRIES; tries++) {
      const cur = b.timeoutHit.limitSec || q.stepTimeoutSec || 300;
      if (cur >= BUILD_TIMEOUT_CAP_SEC) break;
      const next = Math.min(cur * 2, BUILD_TIMEOUT_CAP_SEC);
      out.warnings.push(`${b.timeoutHit.step} stopped at the ${cur} s step limit — retried with ${next} s`);
      (out.buildTimeoutRetries = out.buildTimeoutRetries || []).push({ step: b.timeoutHit.step, fromSec: cur, toSec: next });
      q = { ...q, stepTimeoutSec: next };
      b = await call("ship_build", q);
      noteLoad(b);
    }
    return b;
  };
  const resumed = openOwnCheckpoint(cwd, deps);
  const run = { ...((resumed || {}).run || {}) };
  const saveRun = (patch) => {
    Object.assign(run, patch);
    const cp = deps.checkpoint.open(cwd);
    if (cp) deps.checkpoint.write(cwd, { ...cp, run });
  };
  /** GitHub refused a push because of a workflow commit this ship added itself: go on without it. */
  const dropRefusedWorkflow = (error) => {
    if (!isWorkflowScopeRefusal(error)) return false;
    let dropped = false;
    // The newest first: taking a commit out rewrites the ones after it, never the ones before.
    for (const name of ["localCi", "tagWorkflow"]) {
      const t = run[name];
      if (!t || !t.added || !deps.tagWorkflow.drop(cwd, t.sha, (run.preflight && run.preflight.base) || params.base || "main")) continue;
      saveRun({ [name]: { added: false, reason: "GitHub refused the push of workflow files: this session's token has no `workflow` scope" } });
      dropped = true;
    }
    return dropped;
  };
  /** The tree a green build (plus the bump) stands for; a re-call builds again only when it changed. */
  const noteTested = async () => saveRun({ bumpTree: await deps.treeHash(cwd, { exclude: [LEDGER_PATH] }) });
  const needs = (need, detail, resume = {}) => ({
    ok: false, stage, needs: need, detail, resume, partial: out,
  });
  const resolvedAll = () => mergeResolved(run.mergeDecisions && run.mergeDecisions.resolved, params.mergeDecisions && params.mergeDecisions.resolved);
  const decisionsResume = { mergeDecisions: { resolved: [{ hunk: "<lost[].id>", action: "restored|decided", aspect: "<file›element›property> (decided)", value: "<chosen value> (decided)", by: "<shipper>" }] }, hint: RESOLVE_HINT };
  /** The content gate: null when nothing upstream is lost (or the check could not run — fail open, warned). */
  const contentGate = (where, base, branch, extra = {}) => {
    const resolved = resolvedAll();
    const g = deps.survival({ cwd, base, branch, resolved });
    out.survival = { where, survivedCount: g.survivedCount, resolvedCount: g.resolvedCount, open: g.open.length, ...(g.skipped ? { skipped: g.skipped } : {}) };
    if (g.skipped) out.warnings.push(`survival check skipped (${where}): ${g.skipped}`);
    if (resolved.length) saveRun({ mergeDecisions: { resolved } });
    if (!g.ok) return needs("merge-decisions", { ...gateDetail(g, where), ...extra }, decisionsResume);
    const rec = deps.recordDecisions(cwd, resolved, { by: gitTry(["config", "user.name"], { cwd }) || null, ship: branch || null });
    if (rec && rec.count) out.mergeDecisions = { recorded: rec.count, committed: !!rec.committed };
    return null;
  };

  /** Not ready, uncommitted work or open gaps: the `needs` a preflight result ends the ship with, else null. */
  const preflightStop = (r) => {
    if (!r.ready && r.uncommittedWork) {
      return needs("uncommitted-work", { files: r.uncommittedWork.files, ahead: r.uncommittedWork.ahead, warnings: r.warnings || [] },
        { hint: "commit the listed tracked changes as the ship's work commit (conventional message from the PR title), then call ship_run again" });
    }
    if (!r.ready) return needs("preflight-failed", { errors: r.errors || [], warnings: r.warnings || [] });
    if (!r.needsRebase && r.validationGaps && r.validationGaps.length && !params.acceptGaps) {
      return needs("validation-gaps", { gaps: r.validationGaps }, { hint: "close the gaps, call ship_run again with the updated validation" });
    }
    return null;
  };
  const preflightParams = (earlyPush, autoPush = true) => ({
    earlyPush, ...(autoPush ? {} : { autoPush: false }), validation: params.validation, outOfBandGlobs: params.outOfBandGlobs,
    ...(params.versionFiles ? { versionFiles: params.versionFiles } : {}),
    ...(params.base ? { base: params.base } : {}),
  });

  let turn = null;

  try {
    let cp = resumed || {};
    const steps = cp.steps || {};
    const merged = !!(steps.release && steps.release.merged);
    let pre = run.preflight || null;
    const forget = () => {
      for (const o of [steps, run]) for (const k of Object.keys(o)) delete o[k];
      pre = null;
      cp = { ...cp, steps, run, startedAt: deps.now() };
      deps.checkpoint.write(cwd, cp);
    };
    // Another base than last time is another ship; the old one may not even exist any more.
    if (!merged && pre && params.base && params.base !== pre.base) forget();
    // The last call sent this ship to its release and never said how that ended. Asked before anything else:
    // merging the base in, bumping or committing would make HEAD unknown to the PR that landed.
    const earlier = !merged && run.releasing && pre && pre.mode === "git" ? deps.landed(cwd, { branch: pre.branch, base: pre.base }) : null;
    if (earlier && earlier.unknown) {
      stage = "release";
      return needs("release-failed", { reason: "merge-unconfirmed", prLeftOpen: null, error: `cannot tell whether an earlier call merged this ship (${earlier.unknown}). This call changed nothing` },
        { hint: "call ship_run again with the same params once GitHub answers: a merge that landed is finished, never repeated. If origin has that base no longer, pass the new `base`" });
    }
    const done = merged || !!earlier;
    // Released, and the branch went on since: the newer commits are a ship of their own, never a second v<vNew>.
    const gone = !done && run.releasing && pre && pre.mode === "git" && steps.bump && steps.bump.vNew
      ? deps.released(cwd, { branch: pre.branch, base: pre.base, version: steps.bump.vNew }) : null;
    if (gone) {
      out.earlierShip = gone;
      out.warnings.push(`the earlier ship IS merged into ${gone.merged} (${gone.mergeSha}, ${gone.tag}); the commits made since are a new ship`);
      forget();
      if (!params.bump || isReleasedEntry(cwd, params.changelogEntry)) {
        stage = "bump";
        return needs("bump-required", { earlierShip: gone, hint: "decide the bump of the newer commits (versioning.md § When to bump) and pass their own title, body, bump and changelogEntry; the ones passed belong to the merged ship" });
      }
    }
    // A recorded bump counts only while the branch still carries it — in EVERY
    // bump target (plugin.json files, marketplace.json, package.json), not just
    // the one readVersion names. A conflict rebase that dropped the release
    // commit left the checkpoint naming a bump the tree no longer had, and
    // #1027 merged without a version bump.
    if (!done && steps.bump && steps.bump.vNew) {
      const current = (() => { try { return readVersion(cwd, params.versionFiles || []).version; } catch { return null; } })();
      const drifted = bumpTargetDrift(cwd, steps.bump.vNew, params.versionFiles);
      if (current && current !== steps.bump.vNew) {
        out.warnings.push(`checkpoint bump to ${steps.bump.vNew} is not on the branch (version ${current}) — bumping again`);
        delete steps.bump;
        cp = { ...cp, steps };
        deps.checkpoint.write(cwd, cp);
      } else if (drifted.length) {
        // The source of truth carries the bump but another target does not: bumping again would skip
        // a version, so bring the stragglers to the recorded version (the release commit takes them).
        try { updateVersionFiles(current, steps.bump.vNew, cwd, params.versionFiles || []); } catch { /* verified below by the release */ }
        out.warnings.push(`checkpoint bump to ${steps.bump.vNew} was missing in ${drifted.join(", ")} — synced`);
      }
    }
    // The process died after the version files were raised and before the checkpoint said so. A version the base
    // this branch stands on has as well is another ship's.
    const intent = run.bumpIntent;
    if (!done && !steps.bump && intent && intent.vNew) {
      const current = (() => { try { return readVersion(cwd, params.versionFiles || []); } catch { return {}; } })();
      const from = pre && gitTry(["merge-base", "HEAD", `origin/${pre.base}`], { cwd });
      const theirs = from ? baseVersionOf(cwd, pre.base, current.file, from) : null;
      if (current.version === intent.vNew && theirs !== intent.vNew) {
        steps.bump = intent;
        try { updateVersionFiles(intent.vOld, intent.vNew, cwd, params.versionFiles || []); } catch { /* as far as it came */ }
        cp = { ...cp, steps };
        deps.checkpoint.write(cwd, cp);
        out.warnings.push(`version files already carry v${intent.vNew} from an interrupted call — bump finished, not repeated`);
      }
    }
    const bumped = !!steps.bump;

    // ── the repo's ship turn ─────────────────────────────────────────────────
    if (!done && params.shipTurn !== false) {
      stage = "turn";
      let stop = null;
      let checked = false;
      let lastNote = 0;
      const onWait = async ({ position, ahead, waitedMs }) => {
        // Before a long wait: a ship that cannot run anyway (dirty tree, open gaps) says so now,
        // not after its turn came. Nothing is pushed here (no early push, no catch-up push of unpushed
        // commits) — a push starts CI, and CI starts when the turn is ours.
        if (!checked && !bumped) {
          checked = true;
          const r = await call("ship_preflight", preflightParams(false, false));
          out.preflight = r;
          stop = preflightStop(r);
          if (stop) return "abort";
        }
        if (deps.progress && deps.now() - lastNote >= TURN_NOTE_MS) {
          lastNote = deps.now();
          const names = ahead.map((a) => a.branch).filter(Boolean).slice(0, 3).join(", ");
          deps.progress(`ship turn: waiting ${fmtMin(waitedMs)}, place ${position} (${ahead.length} ahead${names ? `: ${names}` : ""})`);
        }
        return undefined;
      };
      turn = await deps.turn(cwd, {
        branch: cp.branch || gitTry(["rev-parse", "--abbrev-ref", "HEAD"], { cwd }) || null, worktree: cwd,
        waitMs: (params.turnWaitSec ?? DEFAULT_TURN_WAIT_MS / 1000) * 1000, onWait,
      });
      held.turn = turn;
      out.turn = { outcome: turn.outcome, waitedMs: turn.waitedMs, position: turn.position, ...(turn.reason && { reason: turn.reason }) };
      if (stop) return stop;
      if (turn.outcome === "timeout") {
        return needs("turn-wait", { position: turn.position, ahead: turn.ahead, waitedMs: turn.waitedMs, parked: !!turn.parked },
          { hint: "other ships of this repo are still ahead; this ship's place is kept. Call ship_run again with the same params — do not build, merge or push by hand meanwhile" });
      }
      stage = "preflight";
    }

    // ── preflight + conflict-free rebase loop ────────────────────────────────
    if (!done && !bumped) {
      // An early draft PR starts CI during the build. Where GitHub leaves out what is green here, that start would
      // only pay for a state nobody has tested yet, and a second time for the release commit.
      const early = params.earlyPush && !deps.localCi.first(cwd);
      for (let round = 0; ; round++) {
        const r = await call("ship_preflight", preflightParams(early));
        out.preflight = r;
        // An earlier call added the workflow and ended before its push: this push is refused for it, on every call.
        if (dropRefusedWorkflow([...(r.errors || []), r.earlyPush && r.earlyPush.error].join("\n"))) continue;
        const stop = preflightStop(r);
        if (stop && !r.ready) return stop;
        if (r.needsRebase) {
          if (round >= MAX_REBASE_ROUNDS) return needs("rebase-required", { reason: "base kept moving during the rebase loop" });
          const rb = deps.rebase(r.base, cwd);
          if (!rb.ok) {
            return needs("conflict", { base: r.base, files: rb.files || [], reason: rb.reason, method: "merge", ...(rb.generatedFiles ? { generatedFiles: rb.generatedFiles } : {}) },
              { hint: ignoredHint(rb, r.base) || `git merge origin/${r.base}, resolve hunk by hunk keeping both intents (merge-safety.md; never --ours/--theirs${rb.generatedFiles ? `, except the generatedFiles: those take the base's side, git checkout --theirs -- <file>` : ""}), commit, push, then call ship_run again` });
          }
          out.rebased = { rounds: round + 1, ...rb };
          continue;
        }
        if (r.validationGaps && r.validationGaps.length && !params.acceptGaps) {
          return needs("validation-gaps", { gaps: r.validationGaps }, { hint: "close the gaps, call ship_run again with the updated validation" });
        }
        if (r.mode === "git") {
          const blocked = contentGate("preflight", r.base, r.branch);
          if (blocked) return blocked;
        }
        pre = {
          base: r.base, branch: r.branch, mode: r.mode, intermediate: !!r.intermediate, inWorktree: !!r.inWorktree,
          mergeStrategy: overlapStrategy(r), earlyPushed: !!(r.earlyPush && r.earlyPush.pushed),
          outOfBandDeploys: r.outOfBandDeploys || null, components: r.components || null,
          workflowHygiene: r.workflowHygiene || null,
        };
        saveRun({ preflight: pre });
        break;
      }
    } else {
      out.stagesSkipped.push("ship_preflight");
    }
    if (!pre) pre = { base: cp.base || params.base || "main", branch: cp.branch, mode: "git", intermediate: false, inWorktree: false, mergeStrategy: "squash" };

    // ── the workflow that sets this ship's tag (#1437) ──────────────────────
    // Before the build, so the build and the PR's checks see the tree that merges. Never stops a ship.
    if (!done && !bumped && !run.tagWorkflow) {
      const t = deps.tagWorkflow.add({ cwd, base: pre.base, mode: pre.mode, intermediate: pre.intermediate, bump: params.bump, tag: params.tag });
      if (t) saveRun({ tagWorkflow: t });
      if (t && t.note) out.warnings.push(t.note);
    }

    // ── private repo: GitHub leaves out the test jobs that were green here ────
    if (!done && !bumped && !run.localCi) {
      const a = deps.localCi.adopt({ cwd, mode: pre.mode, intermediate: pre.intermediate });
      if (a) saveRun({ localCi: a });
      if (a && !a.added) out.warnings.push(`the CI test jobs keep running on GitHub: ${a.reason}`);
    }

    // ── early CI-quota probe (before ship_build picks the test scope) ───────
    if (!done && !bumped && pre.mode === "git") out.ciQuota = deps.probe(cwd, {});

    // ── build ────────────────────────────────────────────────────────────────
    stage = "build";
    const buildParams = Object.fromEntries(Object.entries(params.build || {}).filter(([, v]) => v !== undefined));
    if (!done && !bumped) {
      const tree = await deps.treeHash(cwd);
      const landed = steps.build && run.build && tree && run.buildTree === tree;
      if (landed) {
        out.stagesSkipped.push("ship_build");
      } else {
        let b = await buildCall(buildParams);
        if (!b.success) return needs("build-red", { steps: (b.steps || []).filter((s) => s && !s.success), timeoutHit: b.timeoutHit || null });
        // Early-push draft PR: its first check runs may already show the minutes are out.
        if (b.fullSuiteVia === "ci" && pre.earlyPushed) {
          const p2 = deps.probe(cwd, { force: true, branch: pre.branch });
          out.ciQuotaRecheck = p2;
          if (p2.status === "exhausted") {
            b = await buildCall(buildParams); // the recorded block makes it the full local suite
            out.switchedToFullSuite = true;
            if (!b.success) return needs("build-red", { steps: (b.steps || []).filter((s) => s && !s.success), timeoutHit: b.timeoutHit || null });
          }
        }
        saveRun({
          buildTree: await deps.treeHash(cwd),
          build: { steps: b.steps || [], testScope: b.testScope || null, fullSuiteVia: b.fullSuiteVia || null, localCi: b.localCi || null, testScopeReason: b.testScopeReason || null, relatedFiles: b.relatedFiles || null, buildId: b.buildId || null },
        });
      }
      if (params.codexGate && !params.codex) {
        stage = "build-done";
        return needs("codex-judgment", { build: run.build }, { codex: { rc: "<exit code>", outcome: "clean|fixed|rc75|timeout|skipped" } });
      }
    } else {
      out.stagesSkipped.push("ship_build");
    }

    // ── CHANGELOG + version bump ─────────────────────────────────────────────
    stage = "bump";
    cp = deps.checkpoint.open(cwd) || cp;
    let bumpResult = (cp.steps && cp.steps.bump) || null;
    const finalShip = !pre.intermediate;
    // #1191: no checkpoint bump, but the branch already carries an unreleased one (resume after a blocked exit and
    // ship_cleanup): reuse it, never bump again.
    if (!done && finalShip && !bumpResult && params.bump && params.bump !== "none" && pre.mode === "git" && deps.landedBump) {
      const current = (() => { try { return readVersion(cwd, params.versionFiles || []).version; } catch { return null; } })();
      const landed = current ? deps.landedBump(cwd, pre.base, current, params.commitMessage, params.versionFiles || []) : null;
      if (landed) {
        bumpResult = { success: true, bump: params.bump, vOld: landed.vOld, vNew: landed.vNew, reused: true };
        deps.checkpoint.record("ship_version_bump", { bump: params.bump, cwd }, bumpResult);
        out.bump = bumpResult;
        out.warnings.push(`branch already carries the release commit for v${landed.vNew} (${String(landed.commit).slice(0, 7)}) — bump reused, not repeated`);
        await noteTested();
      }
    }
    if (!done && finalShip && !bumpResult && params.bump !== "none") {
      if (!params.bump) return needs("bump-required", { hint: "decide patch/minor/major/none (versioning.md § When to bump) and pass bump + changelogEntry" });
      if (params.bump === "major" && !params.majorConfirmed) return needs("major-bump", { hint: "ask the user (BLOCK under lockout); re-call with majorConfirmed:true" });
      const current = (() => { try { return readVersion(cwd, params.versionFiles || []).version; } catch { return null; } })();
      if (current && params.changelogEntry) {
        const vNext = bumpVersion(current, params.bump);
        const root = gitTry(["rev-parse", "--show-toplevel"], { cwd }) || cwd;
        const file = join(root, "CHANGELOG.md");
        const next = insertChangelogEntry(existsSync(file) ? readFileSync(file, "utf8") : "", vNext, params.changelogEntry, deps.now());
        if (next !== null) { writeFileSync(file, next); out.changelog = { version: vNext, inserted: true }; }
        else out.changelog = { version: vNext, inserted: false, reason: "heading exists" };
      }
      if (current) saveRun({ bumpIntent: { bump: params.bump, vOld: current, vNew: bumpVersion(current, params.bump) } });
      const v = await call("ship_version_bump", { bump: params.bump, ...(params.versionFiles ? { versionFiles: params.versionFiles } : {}) });
      out.bump = v;
      if (v.needs === "version-file-missing") return needs("version-file-missing", { hint: v.hint });
      bumpResult = v;
      // #1398: the tree the green build + bump produced. A merge-decisions re-call that only adds the ledger leaves
      // it unchanged, so a version-relative buildCmd is not rerun against the bumped version.
      if (v.success && !v.skipped) await noteTested();
      if (!v.success && !v.skipped) {
        // Never bump twice: the checkpoint now carries the raised version.
        return needs("bump-mismatch", { vNew: v.vNew, mismatches: v.mismatches || [] }, { hint: "bring the listed files to vNew by hand, then call ship_run again (the bump is not repeated)" });
      }
    } else {
      out.stagesSkipped.push("ship_version_bump");
    }
    const bump = params.bump || (bumpResult && bumpResult.bump) || undefined;
    let version = (bumpResult && bumpResult.vNew) || (() => { try { return readVersion(cwd, params.versionFiles || []).version; } catch { return null; } })();

    // ── release ──────────────────────────────────────────────────────────────
    stage = "release";
    let rel = null;
    // A re-call answering merge-decisions after the bump: the branch changed since the build
    // (restored hunks, ledger commit) — gate + record, then retest before the release pushes it.
    // The same after any other fix committed between two calls (red checks, a conflict by hand): the green
    // build this ship reports must be the one of the tree it merges. No tested tree on record: build.
    if (!done && bumped && pre.mode === "git") {
      const answered = !!(params.mergeDecisions && params.mergeDecisions.resolved && params.mergeDecisions.resolved.length);
      if (answered) {
        const blocked = contentGate("resume", pre.base, pre.branch);
        if (blocked) return blocked;
      }
      if (!run.bumpTree || (await deps.treeHash(cwd, { exclude: [LEDGER_PATH] })) !== run.bumpTree) {
        const b = await buildCall(buildParams);
        if (!b.success) return needs("build-red", { steps: (b.steps || []).filter((s) => s && !s.success), ...(answered ? { afterMergeDecisions: true } : { afterChange: true }) });
        await noteTested();
        saveRun({ buildTree: await deps.treeHash(cwd), build: { ...(run.build || {}), steps: b.steps || [], testScope: b.testScope || null, fullSuiteVia: b.fullSuiteVia || null, localCi: b.localCi || null } });
      }
    }
    if (merged) {
      out.stagesSkipped.push("ship_release");
      rel = { ...steps.release, success: true, resumed: true };
    } else {
      let rebuilt = false;
      const prText = prTextDefaults(params, { cwd, base: pre.base, branch: pre.branch });
      if (prText.defaulted.length) out.warnings.push(`PR ${prText.defaulted.join(" and ")} not passed — derived from the branch's commits`);
      if (!earlier) saveRun({ releasing: true });
      for (let attempt = 0; attempt < 4; attempt++) {
        rel = await call("ship_release", {
          base: pre.base, title: prText.title, body: prText.body,
          commitMessage: earlier ? null : params.commitMessage || (version ? `chore(release): v${version}` : null),
          ...(params.tag !== undefined ? { tag: params.tag } : {}),
          ...(bump ? { bump } : {}),
          ...(params.versionFiles ? { versionFiles: params.versionFiles } : {}),
          releaseNotes: params.changelogEntry || null,
          mergeStrategy: params.mergeStrategy || pre.mergeStrategy || "squash",
          skipChecks: params.skipChecks, interactive: params.interactive,
          ...(params.quotaDecision ? { quotaDecision: params.quotaDecision } : {}),
          ...(params.checksTimeoutSec ? { checksTimeoutSec: params.checksTimeoutSec } : {}),
          ...(params.validation ? { validation: params.validation } : {}),
          acceptGaps: params.acceptGaps,
          ...(run.build && run.build.fullSuiteVia ? { fullSuiteVia: run.build.fullSuiteVia } : {}),
          mergeDecisions: resolvedAll().map((r) => ({ hunk: r.hunk, action: r.action })),
        });
        if (rel.merged) break; // landed — never retried, whatever came after
        if (rel.reason === "git-probe-timeout" && attempt === 0) continue;
        if (rel.reason === "validation-gaps") return needs("validation-gaps", { gaps: rel.gaps || rel.validationGaps || rel.error });
        if (rel.reason === "full-suite-required") {
          if (rebuilt) return needs("full-suite-required", { error: rel.error, prLeftOpen: rel.prLeftOpen || null });
          // Full local suite on this tree. It takes 30+ min on a busy machine: a shorter limit only wastes the run.
          const b = await buildCall({ ...buildParams, ciSuite: false, testCmd: null, stepTimeoutSec: Math.max(buildParams.stepTimeoutSec || 0, 3600) });
          if (!b.success) return needs("build-red", { steps: (b.steps || []).filter((s) => s && !s.success), fullSuite: true });
          saveRun({ build: { ...(run.build || {}), steps: b.steps || [], testScope: b.testScope || "full", fullSuiteVia: "local", localCi: b.localCi || null } });
          rebuilt = true;
          continue;
        }
        if (rel.mergeDecisionsRequired) {
          return needs("merge-decisions", { ...rel.mergeDecisionsRequired, prLeftOpen: rel.prLeftOpen || null }, decisionsResume);
        }
        if (rel.rebaseRequired) {
          let raised = rel.autoRebased;
          if (!rel.autoRebased) {
            const rb = deps.rebase(pre.base, cwd);
            if (!rb.ok) return needs("conflict", { base: pre.base, files: rb.files || [], reason: rb.reason, method: "merge", ...(rb.generatedFiles ? { generatedFiles: rb.generatedFiles } : {}), prLeftOpen: rel.prLeftOpen || null },
              ignoredHint(rb, pre.base) ? { hint: ignoredHint(rb, pre.base) } : undefined);
            out.rebased = { ...(out.rebased || {}), afterRelease: rb };
            raised = rb.versionRebase;
          }
          // The merge raised the version above the other ship's: recorded before anything can end the call, or the
          // next one takes the old number for a lost bump and raises it once more.
          if (bumpResult && raised && raised.bump !== "none" && raised.to) {
            version = raised.to;
            bumpResult = { ...bumpResult, vNew: version };
            const now = deps.checkpoint.open(cwd);
            if (now) deps.checkpoint.write(cwd, { ...now, steps: { ...now.steps, bump: { ...now.steps.bump, vNew: version } } });
          }
          if (pre.mode === "git") {
            const blocked = contentGate("after-integration", pre.base, pre.branch, { prLeftOpen: rel.prLeftOpen || null });
            if (blocked) return blocked;
          }
          const b = await buildCall(buildParams); // retest the rebased tree
          if (!b.success) return needs("build-red", { steps: (b.steps || []).filter((s) => s && !s.success), afterRebase: true });
          await noteTested();
          saveRun({ build: { ...(run.build || {}), steps: b.steps || [], testScope: b.testScope || null, fullSuiteVia: b.fullSuiteVia || null, localCi: b.localCi || null } });
          out.purposeRecheck = !!rel.baseAdvancedDuringChecks; // the model re-runs the Step 1d full check
          continue;
        }
        if (rel.checksBlocked || rel.ciQuotaDecisionNeeded) {
          return needs("checks-failed", {
            status: rel.checks && rel.checks.status, failedChecks: rel.failedChecks || [], ciQuotaDecisionNeeded: rel.ciQuotaDecisionNeeded || null,
            error: rel.error, prLeftOpen: rel.prLeftOpen || null,
          }, rel.ciQuotaDecisionNeeded ? { quotaDecision: "<the user's answer>" } : {});
        }
        if (rel.success === false && dropRefusedWorkflow(rel.error)) {
          await noteTested();
          continue;
        }
        if (rel.success === false) {
          return needs("release-failed", { reason: rel.reason || null, error: rel.error || null, prLeftOpen: rel.prLeftOpen || null },
            !rel.reason && noAnswer(rel.error || "") ? { hint: "GitHub or the network did not answer; nothing was merged. Call ship_run again with the same params once it does: build and bump are kept" } : {});
        }
        break; // file-only / no-remote / intermediate shapes
      }
      if (rel && !rel.merged && rel.rebaseRequired) return needs("rebase-required", { error: rel.error });
    }
    out.release = rel;
    // Said once, here. The setup is not offered again: it would be refused for the same reason.
    if (run.tagWorkflow) out.tagWorkflow = run.tagWorkflow;
    if (run.tagWorkflow && !run.tagWorkflow.added && rel && rel.merged) {
      out.warnings.push(`tag-on-version.yml was not set up: ${run.tagWorkflow.reason}`);
      if (rel.tagHandoff && rel.tagHandoff.setupOffer) {
        delete rel.tagHandoff.setupOffer;
        rel.tagHandoff.setupRefused = run.tagWorkflow.reason;
        deps.tagWorkflow.clearOffer(cwd);
      }
    }
    // Landed: the next ship of this repo may start now, cleanup and hygiene need no turn.
    if (turn && turn.held && rel && rel.merged) turn.leave();

    // An earlier call merged: what lies in the tree now was made after it, if this is still the ship's branch.
    const late = done && gitTry(["rev-parse", "--abbrev-ref", "HEAD"], { cwd }) === pre.branch ? dirtyState({ cwd }) : null;
    if (late && late.untracked.length) out.warnings.push(`not part of the merged ship, still untracked here: ${late.untracked.slice(0, 5).join(", ")}${late.untracked.length > 5 ? ` and ${late.untracked.length - 5} more` : ""}`);
    if (late && late.modified.length) {
      return needs("uncommitted-work", { files: late.modified, merged: rel.merged, mergeSha: rel.mergeSha, tag: rel.tag || null },
        { hint: `the earlier work IS merged into ${rel.merged}; the listed changes were made after it and are not. Commit them and call ship_run again (they become a ship of their own), or drop them and call again to finish this one` });
    }

    // ── cleanup ──────────────────────────────────────────────────────────────
    stage = "cleanup";
    // A cloud session may push to its assigned branch only: deleting it leaves the next task of
    // the thread on the base branch without a place to work. It is kept and moved to the base.
    const keep = isCloudSession() || (params.keep !== undefined ? params.keep : pre.inWorktree);
    if (!keep && pre.inWorktree) {
      out.cleanup = { done: false, reason: "exit-worktree-first" };
    } else if (pre.branch) {
      const c = await call("ship_cleanup", { branch: pre.branch, base: pre.base, keep: !!keep });
      out.cleanup = c;
      out.porcelain = c.porcelain || [];
      if (c.success === false) out.warnings.push(`cleanup not finished: ${c.error || c.reason || "unknown"}`);
      if (c.branchKept) out.warnings.push(`branch ${c.branchKept.branch} was kept: ${c.branchKept.reason}`);
    }
    out.kept = !!keep;

    // ── hygiene (deferred worker) ───────────────────────────────────────────
    stage = "hygiene";
    const landed = !!(rel && rel.merged);
    if (landed && !params.queued) {
      try {
        const h = await call("ship_hygiene", { trigger: "ship", lang });
        out.hygiene = h && h.card ? h.card : null;
      } catch (e) { out.warnings.push(`ship_hygiene: ${e.message}`); }
    }

    // ── final result ─────────────────────────────────────────────────────────
    stage = "done";
    const summary = deps.summarize({ cwd, branch: pre.branch });
    const tests = buildTests(run.build, lang);
    if (rel && rel.checks && rel.checks.status) {
      tests.push({ method: "CI-Checks", result: `${rel.checks.status}${rel.checks.passed ? ` · ${rel.checks.passed} ✓` : ""}${rel.checks.waitedMs ? ` · ${Math.round(rel.checks.waitedMs / 1000)} s` : ""}` });
    }
    const ci = localCiTest(rel, run.build, lang);
    if (ci) tests.push(ci);
    if (run.localCi) out.localCi = run.localCi;
    // A versioned file of the person was changed: said on the card, with the way to switch it off.
    if (run.localCi && run.localCi.added) {
      tests.push({ method: lang === "en" ? "CI file changed" : "CI-Datei ergänzt", result: `${run.localCi.jobs.join(", ")} (${lang === "en" ? "off" : "aus"}: # local-first: off)` });
    }
    if (out.hygiene && out.hygiene.tests) tests.push(out.hygiene.tests);
    if (out.turn && out.turn.waitedMs >= 10_000) {
      tests.push({ method: lang === "en" ? "Ship turn" : "Ship-Reihenfolge", result: lang === "en" ? `waited ${fmtMin(out.turn.waitedMs)} for ${out.turn.position - 1} ship(s) ahead` : `${fmtMin(out.turn.waitedMs)} auf ${out.turn.position - 1} Ship(s) davor gewartet` });
    }
    const ml = out.machineLoad;
    if (ml && (ml.waitedMs >= 10_000 || ml.stretched.length || ml.heldMs)) {
      const en = lang === "en";
      const parts = [];
      if (ml.waitedMs >= 10_000) parts.push(en ? `waited ${fmtMin(ml.waitedMs)} for a free machine` : `${fmtMin(ml.waitedMs)} auf freie Ressourcen gewartet`);
      if (ml.stretched.length) parts.push(en ? `time limit raised ${ml.stretched.length}x under load` : `Zeitlimit ${ml.stretched.length}x unter Last verlängert`);
      if (ml.heldMs) parts.push(en ? `steps held back for ${fmtMin(ml.heldMs)} by the load governor` : `Schritte ${fmtMin(ml.heldMs)} vom Last-Wächter gebremst`);
      tests.push({ method: en ? "Machine load" : "PC-Last", result: parts.join(" · ") });
    }
    const dur = shipDurationTest(summary, lang);
    if (dur) tests.push(dur);
    return {
      ...out, stage,
      version, bump: bump || null, mode: pre.mode, intermediate: pre.intermediate, base: pre.base, branch: pre.branch,
      pr: rel ? (rel.pr || rel.prNumber || null) : null, prUrl: rel ? rel.prUrl || null : null,
      merged: rel ? rel.merged || null : null, mergeSha: rel ? rel.mergeSha || null : null, pushed: rel ? rel.pushed ?? null : null,
      tag: rel ? rel.tag || null : null, tagVerified: rel ? rel.tagVerified ?? null : null,
      channels: rel ? rel.channels || null : null, betaLag: rel ? rel.betaLag ?? null : null, stableLag: rel ? rel.stableLag ?? null : null,
      landingLock: rel ? rel.landingLock || null : null, prLeftOpen: rel ? rel.prLeftOpen || null : null,
      testScope: run.build ? run.build.testScope : null, fullSuiteVia: run.build ? run.build.fullSuiteVia : null,
      outOfBandDeploys: pre.outOfBandDeploys || null, components: pre.components || null, workflowHygiene: pre.workflowHygiene || null,
      codex: params.codex || null, tests, timings: summary,
    };
  } catch (e) {
    const message = e && e.message;
    const rel = out.release;
    if (!rel || !rel.merged) return needs("tool-error", { message });
    // Never let a failed cleanup read like a failed merge.
    return needs("tool-error", { message: `${stage} failed after the merge: ${message}`, merged: rel.merged, mergeSha: rel.mergeSha || null, pr: rel.pr || null, tag: rel.tag || null, tagVerified: rel.tagVerified ?? null },
      { hint: "the PR IS merged, do not merge, bump or tag again: call ship_run again with the same params, it only finishes the cleanup" });
  }
}
