# Quality Gates

Run during Step 2 of the ship flow.

## Build

Run the project's build command. Default: `npm run build`.
Project extensions can override with custom commands.

If build fails → Completion Card Variant 4 (Blocked). Do not continue.

## Lint

Run `npm run lint` (or project-specific linter). If available and configured.
Lint failures → fix before proceeding.

## Tests

### Task-specific tests (default)

Run only tests related to the shipped changes:
- Target the specific test file for the changed module
- Example: `npm run test:unit -- --grep "pattern"`

### Full suite (only when needed)

Run the full test suite only if:
- Build-ID changed since last full run (source code changed)
- No prior full run in this session

### Test deduplication

If the full suite already passed on the **same build-ID** earlier in the
session → skip. Log: `Tests skipped — already passed on build <hash>`.

### Full suite: CI check first in a public repo, this machine first in a private one

Hard invariant: **never merge without one full green suite on the exact tree** —
either the CI `suite` check (`.github/workflows/ci-suite.yml`: 8 `suite (shard N/8)`
jobs + the aggregate `suite`) or a local full run recorded for that tree.

- Private repo: the full suite runs where the session runs, see § Private repos below. The rest of this
  list is a public repo, or one whose visibility GitHub did not tell.
- CI suite declared + Actions quota not exhausted: `ship_build` runs lint + only the
  tests beside the diff (its own `<stem>[.<topic>].test` files; `vitest related` when a changed
  source file has none) and returns `testScope: "related"`, `fullSuiteVia: "ci"`;
  the PR's `suite` check is the full-suite gate.
  `ship_release` then waits for the `suite` check, including its registration right after a
  draft goes ready (grace `DEVOPS_SHIP_SUITE_REGISTER_GRACE_MS`, default 600s, on top of
  `checksTimeoutSec`, not taken from it); it never starts a local full run while that check is pending or not yet
  reported. The local fallback applies only if it never appears, is skipped, or quota blocks.
- No CI suite, quota exhausted (GitHub Actions minutes ran out — it happens regularly),
  or the diff touches package.json / lockfiles / vitest config: `ship_build` runs the full
  suite locally (`testScope: "full"`, `fullSuiteVia: "local"`) and records it.
- If the `suite` check never ran or failed because of an account limit, a related-only
  build is not enough: the merge needs `findFullGreen(cwd, { treeHash })` for HEAD's tree
  (lib/test-results.js); without a record, run the full suite locally first.

