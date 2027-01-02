/**
 * @module ship/lib/github
 * @description Wrappers around the gh CLI for PR, merge, tag, and release operations.
 */

import { execFileSync } from "node:child_process";
import { remoteBranchTip, dropTracking } from "./remote-branch.js";

const DEFAULT_TIMEOUT = 30_000;

// #508 — grace window for an immediate "no checks" right after a push: an
// external status provider (Vercel etc.) can register seconds after the push
// that immediately precedes the checks gate, so a single probe cannot tell
// "nothing is wired up" from "not registered yet". Configurable via env for
// operators; tests override via the `noChecksGraceMs` option instead of the
// env var, so the suite never depends on process.env state.
const DEFAULT_NO_CHECKS_GRACE_MS = 90_000;
const DEFAULT_NO_CHECKS_GRACE_INTERVAL_MS = 5_000;

function envInt(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) ? n : fallback;
}

// ANSI escape pattern built at runtime to avoid literal control chars in source.
const ANSI_PATTERN = new RegExp(String.fromCharCode(27) + "\\[[0-9;]*[A-Za-z]", "g");

function gh(args, opts = {}) {
  const { cwd = process.cwd(), timeout = DEFAULT_TIMEOUT } = opts;
  return execFileSync("gh", args, { windowsHide: true,
    cwd,
    encoding: "utf8",
    timeout,
    stdio: ["pipe", "pipe", "pipe"],
  }).trim();
}

// --- #1202: REST path for hosts that block GraphQL -------------------------
// claude.ai cloud sessions answer every GraphQL call (all `gh pr …`) with HTTP 403
// "GitHub GraphQL is not available from Claude Code sessions". There the PR
// operations go through `gh api` REST calls instead: in a cloud session
// (CLAUDE_CODE_REMOTE=true) from the start, elsewhere after the first refused
// GraphQL call. One mechanism: restMode() decides, viaGh() runs and falls back.
//
// Env: DEVOPS_SHIP_GH_TRANSPORT=graphql pins the CLI path (never REST);
// DEVOPS_SHIP_GH_TRANSPORT=rest or DEVOPS_GH_REST=1 force REST.
//
// Refusal test: the measured proxy text (GRAPHQL_BLOCKED_RE) or the wider
// REST_REFUSAL_RE — and never when NOT_A_REFUSAL_RE matches. A working CLI also
// prefixes its own errors with "GraphQL:" ("Merge commits are not allowed"), and
// a bare "proxy" (a corporate `proxyconnect tcp` error) or "403" (a secondary
// rate limit) is an unrelated failure: those never switch.
const GRAPHQL_BLOCKED_RE = /GraphQL is not available|graphql[^\n]{0,80}\b403\b|\b403\b[^\n]{0,80}graphql/i;
const REST_REFUSAL_RE = /graphql[^\n]*(?:forbidden|blocked|rejected by|refused|denied|not supported|disabled)|(?:forbidden|blocked|rejected by|refused|denied)[^\n]*(?:graphql|\bgh pr\b)/i;
const NOT_A_REFUSAL_RE = /rate limit|too quickly|abuse detection|proxyconnect/i;
// A remembered refusal lasts one ship run's worth of time, not the MCP process:
// a single misread error must not pin every later ship of a long-lived server.
const GRAPHQL_BLOCKED_TTL_MS = 15 * 60 * 1000;
let graphqlBlockedUntil = 0;

/** Whether PR operations use the REST API (#1202). `env` is injectable for tests. */
export function restMode(env = process.env) {
  const pin = env.DEVOPS_SHIP_GH_TRANSPORT;
  if (pin === "graphql") return false;
  return Date.now() < graphqlBlockedUntil || pin === "rest" || env.CLAUDE_CODE_REMOTE === "true" || env.DEVOPS_GH_REST === "1";
}

/** Alias of {@link restMode} (earlier name). */
export function useRestTransport(env = process.env) {
  return restMode(env);
}

/** Tests: forget a remembered GraphQL refusal. */
export function resetRestMode() {
  graphqlBlockedUntil = 0;
}

/** Alias of {@link resetRestMode} (earlier name). */
export function resetGhTransport() {
  resetRestMode();
}

/** Remember a GraphQL refusal (for 15 minutes); true when `e` was one. */
function noteGraphqlBlocked(e) {
  const text = `${e?.stderr?.toString() || ""} ${e?.message || ""}`;
  if (process.env.DEVOPS_SHIP_GH_TRANSPORT === "graphql" || NOT_A_REFUSAL_RE.test(text)) return false;
  if (!GRAPHQL_BLOCKED_RE.test(text) && !REST_REFUSAL_RE.test(text)) return false;
  graphqlBlockedUntil = Date.now() + GRAPHQL_BLOCKED_TTL_MS;
  return true;
}

/** Run the GraphQL (`gh pr …`) path; on a GraphQL 403 switch to REST and run `rest` instead. */
function viaGh(graphql, rest) {
  if (restMode()) return rest();
  try {
    return graphql();
  } catch (e) {
    if (noteGraphqlBlocked(e)) return rest();
    throw e;
  }
}

/** One REST call through `gh api`; a JSON body goes over stdin. Returns the parsed JSON (null on an empty answer). */
function ghApi(method, endpoint, body, opts = {}) {
  const { cwd = process.cwd(), timeout = DEFAULT_TIMEOUT } = opts;
  const args = ["api", "-X", method, endpoint, "-H", "Accept: application/vnd.github+json"];
  if (body !== undefined) args.push("--input", "-");
  const out = execFileSync("gh", args, { windowsHide: true, cwd, encoding: "utf8", timeout,
    input: body !== undefined ? JSON.stringify(body) : undefined, stdio: ["pipe", "pipe", "pipe"] }).trim();
  return out ? JSON.parse(out) : null;
}

/** REST `mergeable` (true / false / null while GitHub computes it) in GraphQL words. */
function mergeableWord(v) {
  return v === true ? "MERGEABLE" : v === false ? "CONFLICTING" : "UNKNOWN";
}

/** REST `state` + `merged` in GraphQL words (OPEN / CLOSED / MERGED). */
function stateWord(pr) {
  if (!pr) return "";
  if (pr.merged || pr.merged_at) return "MERGED";
  return String(pr.state || "").toUpperCase();
}

function restPR(prNumber, opts) {
  return ghApi("GET", `repos/{owner}/{repo}/pulls/${prNumber}`, undefined, opts);
}

/**
 * Every page of a counted REST list. `gh --paginate` can stop silently behind the cloud proxy,
 * so the pages are asked for one by one and compared with GitHub's own count. A page that
 * fails or a list that stays short throws: unknown, never "that was all".
 */
function restList(endpoint, key, opts) {
  const found = new Map();
  for (let page = 1; ; page++) {
    const r = ghApi("GET", `${endpoint}?per_page=100&page=${page}`, undefined, opts);
    const batch = r?.[key];
    if (!Array.isArray(batch)) throw new Error(`incomplete answer: ${endpoint} page ${page} has no ${key}`);
    // Keyed by id: an entry added between two pages shifts the list and repeats one.
    batch.forEach((x, i) => found.set(x.id ?? `${page}:${i}`, x));
    const total = Number.isInteger(r.total_count) ? r.total_count : null;
    if (total !== null && found.size >= total) break;
    if (total === null ? batch.length < 100 : !batch.length) {
      if (total !== null) throw new Error(`incomplete answer: ${endpoint} gave ${found.size} of ${total}`);
      break;
    }
  }
  return [...found.values()];
}

/**
 * The PR's checks over REST in the shape of `gh pr checks --json bucket,state,name,workflow,link`:
 * check runs and commit statuses of the PR head.
 */
function restChecks(prNumber, opts) {
  const pr = restPR(prNumber, opts);
  const sha = pr?.head?.sha;
  if (!sha) throw new Error(`incomplete answer: PR #${prNumber} names no head commit`);
  const runs = restList(`repos/{owner}/{repo}/commits/${sha}/check-runs`, "check_runs", opts);
  const statuses = restList(`repos/{owner}/{repo}/commits/${sha}/status`, "statuses", opts);
  const RUN_BUCKET = { success: "pass", neutral: "pass", skipped: "skipping", failure: "fail", timed_out: "fail", action_required: "fail", startup_failure: "fail", stale: "fail", cancelled: "cancel" };
  const STATUS_BUCKET = { success: "pass", failure: "fail", error: "fail", pending: "pending" };
  const out = runs.map((r) => ({
    name: r.name || "",
    workflow: r.app?.name || "",
    link: r.html_url || "",
    state: String(r.status === "completed" ? r.conclusion || "" : r.status || "").toUpperCase(),
    bucket: r.status === "completed" ? RUN_BUCKET[r.conclusion] || "fail" : "pending",
  }));
  for (const st of statuses) out.push({ name: st.context || "", workflow: "", link: st.target_url || "", state: String(st.state || "").toUpperCase(), bucket: STATUS_BUCKET[st.state] || "pending" });
  return out;
}

/**
 * Delete a branch on origin after its PR merged (#442). Used where
 * `gh pr merge --delete-branch` is deliberately skipped — inside a worktree gh
 * would try to check out base locally — so the remote head never went away and
 * repos without `delete_branch_on_merge` accumulated stale `claude/*` heads
 * (34 on one consumer). The DELETE is safe for the worktree: it keeps working
 * on its local branch, and the next push re-creates the remote head.
 *
 * Tries the REST ref delete first (no local checkout involved), then
 * `git push origin --delete`. A branch that is proven to be gone already
 * (`delete_branch_on_merge`) counts as deleted. Never throws — the merge already
 * landed and a failed delete is a warning, not a failure (#398 post-merge contract).
 *
 * `expectSha`: the merged head. Somebody can push between the merge and the delete; then the
 * branch holds work that is in no base, so it stays (`moved`). An unreadable tip keeps it too.
 *
 * @param {string} branch
 * @param {{ cwd?: string, timeout?: number, expectSha?: string|null }} [opts]
 * @returns {{ ok: boolean, moved?: boolean, method?: "gh-api"|"git-push"|"already-gone", error?: string }}
 */
export function deleteRemoteBranch(branch, opts = {}) {
  const pinned = "expectSha" in opts;
  const { expectSha, ...callOpts } = opts;
  const errors = [];
  const check = () => {
    const tip = remoteBranchTip(branch, callOpts);
    if (!tip.known) return { ok: false, error: `origin did not say where ${branch} stands, so it was kept` };
    if (!tip.sha) return { ok: true, method: "already-gone" };
    if (!expectSha) return { ok: false, error: `the merged commit of ${branch} is unknown, so it was kept` };
    if (tip.sha !== expectSha) return { ok: false, moved: true, error: `origin/${branch} got commits after the merge (${tip.sha.slice(0, 8)}, merged was ${expectSha.slice(0, 8)}), so it was kept` };
    return null;
  };
  const viaApi = () => {
    gh(["api", "-X", "DELETE", `repos/{owner}/{repo}/git/refs/heads/${branch.split("/").map(encodeURIComponent).join("/")}`], callOpts);
    return "gh-api";
  };
  const viaPush = () => {
    const { cwd = process.cwd(), timeout = DEFAULT_TIMEOUT } = callOpts;
    // Pinned: origin itself refuses when the branch moved. No hook: nothing is pushed.
    const args = pinned ? ["push", "--no-verify", `--force-with-lease=refs/heads/${branch}:${expectSha}`, "origin", "--delete", `refs/heads/${branch}`] : ["push", "origin", "--delete", branch];
    execFileSync("git", args, { windowsHide: true, cwd, encoding: "utf8", timeout, stdio: ["pipe", "pipe", "pipe"] });
    return "git-push";
  };
  // REST cannot pin the tip. The cloud proxy refuses the push form, so REST comes first there.
  const ways = pinned && !restMode() ? [["git push --delete", viaPush], ["gh api", viaApi]] : [["gh api", viaApi], ["git push --delete", viaPush]];
  for (const [name, way] of ways) {
    const stop = pinned && check();
    if (stop) return stop;
    try {
      return { ok: true, method: way() };
    } catch (e) {
      errors.push(`${name}: ${sanitizeError(e) || "failed"}`);
    }
  }
  if (pinned) {
    const stop = check();
    if (stop && (stop.ok || stop.moved)) return stop;
  } else {
    const tip = remoteBranchTip(branch, callOpts);
    if (tip.known && !tip.sha) return { ok: true, method: "already-gone" };
  }
  return { ok: false, error: errors.join("; ") };
}

/**
 * Create a PR and return { number, url }.
 * Body is passed via stdin to avoid shell escaping issues.
 */
export function createPR({ title, body, base = "main", head, draft = false }, opts) {
  let error = null;
  try {
    const made = viaGh(() => createPRGh({ title, body, base, head, draft }, opts), () => {
      const pr = ghApi("POST", "repos/{owner}/{repo}/pulls", { title, body: body || "", base, head, draft: !!draft }, opts);
      return { number: pr?.number ?? null, url: pr?.html_url || "" };
    });
    if (made.number) return made;
  } catch (e) { error = e; }
  // The PR may be there all the same: the answer got lost, or the look before this call failed and it existed already.
  const there = findExistingPR({ base, head }, opts);
  if (there) return { ...there, existing: true };
  throw error || new Error(`GitHub did not name the pull request it opened for ${head}, and the list shows none. Call again: an open one is reused.`);
}