An explicit `build.testCmd` always runs as given and disables the related-tests scope. Equal to the
auto-detected test script it is the full local suite. Any other command (a few paths, a filter) is
**narrowed** (#1277): `testScope: "related"`, `fullSuiteVia: "ci"`, never recorded or reused as a
green — so `ship_release` waits for the PR's `suite` check, or with no CI suite needs a recorded
green full local suite on HEAD's tree (else `full-suite-required`). Leave `testCmd` unset to take
the auto-detected test script.

Details and result fields: [build-reuse.md](build-reuse.md) § Test scope.

### Private repos: test here, GitHub leaves it out

A private repo pays for every Actions minute, and its CI repeats what the ship just ran. Public repos
(free runners) are untouched. Code: `mcp-server/ship/lib/local-ci.js`.

1. **Here first.** With a CI `suite` job, `ship_build` runs the full suite locally instead of the related
   tests. In a cloud container a red suite is not the last word: the build falls back to the related tests
   and the CI `suite` check decides (a container may lack what the suite needs). On the PC red stays red.
2. **The test jobs of the repo's CI.** For every job that carries the condition below, `ship_build` runs the
   job's remaining commands too (a typecheck, a second package), behind the same load gate as the other
   steps, and records the job for the exact tree, 24 h. Result: `localCi { green[], onGithub[{job, reason}] }`.
   Nothing is installed: when `node_modules` is not what `package-lock.json` names, the job stays on GitHub.
   A red command there is no red ship (`optional: true`): GitHub runs that job as before.
3. **The mark.** When every such job was green on HEAD's tree, `ship_release` writes
   `<!-- Locally-Green=<head sha> -->` into the PR body before the push and `Locally-Green=<tree>` into the
   merge commit. A tree that differs only by the ship's own version number and CHANGELOG counts as the same.
   Any other state has no mark and runs on GitHub.
4. **The condition.** GitHub evaluates the job's `if:` without a runner: no minute is spent, and a skipped job
   reports "Success", also as a required check. `[skip ci]` is no substitute: it leaves a required check
   pending, which blocks the merge, and stops every other workflow.

`ship_run` adds the condition itself (own commit, `localCi { added, jobs }`) to jobs that run on pull
requests and that this machine can stand in for. Left alone: a job with its own `if`, a matrix, services, an
artifact or an action beyond setup; commands other than npm / vitest / tsc / eslint / pytest / cargo / go /
dotnet checks; `pip install` (the installed packages cannot be compared); browser and deploy scripts; self-hosted runners; a job another job `needs`; a workflow another
one waits for (`workflow_run`). Such a repo opens no early draft PR: it would pay for a state nobody tested.

The card line "CI auf GitHub" names the jobs left out, only when GitHub reported them as skipped
(`release.localCi.leftOut`). "CI-Datei ergänzt" names the jobs that got the condition in this ship.

Off: `# local-first: off` in the workflow file, or `DEVOPS_SHIP_LOCAL_FIRST=0` on the machine (the condition may
stay, without a mark every job runs).

### Step time limit

`ship_build` stops each step (build, lint, test) after `stepTimeoutSec`
(default **300 s**, 30–3600; the full local fallback of `ship_run` always gets 3600). A stopped step fails with `failure: "timeout"`
and the result carries `timeoutHit: { step, limitSec, note }` — a harness stop,
not a red test. `ship_run` retries such a step on its own, twice, the limit
doubling each time (300 → 600 → 1200 s, cap 3600; `buildTimeoutRetries` and a
warning name each retry): a loaded machine is waited out, never ended as
`build-red`. Only when the retries also time out does `build-red` carry
`timeoutHit` — then re-run once with `stepTimeoutSec: 3600`, or run the full suite
separately and pass a narrower `testCmd`; name the limit on the card. The limit
clock does not run while the test step waits on the machine-wide suite lock
(extended by the measured wait, max 35 min); `ship_run` reports progress every 30 s.

### Machine load

Before the build, lint and test step, `ship_build` asks the load governor
(`mcp-server/ship/lib/load-gate.js`, the admission a shell command passes in
`pre.governor.gate`). While CPU, disk or RAM is pressed — an app with priority,
the 80 % budget, short RAM — the step waits and asks again every 5 s; the load
is read anew before every step, so a machine that frees up is used at once and
one that fills up is not loaded further. The wait never counts against the step
limit. It is bounded by `loadWaitSec` (default **600 s** for the whole call,
`0` = never wait); after it the step starts anyway and `warnings` names it.
Result: `loadWait: { waitedMs, waits: [{ step, waitedMs, outcome, reason }] }`.

A step that reaches its limit while the machine is pressed is slow, not stuck:
its limit **doubles in place** instead of a stop and a restart from zero
(`limitStretched: [{ step, fromSec, toSec, reason }]`, a progress line names it).
The load is asked again at each new limit; the 25 min ceiling of the call stays.
`ship_run` does not retry a step that was stretched and still timed out — the
same load would only repeat the wait: `build-red` then carries `timeoutHit`
and `partial.machineLoad`. Without a governor on the machine a CPU sample
(≥ 85 % busy) decides.

Every step's process gets `DEVOPS_STEP_TIMEOUT_SEC`: the longest time it may
run, raises under load included. A project with its own build guard should use
it as that guard's ceiling. A guard that ends the build anyway while the machine
is pressed comes back as `timeoutHit: { step: "build", inner: true }`, not as a
plain red build; `ship_run` does not retry it, because a higher step limit does
not move the guard. On a free machine the same message stays a red build.

Ships of other repos are held back only by this — the
turn order and the full-suite lock are per repo.

## Deploy-Parity Build (Step 2.5)

The gates above run in the warm working copy. The deploy host does not: it
clones fresh, installs from the lockfile and runs its own build command with
the npm `pre`/`post` hooks. Step 2.5 repeats exactly that in a temporary clean
worktree (`scripts/deploy-parity.js`) and blocks on `failed`; `inconclusive`
(missing host secrets, missing tool, time budget) and `skipped` only add a card
line. Reference: `{PLUGIN_ROOT}/deep-knowledge/deploy-parity.md`.

## Pre-Merge CI Checks Gate

After the PR is created (or reused) and before the merge, `ship_release`
polls the PR's checks itself (`gh pr checks --json`, or REST) every 10 s. It keeps
waiting while checks are pending and none is red, ends at once on a red check
(fail-fast) and at the upper bound at the latest: **1800s** (30 min), configurable
via `checksTimeoutSec`. A transient GitHub error during the wait (HTTP 5xx, timeout,
dropped connection) is ridden out and reported as `checks.watchWarning`, not as a
verdict. Every round refreshes the landing lock and the ship queue ticket.

Outcomes:
- **all green** → merge proceeds. Result includes `checks: { status: "passed", passed: N }`.
- **no checks configured** → silent skip (e.g. new repos without CI). `checks: { status: "no-checks" }`.
- **at least one failure** → `success: false`, `checksBlocked: true`, `failedChecks: [...]`. PR stays open, branch not deleted. Skill → ship-blocked card.
- **timeout** → `success: false`, `checksBlocked: true`. PR stays open. Skill → ship-blocked card with retry hint.

### Bypass (hot-fix only)

Two ways to skip the gate when CI itself is broken and a hot-fix must land:

1. Pass `skipChecks: true` to `ship_release`.
2. Set `DEVOPS_SHIP_SKIP_CHECKS=1` in the environment.

Either path records `checks: { status: "skipped", reason: "..." }` in the result
so the completion card can flag the bypass.

## Build-ID

After a successful build, generate the build-ID:

```bash
node {PLUGIN_ROOT}/scripts/build-id.js
```

This is a content hash over source files (excludes config, docs, build
artifacts). Same source = same hash. Used for:
- Test deduplication
- Completion card title
- Build log entry

## Early CI-quota probe (before the test scope is chosen)

Exhausted GitHub Actions minutes are detected up front, not after a 10-minute
wait. `mcp-server/ship/lib/ci-quota-probe.js` (`probeCiQuota`) runs as the first stage of
`ship_run` after preflight, before `ship_build` picks its test scope:

- It reads the repo's newest workflow runs (`actions/runs?per_page=5`), their
  jobs and each failed job's annotations, and classifies them with the same
  markers `ship_release` uses after the wait (`ci-account-limits.js`
  `LIMIT_PATTERNS`, kind `actions-minutes`: "job was not started because",
  spending limit, failed account payments, billing lock).
- **exhausted** → `recordBlock` in the shared CI-quota store
  (`~/.claude/devops-ci-quota.json`). `ship_build` then runs the FULL local
  suite (`testScope: "full"`, `fullSuiteVia: "local"`), and `ship_release`
  does not sit in the CI watch (see release-results.md § Account-limited CI).
- **healthy** → a run that started normally. When it is newer than a recorded
  block, the block is cleared: CI comes back on its own (the monthly reset in
  `ci-quota.js` still applies too).
- **unknown** → `gh` missing, offline, no runs, any API error: never a block.
- A public repo pays no Actions minutes: a block recorded for its account by a private
  repo does not apply to it (`quotaKey` answers `owner#repo`), so its CI keeps running
  the full suite.
- The verdict is cached 10 minutes per account (`readProbe` / `writeProbe`).
  `DEVOPS_CI_QUOTA_PROBE=0` switches the probe off.
- **Early-push re-probe.** When the build ran related-only tests
  (`fullSuiteVia: "ci"`) and preflight opened the early draft PR, `ship_run`
  probes again (cache bypassed, that branch's runs only). If the draft PR's
  first runs came back billing-blocked, the block is recorded and the build
  reruns as the full local suite before release.
- The billing endpoint is not used: it needs a user-scoped token and cannot
  see spending limits, so run evidence is the only reliable signal.

## Full-suite invariant at the merge

Never a merge without one green full suite on the exact tree. When
`ship_build` reported `fullSuiteVia: "ci"` (param `fullSuiteVia` of
`ship_release`, else the checkpoint's build step), `ship_release` requires
the PR's aggregator check `suite` to have run and passed. Absent, skipped,
neutral or pending, `skipChecks`, or a quota bypass → only `findFullGreen`
for HEAD's tree lets the merge through; otherwise `reason:
"full-suite-required"`, PR left open. `ship_run` answers that once itself
(one full local build, then release again). A `suite` run that GitHub still
holds in its queue registers no check: `ship_release` asks for the run itself and
waits up to `checksTimeoutSec`; past that it is a check timeout (re-call), not a
reason for a local run.