function createPRGh({ title, body, base, head, draft }, opts) {
  const cwd = opts?.cwd || process.cwd();
  // gh pr create does not support --json; parse URL from stdout instead
  const url = execFileSync(
    "gh",
    ["pr", "create", "--title", title, "--body-file", "-", "--base", base, "--head", head, ...(draft ? ["--draft"] : [])],
    { windowsHide: true,
      cwd,
      encoding: "utf8",
      input: body,
      timeout: DEFAULT_TIMEOUT,
      stdio: ["pipe", "pipe", "pipe"],
    },
  ).trim();
  const match = url.match(/\/pull\/(\d+)/);
  const number = match ? parseInt(match[1], 10) : null;
  return { number, url };
}

/**
 * Mark a draft PR ready for review (`gh pr ready`) and optionally refresh its
 * title/body. Used by ship_release for the draft that ship_preflight opened
 * early (earlyPush). Never throws — a failure is reported, the ship continues
 * (a draft PR still runs CI; only the merge call would be refused by GitHub).
 * @returns {{ ok: boolean, error?: string }}
 */
export function markPRReady(prNumber, { title, body } = {}, opts = {}) {
  if (restMode()) return markPRReadyRest(prNumber, { title, body }, opts);
  const cwd = opts?.cwd || process.cwd();
  try {
    gh(["pr", "ready", String(prNumber)], opts);
  } catch (e) {
    if (noteGraphqlBlocked(e)) return markPRReadyRest(prNumber, { title, body }, opts);
    return { ok: false, error: sanitizeError(e) };
  }
  if (title || body) {
    try {
      const args = ["pr", "edit", String(prNumber)];
      if (title) args.push("--title", title);
      if (body) args.push("--body-file", "-");
      execFileSync("gh", args, { windowsHide: true, cwd, encoding: "utf8", input: body || undefined, timeout: DEFAULT_TIMEOUT, stdio: ["pipe", "pipe", "pipe"] });
    } catch (e) {
      return { ok: true, editError: sanitizeError(e) };
    }
  }
  return { ok: true };
}

/** Rewrite an open PR's body: `edit(current) => next`. Plain REST, so it works with either transport. Throws. */
export function editPRBody(prNumber, edit, opts = {}) {
  const body = edit(restPR(prNumber, opts)?.body || "");
  ghApi("PATCH", `repos/{owner}/{repo}/pulls/${prNumber}`, { body }, opts);
}

/**
 * REST variant of markPRReady (#1202). The ready-for-review flip itself is a
 * GraphQL mutation on GitHub; the cloud proxy offers it as its own route
 * (`POST …/pulls/{n}/ccr/ready_for_review`). Title and body go through the
 * plain PR update.
 */
function markPRReadyRest(prNumber, { title, body } = {}, opts = {}) {
  try {
    const pr = restPR(prNumber, opts);
    if (pr?.draft) ghApi("POST", `repos/{owner}/{repo}/pulls/${prNumber}/ccr/ready_for_review`, undefined, opts);
  } catch (e) {
    return { ok: false, error: sanitizeError(e) };
  }
  if (title || body) {
    try {
      const patch = {};
      if (title) patch.title = title;
      if (body) patch.body = body;
      ghApi("PATCH", `repos/{owner}/{repo}/pulls/${prNumber}`, patch, opts);
    } catch (e) {
      return { ok: true, editError: sanitizeError(e) };
    }
  }
  return { ok: true };
}

/**
 * Block the current thread for `ms` milliseconds WITHOUT spawning a process.
 *
 * The previous backoff sleep was `execSync('node -e "setTimeout(…)"')` — a
 * shell-spawned (cmd.exe on Windows) child with its own 15 s cap. On a loaded
 * Windows box that spawn itself tripped `spawnSync cmd.exe ETIMEDOUT` *after*
 * `gh pr merge` had already landed, and the throw made the whole ship read as
 * failed with no merge state (#398). Atomics.wait cannot time out, cannot fail
 * to spawn, and costs nothing.
 */
export function sleepSync(ms) {
  if (!(ms > 0)) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Read a PR's state via gh; returns OPEN / CLOSED / MERGED or throws (an empty answer or an HTML page is no state). */
function readPRState(prNumber, opts) {
  const state = String(viaGh(
    () => gh(["pr", "view", String(prNumber), "--json", "state", "-q", ".state"], opts),
    () => stateWord(restPR(prNumber, opts)),
  )).trim();
  if (!/^(OPEN|CLOSED|MERGED)$/.test(state)) throw new Error(`incomplete answer: no PR state (${state.slice(0, 60) || "empty"})`);
  return state;
}

/** Sanitize a gh error for inclusion in a message: no ANSI, capped length. */
function sanitizeError(e) {
  const raw = e?.stderr?.toString() || e?.message || "";
  // Strip ANSI escape sequences; cap to 500 chars to avoid leaking long auth-bearing output
  return raw.replace(ANSI_PATTERN, "").slice(0, 500).trim();
}

/**
 * Poll the PR state up to `attempts` times with exponential backoff + jitter
 * (1s, 3s typical) to ride out transient network errors and GitHub eventual
 * consistency. Returns `{ state, lastError }` — `state` is the last state that
 * could be read (null when every read threw).
 */
function pollPRState(prNumber, opts, { attempts = 3, sleep = sleepSync } = {}) {
  let state = null;
  let lastError = null;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      state = readPRState(prNumber, opts);
      if (state === "MERGED") break;
    } catch (e) {
      lastError = sanitizeError(e);
    }
    if (attempt < attempts) {
      const baseMs = 1000 * Math.pow(3, attempt - 1);
      sleep(Math.round(baseMs * (0.9 + Math.random() * 0.2)));
    }
  }
  return { state, lastError };
}

/**
 * Read the fields the land-a-bot-PR gate needs (#955).
 * @returns {{ author: string, isDraft: boolean, mergeable: string, statusCheckRollup: object[], headRefName: string, headSha: string|null, baseRefName: string, state: string }}
 */
export function readPRForLand(prNumber, opts) {
  if (restMode()) {
    const pr = restPR(prNumber, opts);
    const rollup = restChecks(prNumber, opts).map((c) => ({ name: c.name, status: c.bucket === "pending" ? "IN_PROGRESS" : "COMPLETED", conclusion: { pass: "SUCCESS", skipping: "SKIPPED", fail: "FAILURE", cancel: "CANCELLED" }[c.bucket] }));
    return {
      author: pr?.user?.login || "",
      isDraft: !!pr?.draft,
      mergeable: mergeableWord(pr?.mergeable),
      statusCheckRollup: rollup,
      headRefName: pr?.head?.ref || "",
      headSha: pr?.head?.sha || null,
      baseRefName: pr?.base?.ref || "main",
      state: stateWord(pr),
      mergeSha: pr?.merged_at ? pr.merge_commit_sha || null : null,
    };
  }
  const raw = gh(["pr", "view", String(prNumber), "--json", "author,isDraft,mergeable,statusCheckRollup,headRefName,headRefOid,baseRefName,state,mergeCommit"], opts);
  const j = JSON.parse(raw);
  return {
    author: j.author?.login || "",
    isDraft: !!j.isDraft,
    mergeable: j.mergeable || "UNKNOWN",
    statusCheckRollup: Array.isArray(j.statusCheckRollup) ? j.statusCheckRollup : [],
    headRefName: j.headRefName || "",
    headSha: j.headRefOid || null,
    baseRefName: j.baseRefName || "main",
    state: j.state || "",
    mergeSha: j.mergeCommit?.oid || null,
  };
}

const BOT_AUTHORS = new Set(["app/dependabot", "dependabot[bot]", "dependabot"]);
const GREEN_CONCLUSIONS = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);

/**
 * Pure gate: may this PR be landed through ship_run `landPr`? Only an open,
 * non-draft, mergeable Dependabot PR whose every check is green. One that is
 * merged already (a call that lost GitHub's answer) only needs the rest done.
 * @returns {{ ok: true, alreadyMerged?: true } | { ok: false, reason: string }}
 */
export function landEligibility(pr) {
  if (!BOT_AUTHORS.has(String(pr.author || "").toLowerCase())) return { ok: false, reason: `author "${pr.author}" is not Dependabot` };
  if (pr.state === "MERGED") return { ok: true, alreadyMerged: true };
  if (pr.state && pr.state !== "OPEN") return { ok: false, reason: `PR is ${pr.state}, not OPEN` };
  if (pr.isDraft) return { ok: false, reason: "PR is a draft" };
  if (pr.mergeable !== "MERGEABLE") return { ok: false, reason: `PR is not mergeable (${pr.mergeable})` };
  const checks = pr.statusCheckRollup || [];
  if (!checks.length) return { ok: false, reason: "PR reports no checks" };
  const bad = checks.filter((c) => {
    if (c.__typename === "StatusContext" || (c.state !== undefined && c.conclusion === undefined)) return c.state !== "SUCCESS";
    return c.status !== "COMPLETED" || !GREEN_CONCLUSIONS.has(c.conclusion);
  });
  if (bad.length) return { ok: false, reason: `checks not green: ${bad.map((c) => c.name || c.context || "?").join(", ")}` };
  return { ok: true };
}

/**
 * Merge a PR by number, delete remote branch.
 *
 * Contract (#398): the merge is the ONE irreversible step of a ship, so this
 * function separates "did the merge land" from "could every follow-up read
 * succeed". It THROWS only while the merge is provably not done — the merge
 * command failed AND the PR is not in MERGED state, or the PR is verifiably in
 * a non-MERGED state afterwards. Once the merge has landed (merge command
 * exited 0, or the state reads MERGED), every later hiccup — an unreadable
 * state, a slow `git fetch`, a `rev-parse` timeout — is REPORTED on the return
 * value instead of thrown, so the caller can never mistake a merged PR for a
 * failed ship and never skips the ring tag because a read was slow.
 *
 * @param {number} prNumber
 * @param {string} base - Base branch name (e.g. "main", "develop")
 * @param {object} [opts]
 * @param {object} [flags]
 * @param {boolean} [flags.skipDeleteBranch=false] - Skip --delete-branch (e.g. in worktrees where local branch switch fails)
 * @param {"squash"|"merge"|"rebase"} [flags.strategy="squash"] - Merge strategy. Use "merge" for overlapping files to preserve ancestry.
 * @param {(ms:number)=>void} [flags.sleep] - Injectable backoff sleep (tests).
 * @returns {{ sha: string|null, verified: boolean, warning?: string }}
 *   `sha` — short sha of origin/<base> after the merge, or null when the
 *   post-merge fetch/rev-parse failed (the merge still landed);
 *   `verified` — whether `gh pr view` confirmed state MERGED;
 *   `warning` — human-readable reason for a null sha / unverified state.
 */
/** GitHub's refusal of a rebase merge — the branch carries a merge commit (e.g. origin/<base> merged in during the ship). */
const REBASE_REFUSED_RE = /can'?t be rebased/i;
/** GitHub's refusal of a merge commit — the repository allows only squash / rebase merges. */
const MERGE_COMMIT_REFUSED_RE = /merge commits are not allowed/i;

export function mergePR(prNumber, base = "main", opts, flags = {}) {
  // A merge GitHub refuses has provably NOT landed (mergePR only throws while
  // the PR is not merged), so a retry with another strategy is safe and lands
  // the same tree. A refused rebase retries as a merge commit — the per-issue
  // commits stay reachable in the base's history (#1155: git-sync and the base
  // sync put a merge commit on every batch branch, so the rebase never held) —
  // and only a repo without merge commits falls back to squash. The caller
  // reports the change (`strategyFallback`).
  if (flags.strategy === "rebase") {
    try {
      return mergePRWith(prNumber, base, opts, flags);
    } catch (e) {
      if (!REBASE_REFUSED_RE.test(String(e && e.message))) throw e;
      try {
        const landed = mergePRWith(prNumber, base, opts, { ...flags, strategy: "merge" });
        return { ...landed, strategyFallback: { from: "rebase", to: "merge", reason: "branch can't be rebased (it carries a merge commit)" } };
      } catch (e2) {
        if (!MERGE_COMMIT_REFUSED_RE.test(String(e2 && e2.message))) throw e2;
        const landed = mergePRWith(prNumber, base, opts, { ...flags, strategy: "squash" });
        return { ...landed, strategyFallback: { from: "rebase", to: "squash", reason: "branch can't be rebased and the repository allows no merge commits" } };
      }
    }
  }
  return mergePRWith(prNumber, base, opts, flags);
}

function mergePRWith(prNumber, base, opts, flags) {
  const strategy = flags.strategy || "squash";
  const sleep = typeof flags.sleep === "function" ? flags.sleep : sleepSync;
  const args = ["pr", "merge", String(prNumber), `--${strategy}`, "--admin"];
  // `--admin` skips GitHub's own up-to-date rule: pin the head that was tested here.
  if (flags.headSha) args.push("--match-head-commit", flags.headSha);
  // A rebase merge writes no commit of its own that could carry a text.
  const text = strategy === "rebase" ? null : flags.text;
  if (text) args.push("--subject", text.subject, "--body", text.body);
  // gh deletes whatever the branch holds by then. With the merged head known it is deleted below, pinned to it.
  const pinnedDelete = !flags.skipDeleteBranch && !!flags.headBranch && !!flags.headSha;
  if (!flags.skipDeleteBranch && !pinnedDelete) args.push("--delete-branch");

  let mergeCmdError = null;
  let restMerged = false;
  const callMerge = () => { try {
    mergeCmdError = null;
    viaGh(() => gh(args, opts), () => {
      // REST merge (#1202): PUT …/merge, then the branch delete gh's --delete-branch did.
      const r = ghApi("PUT", `repos/{owner}/{repo}/pulls/${prNumber}/merge`, { merge_method: strategy, ...(flags.headSha ? { sha: flags.headSha } : {}), ...(text ? { commit_title: text.subject, commit_message: text.body } : {}) }, opts);
      if (r && r.merged === false) throw new Error(r.message || "merge refused");
      restMerged = true;
    });
  } catch (e) {
    // A client-side timeout can fire AFTER GitHub performed the merge. Do not
    // conclude "not merged" from the throw alone — the state poll below decides.
    mergeCmdError = sanitizeError(e) || "gh pr merge failed";
  } };

  callMerge();
  let { state, lastError } = pollPRState(prNumber, opts, { sleep });
  if (mergeCmdError !== null && state === "OPEN" && isTransientProbeError(mergeCmdError)) {
    // One 5xx or timeout after a whole build and CI wait is no reason to end the ship. The merge has
    // not landed, and a merge that is still on its way makes this call a refusal the poll sorts out.
    callMerge();
    ({ state, lastError } = pollPRState(prNumber, opts, { sleep }));
  }
  const warnings = [];
  if (mergeCmdError !== null && state === "MERGED" && flags.headSha) {
    // Our call failed and the PR is merged: a timeout of ours, or a person who merged it by hand,
    // maybe before the last commits of this ship were pushed. GitHub keeps the head it merged.
    let mergedHead = null;
    try {
      mergedHead = viaGh(
        () => gh(["pr", "view", String(prNumber), "--json", "headRefOid", "-q", ".headRefOid"], opts),
        () => restPR(prNumber, opts)?.head?.sha,
      ) || null;
    } catch { /* unknown: said below */ }
    if (mergedHead && mergedHead !== flags.headSha) {
      const err = new Error(`PR #${prNumber} was merged by somebody else at ${mergedHead.slice(0, 8)}, without the later commits of this ship (${flags.headSha.slice(0, 8)}). ` +
        `Those are not in ${base}: merge origin/${base} into the branch and ship again; it gets a new PR.`);
      err.code = "merged-elsewhere";
      throw err;
    }
    if (!mergedHead) warnings.push(`could not check which commit of PR #${prNumber} was merged — compare origin/${base} with ${flags.headSha.slice(0, 8)}`);
  }
  if ((restMerged || pinnedDelete) && state === "MERGED" && !flags.skipDeleteBranch && flags.headBranch) {
    const del = deleteRemoteBranch(flags.headBranch, { ...opts, ...(flags.headSha && { expectSha: flags.headSha }) });
    if (del.ok) dropTracking(flags.headBranch, opts);
    else warnings.push(`merged, but the head branch was not deleted (${del.error})`);
  }

  if (state !== "MERGED") {
    if (mergeCmdError !== null) {
      // Merge command failed and the PR is not (readably) merged → not merged.
      const detail = lastError ? ` (last state error: ${lastError})` : state ? ` (state: "${state}")` : "";
      const err = new Error(`PR #${prNumber} merge failed: ${mergeCmdError}${detail}` +
        (state === null ? `. GitHub does not say whether the merge landed all the same. Ship again with the same params: a merge that landed is recognized and finished, never repeated.` : "") +
        (state === "CLOSED" ? `. Somebody closed the PR: ask before you ship again, that opens a new one.` : ""));
      if (state === null) err.code = "merge-unconfirmed";
      if (state === "CLOSED") err.code = "pr-closed";
      throw err;
    }
    if (state !== null) {
      // The command exited 0 but the PR verifiably is NOT merged (e.g. CLOSED).
      const detail = lastError ? ` (last error: ${lastError})` : "";
      throw new Error(`PR #${prNumber} merge verification failed after 3 attempts — state is "${state}", expected "MERGED"${detail}`);
    }
    // Command exited 0, every state read threw → GitHub accepted the merge; we
    // just could not confirm it. Report, do not throw — throwing here is exactly
    // the merged-but-reads-as-failed case of #398.
    warnings.push(`merge command succeeded but PR state could not be verified after 3 attempts${lastError ? ` (last error: ${lastError})` : ""}`);
  }
  const verified = state === "MERGED";
  if (verified && mergeCmdError !== null) {
    warnings.push(`gh pr merge reported an error (${mergeCmdError}) but the PR is in MERGED state — merge landed`);
  }

  // Fetch updated base branch and read the merge commit. Both are reads after
  // the irreversible step: a failure here is reported, never thrown.
  const cwd = opts?.cwd || process.cwd();
  let sha = null;
  let readError = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      execFileSync("git", ["fetch", "origin", base], { windowsHide: true, cwd, encoding: "utf8", timeout: DEFAULT_TIMEOUT, stdio: ["pipe", "pipe", "pipe"] });
      sha = execFileSync("git", ["rev-parse", "--short", `origin/${base}`], { windowsHide: true, cwd, encoding: "utf8", timeout: DEFAULT_TIMEOUT, stdio: ["pipe", "pipe", "pipe"] }).trim();
      break;
    } catch (e) {
      readError = sanitizeError(e) || e?.message || "unknown error";
      if (attempt < 3) sleep(1000 * attempt);
    }
  }
  if (sha === null) {
    warnings.push(`merged, but origin/${base} could not be fetched/resolved after 3 attempts (${readError}) — mergeSha unknown`);
  }

  // The exact commit GitHub created for THIS merge. `origin/<base>` is only
  // "the tip right after the merge" — a parallel ship landing in the seconds
  // before the tag step moves it. Callers that tag must tag this SHA.
  let fullSha = null;
  for (let attempt = 1; verified && !fullSha && attempt <= 3; attempt++) {
    try {
      const oid = viaGh(
        () => gh(["pr", "view", String(prNumber), "--json", "mergeCommit", "-q", ".mergeCommit.oid"], opts),
        () => String(restPR(prNumber, opts)?.merge_commit_sha || ""),
      );
      if (/^[0-9a-f]{40}$/.test(oid)) fullSha = oid;
    } catch { /* asked again; callers find the commit by its tree */ }
    if (!fullSha && attempt < 3) sleep(500 * attempt);
  }

  const result = { sha, verified };
  if (fullSha) result.fullSha = fullSha;
  if (warnings.length > 0) result.warning = warnings.join("; ");
  return result;
}

/**
 * Check if an open PR already exists for head → base.
 * Returns { number, url, mergeable } if found, null otherwise.
 * Includes mergeability state to detect stale PRs that need updating.
 */
export function findExistingPR({ base, head }, opts) {
  try {
    if (restMode()) return findExistingPRRest({ base, head }, opts);
    const raw = gh(
      ["pr", "list", "--head", head, "--base", base, "--state", "open", "--json", "number,url,mergeable,isDraft", "--limit", "1"],
      opts,
    );
    const list = JSON.parse(raw);
    if (list.length === 0) return null;
    const pr = list[0];
    // mergeable: "MERGEABLE", "CONFLICTING", "UNKNOWN"
    return { number: pr.number, url: pr.url, mergeable: pr.mergeable || "UNKNOWN", isDraft: pr.isDraft === true };
  } catch (e) {
    if (noteGraphqlBlocked(e)) {
      try { return findExistingPRRest({ base, head }, opts); } catch { return null; }
    }
    return null; // Network error or no PR — safe to proceed
  }
}

/**
 * The merged PR head → base whose head was exactly `headSha`, or null. Throws when GitHub does not answer:
 * "unknown" must not read as "not merged".
 * @returns {{ number: number, url: string, mergeSha: string|null }|null}
 */
export function findMergedPR({ base, head, headSha }, opts) {
  const list = viaGh(
    () => JSON.parse(gh(["pr", "list", "--head", head, "--base", base, "--state", "merged", "--json", "number,url,headRefOid,mergeCommit", "--limit", "20"], opts))
      .map((p) => ({ number: p.number, url: p.url, head: p.headRefOid, mergeSha: p.mergeCommit?.oid || null })),
    () => ghApi("GET", `repos/{owner}/{repo}/pulls?state=closed&head={owner}:${encodeURIComponent(head)}&base=${encodeURIComponent(base)}&sort=updated&direction=desc&per_page=20`, undefined, opts)
      .filter((p) => p.merged_at).map((p) => ({ number: p.number, url: p.html_url, head: p.head?.sha, mergeSha: p.merge_commit_sha || null })),
  );
  const hit = list.find((p) => p.head === headSha);
  return hit ? { number: hit.number, url: hit.url, mergeSha: hit.mergeSha } : null;
}

/** REST variant (#1202): list by `head=<owner>:<branch>`, then read mergeable from the PR itself. */
function findExistingPRRest({ base, head }, opts) {
  const list = ghApi("GET", `repos/{owner}/{repo}/pulls?state=open&head={owner}:${encodeURIComponent(head)}&base=${encodeURIComponent(base)}&per_page=1`, undefined, opts) || [];
  if (!Array.isArray(list) || list.length === 0) return null;
  const pr = list[0];
  let mergeable = "UNKNOWN";
  try { mergeable = mergeableWord(restPR(pr.number, opts)?.mergeable); } catch { /* UNKNOWN */ }
  return { number: pr.number, url: pr.html_url, mergeable, isDraft: pr.draft === true };
}

/**
 * Best-effort signal: did this PR carry CI checks/statuses on an earlier
 * commit? Used to decide whether an immediate "no checks" on a freshly
 * pushed head deserves the full checks timeout as its wait budget, instead
 * of just the short grace window (#508: a PR/repo that HAS reported checks
 * before is not "no CI configured" — the new head just hasn't been picked
 * up by the status provider yet). Never throws and never blocks a ship on
 * its own failure — an unreadable history just means "assume no signal",
 * which only shortens the wait.
 */
function hadRecentChecks(prNumber, opts) {
  try {
    const commits = restMode()
      ? (ghApi("GET", `repos/{owner}/{repo}/pulls/${prNumber}/commits?per_page=100`, undefined, opts) || []).map((c) => ({ oid: c.sha }))
      : JSON.parse(gh(["pr", "view", String(prNumber), "--json", "commits"], opts))?.commits || [];
    // Exclude the current head (last entry); look at up to 5 earlier commits,
    // most recent first.
    const earlier = commits.slice(0, -1).slice(-5).reverse();
    for (const c of earlier) {
      if (!c?.oid) continue;
      try {
        const runs = gh(["api", `repos/{owner}/{repo}/commits/${c.oid}/check-runs`, "-q", ".total_count"], opts);
        if (parseInt(runs, 10) > 0) return true;
      } catch { /* fall through to combined status */ }
      try {
        const statuses = gh(["api", `repos/{owner}/{repo}/commits/${c.oid}/status`, "-q", ".total_count"], opts);
        if (parseInt(statuses, 10) > 0) return true;
      } catch { /* keep looking at the next commit */ }
    }
  } catch { /* no readable commit history — assume no signal */ }
  return false;
}

/** Default budget of the whole CI wait: 30 min. The wait ends early as soon as a check is red. */
export const DEFAULT_CHECKS_TIMEOUT_SEC = 1800;
/** Probe errors in a row that end the wait when they are NOT transient (auth lost, PR gone). */
const MAX_HARD_PROBE_ERRORS = 3;
/** Tries of the very first probe when it fails with a transient error. */
const FIRST_PROBE_TRIES = 4;

/**
 * A probe error that says nothing about the checks: GitHub answered 5xx, the request timed
 * out or the connection dropped. One `HTTP 504: 504 Gateway Timeout` used to end the CI wait
 * with checks still pending (5 ship calls in two weeks); the wait now rides these out.
 */
export function isTransientProbeError(message) {
  return /\b(50[0234])\b|bad gateway|gateway time-?out|service unavailable|timed? ?out|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|socket hang up|connection (reset|closed|refused)|TLS handshake|unexpected EOF|rate limit|incomplete answer/i
    .test(String(message || ""));
}

/**
 * Is a run of workflow `file` for commit `sha` still waiting or running? GitHub registers no check for a run
 * that waits (its concurrency group is taken, no runner is free), so the check list cannot tell it from a
 * workflow that never started. false also when GitHub does not answer: the caller goes on as without a run.
 */
export function workflowRunActive(file, sha, opts) {
  if (!sha) return false;
  try {
    const raw = gh(["api", `repos/{owner}/{repo}/actions/workflows/${file}/runs?head_sha=${sha}&per_page=20`], opts);
    return (JSON.parse(raw).workflow_runs || []).some((r) => r && r.status !== "completed");
  } catch { return false; }
}

/**
 * Watch a PR's CI checks until they complete, fail, or timeout.
 *
 * One polling loop for both transports. It keeps waiting while checks are pending and none
 * is red, ends at once on a red check (fail-fast) and at `timeoutSec` at the latest. The
 * former `gh pr checks --watch` blocked this process for the whole wait: no timer could fire
 * (the landing-lock heartbeat starved and a waiting ship took the lock over), and a single
 * 5xx from GitHub ended the watch with checks still pending.
 *
 * `onTick` is called on every round, also while no check has registered yet: the caller
 * refreshes its lock and queue heartbeat there. Its errors are swallowed.
 *
 * Returns:
 *   { status: "passed",      checks: [...], watchWarning? }        — all green
 *   { status: "no-checks",   checks: [], noChecksReason? }          — no CI configured on this PR; `noChecksReason` is
 *                                                                    set when we actually waited (grace window elapsed)
 *                                                                    before concluding it — never a silent verdict on a
 *                                                                    head that simply hasn't reported yet (#508)
 *   { status: "failed",      checks, failed, pending, error }      — at least one check failed
 *   { status: "timeout",     checks, failed, pending, error }      — did not complete within timeoutSec
 *   { status: "probe-error", error }                                — the state could not be determined: the first
 *                                                                    probe failed for a non-transient reason (auth,
 *                                                                    PR not found) or kept failing; block-worthy for
 *                                                                    the caller so the gate is fail-closed.
 *
 * Never throws — callers branch on `status`.
 */
export function watchPRChecks(prNumber, opts, {
  timeoutSec = DEFAULT_CHECKS_TIMEOUT_SEC,
  intervalSec = 10,
  // #508: an immediate "no checks" right after a push is ambiguous — ride it
  // out for a grace window before concluding there is no CI. `0` (tests) skips
  // the wait entirely and preserves the old immediate verdict.
  noChecksGraceMs = envInt("DEVOPS_SHIP_NO_CHECKS_GRACE_MS", DEFAULT_NO_CHECKS_GRACE_MS),
  noChecksGraceIntervalMs = envInt("DEVOPS_SHIP_NO_CHECKS_GRACE_INTERVAL_MS", DEFAULT_NO_CHECKS_GRACE_INTERVAL_MS),
  sleep = sleepSync,
  now = Date.now,
  onTick = null,
} = {}) {
  const tick = () => { if (onTick) { try { onTick(); } catch { /* a heartbeat never fails the wait */ } } };
  // One probe — distinguishes "no checks at all" from "checks present" (incl.
  // pending). gh exits non-zero with "no checks reported" when nothing is
  // wired up, and exit 8 when checks are pending.
  function probeOnce() {
    if (restMode()) {
      try {
        const checks = restChecks(prNumber, opts);
        return checks.length ? { kind: "checks", checks } : { kind: "no-checks", checks: [] };
      } catch (e) {
        return { kind: "probe-error", error: `PR checks probe failed (REST): ${sanitizeError(e).slice(0, 300)}` };
      }
    }
    let raw;
    try {
      raw = gh(["pr", "checks", String(prNumber), "--json", "bucket,state,name,workflow,link"], opts);
    } catch (e) {
      if (noteGraphqlBlocked(e)) return probeOnce();
      const stderr = (e.stderr?.toString() || e.message || "").replace(ANSI_PATTERN, "");
      if (/no checks/i.test(stderr) || /no required checks/i.test(stderr)) {
        return { kind: "no-checks", checks: [] };
      }
      if (e.status !== 8) {
        // Real failure (auth, network, PR not found) — fail-closed: do NOT
        // silently treat as "no checks", or the gate becomes a no-op when
        // auth breaks.
        return { kind: "probe-error", error: `gh pr checks probe failed: ${stderr.slice(0, 300)}` };
      }
      raw = e.stdout?.toString() || "[]";
    }
    let checks;
    try {
      checks = JSON.parse(raw);
    } catch {
      return { kind: "probe-error", error: "gh pr checks probe failed: incomplete answer (no JSON)" };
    }
    if (!checks || checks.length === 0) return { kind: "no-checks", checks: [] };
    return { kind: "checks", checks };
  }

  // timeoutSec bounds the WHOLE call: the no-checks grace wait below runs
  // against the same deadline, or a ship could wait ~2x (AUD-C045).
  const startedAt = now();
  const deadline = startedAt + timeoutSec * 1000;
  let probe = probeOnce();
  // A transient error on the very first probe: try again before giving up.
  for (let tries = 1; probe.kind === "probe-error" && isTransientProbeError(probe.error) && tries < FIRST_PROBE_TRIES && now() < deadline; tries++) {
    tick();
    sleep(Math.min(intervalSec * 1000, Math.max(0, deadline - now())));
    probe = probeOnce();
  }
  if (probe.kind === "probe-error") {
    return { status: "probe-error", error: probe.error };
  }

  if (probe.kind === "no-checks") {
    const graceMs = Math.max(0, noChecksGraceMs);
    // Only bother asking history when we're actually going to wait — a
    // grace-less caller (tests, skipChecks-adjacent flows) gets the old
    // immediate verdict with zero extra gh calls.
    const hasHistory = graceMs > 0 ? hadRecentChecks(prNumber, opts) : false;
    // Plain case: wait out the grace window. Stronger signal (this PR/repo
    // HAS reported checks before): wait up to the full checks timeout for
    // the new head to pick them up, per #508.
    const waitBudgetMs = hasHistory ? Math.max(graceMs, timeoutSec * 1000) : graceMs;
    const graceDeadline = now() + waitBudgetMs;
    let waited = false;
    let hardErrors = 0;
    let lastGraceError = null; // set while the newest probe of the window failed
    while (probe.kind === "no-checks" && now() < graceDeadline) {
      const step = Math.min(noChecksGraceIntervalMs, graceDeadline - now());
      if (step <= 0) break;
      tick();
      sleep(step);
      waited = true;
      const next = probeOnce();
      if (next.kind === "probe-error") {
        // Transient: still "nothing registered yet". Anything else must not repeat.
        if (!isTransientProbeError(next.error) && ++hardErrors >= MAX_HARD_PROBE_ERRORS) return { status: "probe-error", error: next.error };
        lastGraceError = next.error;
        continue;
      }
      hardErrors = 0;
      lastGraceError = null;
      probe = next;
    }
    // The window ended on a failed probe: "no checks" is then the answer from before the
    // outage, not a finding. Fail closed instead of merging as if no CI were configured.
    if (probe.kind === "no-checks" && lastGraceError) {
      return { status: "probe-error", error: `${String(lastGraceError).slice(0, 300)} (the wait for the first check ended without a successful probe)` };
    }
    if (probe.kind === "no-checks") {
      const result = { status: "no-checks", checks: [] };
      if (waited) {
        result.noChecksReason = hasHistory
          ? `PR #${prNumber} had earlier commits with CI checks, but none appeared on this head within ${Math.round(waitBudgetMs / 1000)}s — proceeding as no-checks; verify CI is wired up on this head.`
          : `No CI checks reported within ${Math.round(waitBudgetMs / 1000)}s of the push — proceeding as no-checks.`;
      }
      return result;
    }
    // Checks showed up during the grace window — fall through to the polling
    // loop below exactly as if the very first probe had seen them.
  }

  let checks = probe.checks || [];
  let hardErrors = 0; // non-transient probe errors in a row
  let probeErrors = 0; // all probe errors ridden out
  let lastProbeError = null;
  let stale = false; // the newest probe failed: `checks` is the last good snapshot
  for (;;) {
    const failed = checks.filter((c) => c.bucket === "fail" || c.bucket === "cancel");
    const pending = checks.filter((c) => c.bucket === "pending");
    if (failed.length) return { status: "failed", checks, failed, pending, error: `${failed.length} check(s) failed: ${failed.map((c) => c.name || c.workflow).join(", ")}` };
    if (!pending.length) {
      return { status: "passed", checks, ...(probeErrors ? { watchWarning: `${probeErrors} probe error(s) ridden out during the wait; last: ${String(lastProbeError).slice(0, 200)}` } : {}) };
    }
    if (now() >= deadline) {
      return {
        status: "timeout", checks, failed, pending,
        error: `PR checks did not complete within ${timeoutSec}s (${pending.length} still pending)${stale ? `; last probe error: ${String(lastProbeError).slice(0, 200)}` : ""}`,
      };
    }
    tick();
    sleep(Math.min(intervalSec * 1000, Math.max(0, deadline - now())));
    const next = probeOnce();
    if (next.kind === "probe-error") {
      probeErrors++;
      lastProbeError = next.error;
      stale = true;
      if (!isTransientProbeError(next.error) && ++hardErrors >= MAX_HARD_PROBE_ERRORS) return { status: "probe-error", error: next.error };
      continue; // the last good snapshot still has pending checks: keep waiting
    }
    hardErrors = 0;
    stale = false;
    // An empty answer mid-wait (the head moved, the provider has not re-registered) is not
    // "all green": keep the last snapshot and wait for the checks to come back.
    if (next.kind === "checks") checks = next.checks;
  }
}

/**
 * Whether a tag exists on the remote, read through REST
 * `GET /repos/{o}/{r}/git/ref/tags/<tag>` (a cloud session's git transport may
 * not list tags; REST reads are allowed). 404 is a clean "absent"; any other
 * failure is rethrown so a caller never mistakes an outage for "not there".
 * @returns {{ exists: boolean, sha?: string }}
 */
export function getRemoteTagRest(tag, opts = {}, { commit = false } = {}) {
  const path = tag.split("/").map(encodeURIComponent).join("/");
  try {
    const ref = ghApi("GET", `repos/{owner}/{repo}/git/ref/tags/${path}`, undefined, opts);
    if (!ref || ref.ref !== `refs/tags/${tag}`) return { exists: false };
    const found = { exists: true, sha: ref.object?.sha };
    if (!commit) return found;
    // An annotated tag names its own object; the commit is one step further.
    const target = ref.object?.type === "tag" ? ghApi("GET", `repos/{owner}/{repo}/git/tags/${found.sha}`, undefined, opts)?.object?.sha : found.sha;
    return { ...found, commit: target || null };
  } catch (e) {
    // Only a real 404 ("Not Found (HTTP 404)") means absent; other "not found"
    // texts (an unknown host, a missing binary) are outages and rethrow.
    if (/\bHTTP 404\b|\b404\b/.test(String(e.stderr || e.message || e))) return { exists: false };
    throw e;
  }
}

/**
 * Start a workflow_dispatch workflow. A cloud session may do this although its
 * proxy refuses tag pushes, so CI can write the tag instead (promote-tag.yml).
 * Throws when GitHub refuses (404: the file is not on the default branch).
 */
export function dispatchWorkflow(file, { ref, inputs = {} }, opts) {
  ghApi("POST", `repos/{owner}/{repo}/actions/workflows/${encodeURIComponent(file)}/dispatches`, { ref, inputs }, opts);
}

/**
 * Create a GitHub release for a tag.
 * Notes are passed via stdin to avoid shell escaping issues.
 */
export function createRelease({ tag, title, notes, prerelease = false }, opts) {
  const cwd = opts?.cwd || process.cwd();
  if (restMode()) {
    ghApi("POST", "repos/{owner}/{repo}/releases", { tag_name: tag, name: title, body: notes, prerelease }, opts);
    return;
  }
  const args = ["release", "create", tag, "--title", title, "--notes-file", "-"];
  if (prerelease) args.push("--prerelease");
  execFileSync("gh", args, { windowsHide: true,
    cwd,
    encoding: "utf8",
    input: notes,
    timeout: DEFAULT_TIMEOUT,
    stdio: ["pipe", "pipe", "pipe"],
  });
}

/**
 * Whether a GitHub release exists for a tag. Used by ship_promote to stay
 * idempotent against release.yml (which creates the stable release when the
 * bare tag push triggers it — promote only creates one as a fallback).
 * False only when GitHub says there is none; anything else that fails throws.
 */
export function releaseExists(tag, opts) {
  const cwd = opts?.cwd || process.cwd();
  try {
    if (restMode()) return !!ghApi("GET", `repos/{owner}/{repo}/releases/tags/${encodeURIComponent(tag)}`, undefined, opts);
    execFileSync("gh", ["release", "view", tag], { windowsHide: true,
      cwd,
      encoding: "utf8",
      timeout: DEFAULT_TIMEOUT,
      stdio: ["pipe", "pipe", "pipe"],
    });
    return true;
  } catch (e) {
    if (/\brelease not found\b|\bHTTP 404\b/i.test(String(e.stderr || e.message || e))) return false;
    throw e;
  }
}

/**
 * How `head` relates to `base` on GitHub: "identical" | "ahead" | "behind" | "diverged".
 * Throws when GitHub does not say.
 */
export function compareCommits(base, head, opts) {
  const status = ghApi("GET", `repos/{owner}/{repo}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}?per_page=1`, undefined, opts)?.status;
  if (!["identical", "ahead", "behind", "diverged"].includes(status)) throw new Error("GitHub gave no comparison");
  return status;
}
