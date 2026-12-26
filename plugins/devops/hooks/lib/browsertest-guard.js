/**
 * @module browsertest-guard
 * @version 0.9.0
 * @description Pure decision logic for the Light-verification enforcement gate
 *   (the "V" in the V&V gate). Split out of stop.flow.browsertest.js so the
 *   rules can be unit-tested without mocking stdin or temp files.
 *
 *   The gate forces a Light verification whenever a CODE file changed in a
 *   session but the matching Light check never ran (or ran RED):
 *     - DOM-surface profiles (web-*, electron-ow, …) → a browser tool must run
 *       (Claude-in-Chrome in Edge / Playwright / Preview).
 *     - Runner profiles (cli-node, lib, generic, …) → a test runner must run
 *       AND pass (a red run does NOT satisfy — Kern ②).
 *     - Unknown / unpinned profile → either satisfies.
 *
 *   Per deep-knowledge/test-autonomy.md the Light check is mandatory and
 *   autonomous; Full (computer-use / packaged-app launch) stays opt-in and is
 *   NOT enforced here. Delegating to a subagent does NOT satisfy the gate —
 *   verification must be observable in the main thread (closed loophole).
 *
 *   Hardening (V&V concept):
 *     ② green-not-just-ran — a test run only verifies when it passed; the
 *        outcome is read best-effort from the PostToolUse tool_response. A run
 *        the harness put in the background has no outcome at launch: it
 *        settles from its task-notification (settleBackgroundRuns), and while
 *        it is still running the gate neither blocks nor verifies.
 *     ③ order — a new qualifying edit invalidates a prior verification (the
 *        verified flag is cleared by post.flow.completion on the next edit), so
 *        verification must come AFTER the last code change.
 *     Escalation — the gate blocks up to CAP times instead of once. An early
 *        skip is the completion card's `verification: { skipped, reason }`
 *        (recorded in light-skipped, #612) or, without a card, an explicit
 *        `SKIP-VERIFICATION: <reason>` token in the response; otherwise the
 *        gate keeps blocking until the cap, then yields (never wedges) and
 *        records a visible skip.
 *
 *   Inputs: flag state (light-pending / light-verified / red / kind) +
 *           stop_hook_active + silent + blockCount + skipJustified + inFlight.
 *   Output: { action, reason?, resetFlags, incrementBlock?, markSkipped? }.
 */

// ---------------------------------------------------------------------------
// Change detection
// ---------------------------------------------------------------------------

const os = require('os');
const fs = require('fs');
const path = require('path');
const { responseTaskId } = require('./pending-tasks');

// Markup / style / framework-component files are ALWAYS browser-renderable.
const ALWAYS_WEB_RE = /\.(html?|css|scss|sass|less|vue|svelte|astro|tsx|jsx)$/i;
// Bare scripts count as renderable only when they live under a UI source dir.
const SCRIPT_RE = /\.(ts|js|mjs|cjs)$/i;
const UI_DIR_RE = /(^|\/)(src|app|components|pages|views|renderer)\//i;
// Any source-code file (broader than web) — what a runner profile must verify.
const CODE_EXT_RE =
  /\.(tsx?|jsx?|mjs|cjs|vue|svelte|astro|html?|css|scss|sass|less|py|go|rs|java|rb|php|cs|cpp|cc|c|h|hpp|swift|kt|kts|dart|ex|exs|scala|clj|lua|sh)$/i;
// Unit/spec files are logic, not a rendered view — and they ARE the test.
const TEST_FILE_RE = /\.(test|spec)\.[a-z]+$/i;
// concept artifacts — generated analysis pages, NOT product UI.
const CONCEPT_RE = /(^|\/)docs\/concepts\//i;
// Harness scratchpad — the sanctioned, project-isolated temp dir for throwaway
// probe scripts (`<tmpdir>/claude/<project>/<session>/scratchpad/`). Writing one
// is not a project change and must never arm a project verification gate.
// Matched by shape so a path from a differently-rooted tmpdir still qualifies.
const SCRATCHPAD_RE = /(^|\/)claude\/[^/]+\/[^/]+\/scratchpad\//i;

/**
 * Is this path outside the project entirely — i.e. under the OS temp dir?
 * Nothing there is project source, whatever its extension. Checked before any
 * extension test so a `.js` probe script in the scratchpad cannot arm the gate.
 * @param {string} normalizedPath — forward-slash path
 * @returns {boolean}
 */
function isTempPath(normalizedPath) {
  if (SCRATCHPAD_RE.test(normalizedPath)) return true;
  let tmp;
  try { tmp = String(os.tmpdir() || '').replace(/\\/g, '/').replace(/\/+$/, ''); }
  catch { return false; }
  if (!tmp) return false;
  // Windows paths are case-insensitive; comparing lowercased is safe on POSIX
  // too, where a genuine project path under /tmp is not something we track.
  const p = normalizedPath.toLowerCase();
  const t = tmp.toLowerCase();
  return p === t || p.startsWith(t + '/');
}

/**
 * Compile project-configured carve-out patterns (no-runtime static paths that
 * must never trip the V&V gate — same effect as the built-in docs/concepts/
 * carve-out) into regexes. Supported pattern forms, matched at any path-segment
 * boundary of the (slash-normalized) file path:
 *   "ideas"        → the directory and everything below it
 *   "ideas/"       → same
 *   "ideas/**"     → same (explicit glob)
 *   "drafts/*.html"→ direct children of drafts/ with .html extension
 * `*` stays within one segment, `**` crosses segments. Anything that is not a
 * non-empty string is skipped; a non-array input yields no carve-outs.
 *
 * @param {string[]} patterns
 * @returns {RegExp[]}
 */
function compileCarveOuts(patterns) {
  if (!Array.isArray(patterns)) return [];
  const out = [];
  for (const raw of patterns) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    let p = raw.trim().replace(/\\/g, '/').replace(/^\/+/, '');
    // Bare dir / trailing slash → whole subtree.
    if (p.endsWith('/')) p += '**';
    else if (!/[*.]/.test(p.split('/').pop())) p += '/**';
    // Split on '**' first so single-star handling cannot touch it: each
    // segment gets regex-escaped and '*' becomes one-path-segment, then the
    // segments are joined with the cross-segment '.*'.
    const rx = p
      .split('**')
      .map(seg => seg.replace(/[.+^${}()|[\]]/g, '\\$&').replace(/\*/g, '[^/]*'))
      .join('.*');
    try {
      out.push(new RegExp('(^|/)' + rx + '$', 'i'));
    } catch { /* skip unparsable pattern */ }
  }
  return out;
}

/**
 * Extract + compile carve-outs from a parsed test-plan profile object
 * (field `no_runtime_static_paths`). Malformed input → [].
 * @param {*} profileJson
 * @returns {RegExp[]}
 */
function carveOutsFromProfile(profileJson) {
  if (!profileJson || typeof profileJson !== 'object') return [];
  return compileCarveOuts(profileJson.no_runtime_static_paths);
}

/**
 * Is the path inside any configured carve-out?
 * @param {string} normalizedPath — forward-slash path
 * @param {RegExp[]} [carveOuts]
 * @returns {boolean}
 */
function isCarvedOut(normalizedPath, carveOuts) {
  if (!Array.isArray(carveOuts) || carveOuts.length === 0) return false;
  return carveOuts.some(re => re.test(normalizedPath));
}

/** Max times the gate blocks for the same owed verification before yielding. */
const BLOCK_CAP = 2;

/**
 * Does a changed file require BROWSER verification (DOM surface)?
 * @param {string} filePath
 * @param {RegExp[]} [carveOuts] — compiled project carve-outs (compileCarveOuts)
 * @returns {boolean}
 */
function isWebRenderableChange(filePath, carveOuts) {
  if (!filePath) return false;
  const p = String(filePath).replace(/\\/g, '/');
  if (isTempPath(p)) return false;          // scratchpad / temp — not the project
  if (CONCEPT_RE.test(p)) return false;     // concept carve-out
  if (isCarvedOut(p, carveOuts)) return false; // project no-runtime carve-out
  if (TEST_FILE_RE.test(p)) return false;   // *.test / *.spec — not a view
  if (ALWAYS_WEB_RE.test(p)) return true;   // html/css/vue/svelte/astro/tsx/jsx
  if (SCRIPT_RE.test(p) && UI_DIR_RE.test(p)) return true; // src/-scoped ts/js
  return false;
}

/**
 * Is the change a source-code file that warrants Light verification at all?
 * Excludes docs, config, lockfiles, images (not in CODE_EXT), plus the concept
 * carve-out and *.test/*.spec files. This is the Option-A scope: pure
 * doc/markdown/config edits never trigger the gate.
 *
 * @param {string} filePath
 * @param {RegExp[]} [carveOuts] — compiled project carve-outs (compileCarveOuts)
 * @returns {boolean}
 */
function isCodeChange(filePath, carveOuts) {
  if (!filePath) return false;
  const p = String(filePath).replace(/\\/g, '/');
  if (isTempPath(p)) return false;
  if (CONCEPT_RE.test(p)) return false;
  if (isCarvedOut(p, carveOuts)) return false;
  if (TEST_FILE_RE.test(p)) return false;
  return CODE_EXT_RE.test(p);
}

// ---------------------------------------------------------------------------
// Profile classification — which Light check does this profile require?
// ---------------------------------------------------------------------------

const VALID_CLASSES = new Set(['dom', 'runner', 'any']);

/**
 * Map a $TEST_PROFILE to the kind of Light verification it needs.
 *   'dom'    → browser snapshot (web / electron renderer / tauri / pwa)
 *   'runner' → test suite (cli, lib, generic, backend, language runtimes)
 *   'any'    → unknown / unpinned → either satisfies
 *
 * Accepts either the profile NAME or the parsed profile OBJECT. An explicit
 * `class` field on the object always wins over the name heuristic: the regex
 * below matches on substrings, so a hybrid project whose profile merely
 * CONTAINS "electron" (e.g. `electron-ow`, an Electron shell with a large Node
 * backend) would otherwise be locked into browser-only verification.
 *
 * @param {string|{profile?:string, class?:string}} nameOrProfile
 * @returns {'dom'|'runner'|'any'}
 */
function classifyProfile(nameOrProfile) {
  let name = nameOrProfile;
  if (nameOrProfile && typeof nameOrProfile === 'object') {
    const declared = String(nameOrProfile.class || '').toLowerCase();
    if (VALID_CLASSES.has(declared)) return declared;
    name = nameOrProfile.profile;
  }
  const p = String(name || '').toLowerCase();
  if (!p) return 'any';
  if (/(^|[-_])?(web|angular|vite|electron|tauri|renderer|pwa|svelte|nuxt|next|capacitor|cordova|ionic)/.test(p)) {
    return 'dom';
  }
  if (/(^|[-_])?(cli|lib|node|generic|api|backend|service|worker|python|go|rust|java)/.test(p)) {
    return 'runner';
  }
  return 'any';
}

/**
 * Extract + compile a profile's explicit DOM-surface paths (field `dom_paths`),
 * using the same pattern syntax as `no_runtime_static_paths`. When present they
 * REPLACE the built-in web-renderable heuristic for deciding which files under a
 * DOM profile actually need a browser check — necessary for monorepos where the
 * heuristic's generic `src/` signal also matches backend modules
 * (e.g. `modules/core/src/…` is not a renderer surface).
 * @param {*} profileJson
 * @returns {RegExp[]}
 */
function domPathsFromProfile(profileJson) {
  if (!profileJson || typeof profileJson !== 'object') return [];
  return compileCarveOuts(profileJson.dom_paths);
}

/**
 * Which Light check does THIS file change owe, given the active profile?
 * Returns null when the change owes nothing at all (docs/config/tests/carve-outs).
 *
 * A DOM profile only demands a browser check for files that are genuinely a
 * rendered surface; every other source file under it still owes verification,
 * but a test run satisfies it. Without this split a backend-only change in an
 * Electron/hybrid project could never satisfy the gate, since no browser view
 * exists that would demonstrate the change.
 *
 * @param {'dom'|'runner'|'any'} profileClass
 * @param {string} filePath
 * @param {{carveOuts?: RegExp[], domPaths?: RegExp[]}} [opts]
 * @returns {'dom'|'runner'|'any'|null}
 */
function resolveVerificationKind(profileClass, filePath, opts = {}) {
  const { carveOuts, domPaths } = opts;
  if (!isCodeChange(filePath, carveOuts)) return null;
  if (profileClass !== 'dom') return profileClass === 'runner' ? 'runner' : 'any';
  const p = String(filePath).replace(/\\/g, '/');
  if (Array.isArray(domPaths) && domPaths.length > 0) {
    return domPaths.some(re => re.test(p)) ? 'dom' : 'runner';
  }
  return isWebRenderableChange(filePath, carveOuts) ? 'dom' : 'runner';
}

/**
 * Does this file change make a Light verification pending, given the profile?
 * Thin wrapper over resolveVerificationKind, kept for callers that only need
 * the boolean.
 * @param {'dom'|'runner'|'any'} profileClass
 * @param {string} filePath
 * @param {RegExp[]} [carveOuts] — compiled project carve-outs (compileCarveOuts)
 * @param {RegExp[]} [domPaths] — compiled profile DOM paths (domPathsFromProfile)
 * @returns {boolean}
 */
function needsLightVerification(profileClass, filePath, carveOuts, domPaths) {
  return resolveVerificationKind(profileClass, filePath, { carveOuts, domPaths }) !== null;
}

// ---------------------------------------------------------------------------
// Verification detection (tool_name / command as reported by PostToolUse)
// ---------------------------------------------------------------------------

const BROWSER_MCP_RE =
  /^mcp__(Claude_in_Chrome__|claude-in-chrome__|Claude_Browser__|Claude_Preview__preview_|plugin_playwright_playwright__browser_)/;
const BROWSER_SHORT_RE =
  /^(preview_(snapshot|screenshot|eval|click|fill|console_logs|inspect|navigate|start|logs|network|list|stop)|browser_(navigate|snapshot|take_screenshot|click|evaluate|console_messages|network_requests|type|fill_form|wait_for))/;

/**
 * Did a browser tool run? Any pane / Chrome-MCP / Playwright call counts.
 * @param {string} toolName
 * @returns {boolean}
 */
function isBrowserTool(toolName) {
  if (!toolName) return false;
  const t = String(toolName);
  return BROWSER_MCP_RE.test(t) || BROWSER_SHORT_RE.test(t);
}

// A Playwright script driven from the shell: `node qa.cjs` that requires
// playwright-core is a real browser check, just not through an MCP tool.
const PW_NODE_IMPORT_RE =
  /(?:require\s*\(\s*|from\s+|import\s+|import\s*\(\s*)['"](?:playwright|playwright-core|@playwright\/test)['"]/;
const PW_PY_IMPORT_RE = /^\s*(?:from\s+playwright|import\s+playwright)\b/m;
const PW_LAUNCH_RE = /\b(?:chromium|firefox|webkit)\s*\.\s*launch/;
const PW_NPX_RE = /\bnpx\s+(?:-\w+\s+|--\S+\s+)*playwright(?:@\S+)?(?![\w-])(?!\s+test\b)/i;
const PW_TEST_RE = /\bplaywright\s+test\b/i;
const NODE_EVAL_RE = /\bnode(?:\.exe)?\s+(?:-\S+\s+)*(?:-e|--eval|-p|--print)\b/;
const SCRIPT_RUN_RE = /\b(node|python3?|py)(?:\.exe)?\s+(?:-[\w-]+\s+)*(?:"([^"]+)"|'([^']+)'|([^\s;&|<>"']+))/g;
const SCRIPT_READ_CAP = 64 * 1024;

/**
 * Does a shell command run a Playwright script (not the `playwright test`
 * runner, which isTestRunnerTool owns)? Reads the script file fail-open.
 * Only says the KIND of run; whether it passed is testRunOutcome's call.
 * @param {string} toolName
 * @param {string} command
 * @param {string} [cwd] — script paths resolve against it
 * @returns {boolean}
 */
function isBrowserScriptRun(toolName, command, cwd) {
  if (toolName !== 'Bash' && toolName !== 'PowerShell') return false;
  if (!command) return false;
  const cmd = String(command);
  if (PW_TEST_RE.test(cmd)) return false;
  if (PW_NPX_RE.test(cmd)) return true;
  if (NODE_EVAL_RE.test(cmd) && PW_LAUNCH_RE.test(cmd)) return true;
  const re = new RegExp(SCRIPT_RUN_RE.source, 'g');
  let m;
  while ((m = re.exec(cmd))) {
    const file = m[2] || m[3] || m[4];
    if (!file || file.startsWith('-')) continue;
    try {
      const fd = fs.openSync(path.resolve(cwd || process.cwd(), file), 'r');
      let text;
      try {
        const buf = Buffer.alloc(SCRIPT_READ_CAP);
        text = buf.toString('utf8', 0, fs.readSync(fd, buf, 0, SCRIPT_READ_CAP, 0));
      } finally { fs.closeSync(fd); }
      if (m[1] === 'node' ? PW_NODE_IMPORT_RE.test(text) : PW_PY_IMPORT_RE.test(text)) return true;
    } catch { /* unreadable script: not a browser run */ }
  }
  return false;
}

// Test-runner invocations in a Bash command. Anchored so "npm install" etc. do
// not match; "npm run test:unit" matches via the word boundary after "test".
// Written from the ecosystems consumer projects use, not only this repo's npm:
// an unrecognised runner leaves the gate blocking although the tests are green.
const PM_FLAGS = String.raw`(?:\s+(?:(?:-w|--workspace|--prefix|-C|--dir|--cwd|--filter|-F)(?:\s+|=)[^\s;&|]+|workspace\s+[^\s;&|]+|-[^\s;&|]+))*`;
const TEST_RUNNER_RE = new RegExp([
  String.raw`\b(?:npm|pnpm|yarn|bun)${PM_FLAGS}\s+(?:run${PM_FLAGS}\s+)?(?:test|e2e)\b`,
  String.raw`\bnpm${PM_FLAGS}\s+t\b`,
  String.raw`\b(?:vitest|jest|mocha|ava|jasmine|pytest|rspec|phpunit|pest|nose2|ctest)\b`,
  String.raw`\bnode\s+--test\b`,
  String.raw`\b(?:python[\d.]*|py)(?:\.exe)?(?:\s+[^\s;&|]+)*?\s+-m\s+(?:pytest|unittest)\b`,
  String.raw`\bmanage\.py\s+test\b`,
  String.raw`\b(?:go|cargo|dotnet|deno|swift|flutter|dart|mix|bazel|sbt|stack|cabal|zig)\s+test\b`,
  String.raw`\bcargo\s+nextest\s+run\b`,
  String.raw`\b(?:mvnw?|gradlew?)(?:\.cmd|\.bat)?(?:\s+[^\s;&|]+)*?\s+(?:[\w.:-]*:)?(?:test(?!Classes\b)\w*|verify|check)\b`,
  String.raw`\b(?:ng|playwright)\s+(?:test|e2e)\b`,
  String.raw`\bcypress\s+run\b`,
  String.raw`\b(?:nx|turbo)\s+(?:(?:run|run-many|affected)\s+)?(?:(?:-t|--targets?)(?:\s+|=))?(?:[\w@/.-]+:)?(?:test|e2e)\b`,
  String.raw`\b(?:rake|rails)\s+(?:test|spec)\b`,
  String.raw`\bcomposer\s+(?:run(?:-script)?\s+)?test\b`,
  String.raw`\bartisan\s+test\b`,
  // Everyday words: only as the command itself, never inside a commit message.
  String.raw`(?:^|[;&|\n]|\buv\s+run|\bpoetry\s+run)\s*(?:tox|nox)(?=\s|$)`,
  String.raw`(?:^|[;&|\n])\s*(?:g?make|just|task)(?:\s+(?:-C\s+[^\s;&|]+|-[^\s;&|]+|\w+=[^\s;&|]*))*\s+(?:test|check)\b`,
].join('|'), 'i');

/**
 * Did a test runner run? Only shell tools count (Bash on *nix, PowerShell on
 * Windows — this plugin targets Windows, so both must be recognised).
 * @param {string} toolName
 * @param {string} command — hook.tool_input.command
 * @returns {boolean}
 */
function isTestRunnerTool(toolName, command) {
  if (toolName !== 'Bash' && toolName !== 'PowerShell') return false;
  if (!command) return false;
  return TEST_RUNNER_RE.test(String(command));
}

/**
 * Did an appropriate Light verification run for this profile class?
 * NOTE: this only answers "did the right KIND of tool run". Whether a test run
 * actually PASSED is a separate question — see testRunOutcome / Kern ②. The
 * writer (post.flow.completion) combines both: it only sets the verified flag
 * for a runner check when the run also passed.
 * @param {'dom'|'runner'|'any'} profileClass
 * @param {string} toolName
 * @param {string} [command]
 * @returns {boolean}
 */
function isLightVerification(profileClass, toolName, command) {
  const browser = isBrowserTool(toolName);
  const runner = isTestRunnerTool(toolName, command);
  if (profileClass === 'dom') return browser;
  if (profileClass === 'runner') return runner;
  return browser || runner; // 'any'
}

// ---------------------------------------------------------------------------
// Run outcome — best-effort pass/fail of a test run (Kern ②)
// ---------------------------------------------------------------------------

// The Bash tool_response carries no exit code, so a run's outcome is usually
// read from its text alone. Only obvious red runs are caught, so a green run
// is never falsely blocked; text with no verdict at all (a runner that crashed
// before its summary) is 'unknown' — it neither verifies nor reddens (AUD-015).
//
// Runners colour that text even when it is captured (vitest does under a
// colour TERM). The escape codes would push a ✓ or a FAIL off the line start
// the patterns below anchor to, and glue a count to the code before it
// (`[31m1 failed` has no word boundary) — so they are stripped first.
// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]/g;
// A passing test's own line: vitest/jest/mocha/node:test print ✓ ✔ √ in front
// of it, TAP prints `ok N`. The title after it is free text — "must not fail"
// names what the test guards, it is no verdict — so these lines are dropped
// before any signal is read.
// go test -v prints `--- PASS: TestX (0.00s)` / `--- SKIP: TestX` the same way.
const PASSING_TEST_LINE_RE = /^\s*(?:[✓✔√]|ok\s+\d+\b|---\s+(?:PASS|SKIP):\s)/;
// A runner's own failure count, red whatever else the output says. Only a
// non-zero count matches, so "0 failed" or "ℹ fail 0" needs no excuse:
//   vitest `Tests  1 failed | 56 passed`   jest `Tests: 1 failed, 56 passed`
//   pytest `1 failed, 3 passed`   mocha `1 failing`   rspec `5 examples, 1 failure`
//   cargo `test result: FAILED. 3 passed; 1 failed`
//   node:test puts the count after the word: spec `ℹ fail 1`, TAP `# fail 1`
//   unittest `failures=1` — but not `expected failures=1`: those passed
const FAIL_COUNT_RE =
  /\b[1-9]\d*\s+(?:failed|failing|failures?)\b|^\s*[ℹ#]\s+fail(?:ed)?\s+[1-9]|(?<!expected )\bfailures=[1-9]/im;
// The same count written `Label: N`, case-sensitive in each runner's own casing:
//   maven/surefire `Tests run: 5, Failures: 1, Errors: 0`
//   dotnet legacy `Failed!  - Failed:     1, Passed: 2`   dotnet 8+ `Test summary: total: 3, failed: 1`
const COLON_FAIL_COUNT_RE = /\b(?:Failures|Errors|Failed):\s*[1-9]|\bTest summary:.*\bfailed:\s*[1-9]/m;
// Runners of other ecosystems, their summary line and its red form:
//   karma (ng test) `Executed 5 of 5 (1 FAILED) (0.1 secs)`   ctest `80% tests passed, 1 tests failed out of 5`
//   XCTest `Executed 5 tests, with 1 failure (0 unexpected)`   flutter `00:02 +4 -1: Some tests failed.`
//   bun ` 5 pass` / ` 1 fail`   ExUnit `5 tests, 1 failure`, minitest `5 runs, 5 assertions, 0 failures, 1 errors`
//   tox `congratulations :)` / `evaluation failed :(`   nox `nox > Session tests was successful.`
//   cypress `All specs passed!` / `1 of 3 failed (33%)`
const OTHER_SUMMARY_RE =
  /\bExecuted \d+ of \d+\b.*\b(?:SUCCESS|FAILED|ERROR|DISCONNECTED)\b|^\s*\d+% tests passed, \d+ tests? failed out of \d+|^\s*Executed \d+ tests?, with (?:\d+ tests? skipped and )?\d+ failures?\b|\s\+\d+(?: ~\d+)?(?: -\d+)?: (?:All tests passed!|Some tests failed\.)|^\s*\d+ (?:pass|fail)\s*$|^\s*(?:\d+ \w+, )+\d+ failures?\b|^\s*(?:congratulations :\)|evaluation failed :\()|^nox > Session \S+ (?:was successful|failed)|\bAll specs passed!|^\W*\d+ of \d+ failed \(/m;
const OTHER_FAIL_RE =
  /\bExecuted \d+ of \d+\b.*\b(?:ERROR|DISCONNECTED)\b|\b[1-9]\d* tests? failed out of \d|: Some tests failed\.|^\s*[1-9]\d* fail\s*$|\d failures?, [1-9]\d* errors?\b|^\s*evaluation failed :\(|^nox > Session \S+ failed|^\W*[1-9]\d* of \d+ failed \(/m;
/** @param {string} s @returns {boolean} a non-zero failure count in s */
function hasFailCount(s) {
  return FAIL_COUNT_RE.test(s) || COLON_FAIL_COUNT_RE.test(s) || OTHER_FAIL_RE.test(s);
}
// A runner's own red marker at the start of a line: vitest/jest `FAIL  x.test.js`,
// go `FAIL pkg` / `--- FAIL: TestX`, unittest `FAIL: test_x` / `FAILED (failures=1)`,
// pytest `FAILED t.py::t`, phpunit `FAILURES!`, gradle `FAILURE: Build failed`,
// maven `[INFO] BUILD FAILURE`, gradle `BUILD FAILED in 3s`. Case-sensitive:
// runners print the capitals, the lowercase word is prose.
const FAIL_MARKER_RE = /^\s*(?:(?:---\s+)?FAIL(?:ED)?\b|FAILURES!|FAILURE:|(?:\[[A-Z]+\]\s+)?BUILD FAIL(?:URE|ED)\b)/m;
// A runner summary with passed counts. With one present and no failure count
// or marker, the summary decides: the run passed.
const PASS_SUMMARY_RE = /\b\d+\s+(?:passed|passing)\b|^\s*[ℹ#]\s+pass\s+\d+|\bOK \(\d+ tests?\b|(?<!expected )\bfailures=0\b/m;
// Loose failure signals, read only when no summary decides — a test title or a
// log line may contain them too: a ✗/✖ result glyph, an AssertionError, a
// capital FAIL inside a line.
const LOOSE_FAIL_RE = /✗|✖|\bAssertionError\b|\bFAIL\b/;
// A runner's own summary line — when the text carries one, failure counts are
// read from these lines only (AUD-015). One anchored form per runner family:
//   vitest/jest `Tests  1 failed | 2 passed` / `Test Files …` / `Tests: …`
//   node:test `ℹ fail 1`, TAP `# fail 1`   mocha `  1 failing`
//   pytest `=== 1 failed, 2 passed in 0.1s ===` or -q `1 failed, 2 passed in 0.1s`
//   rspec `5 examples, 1 failure`   cargo `test result: FAILED. …`
//   dotnet `Failed! - Failed: 1` / 8+ `Test summary: total: 3, failed: 0, …`
//   unittest `Ran 5 tests in 0.01s`, `OK`, `OK (skipped=1)`, `FAILED (failures=1)`
//   go `ok  \tpkg\t0.01s` / `ok  \tpkg\t(cached)`, a bare `PASS` / `FAIL`
//   maven `[INFO] Tests run: 5, Failures: 0, …`, `[INFO] BUILD SUCCESS`
//   gradle `BUILD SUCCESSFUL in 3s`, `5 tests completed, 1 failed`
const SUMMARY_LINE_RE =
  /^\s*Tests?(?:\s+Files)?:?\s+\d+\s+(?:passed|failed|skipped|todo|total)\b|^\s*[ℹ#]\s+(?:tests|pass|fail(?:ed)?|suites)\s+\d+|^\s*\d+\s+(?:passing|failing|pending)\b|^\s*=+\s.*\b\d+\s+(?:passed|failed|errors?)\b.*=+\s*$|^\s*\d+\s+(?:passed|failed|errors?)\b(?:,\s*\d+\s+\w+)*\s+in\s+[\d.]+\s*s|^\s*\d+\s+examples?,\s+\d+\s+failures?\b|^\s*test result:\s|\b(?:Passed|Failed)!\s+-\s+Failed:\s+\d+|^\s*(?:OK|FAILED)\s+\(|^\s*OK\s*$|^\s*Ran\s+\d+\s+tests?\s+in\s|^\s*Test summary:\s+total:\s*\d+|^ok\s+\S+\s+(?:[\d.]+m?s\b|\(cached\))|^(?:PASS|FAIL)\s*$|^\s*(?:\[[A-Z]+\]\s+)?Tests run:\s*\d+,\s+Failures:\s*\d+|^\s*(?:\[[A-Z]+\]\s+)?BUILD (?:SUCCESS(?:FUL)?|FAILURE|FAILED)\b|^\s*\d+\s+tests?\s+completed,\s+\d+\s+failed\b/;
// Where a runner echoes a test's own log output: vitest `stdout | file > test`
// / `stderr | …`, jest a bare `console.log` header. The block runs to the next
// blank line; what a test logs there is no verdict.
const CONSOLE_BLOCK_START_RE = /^\s*(?:stdout|stderr)\s+\|\s|^\s*console\.(?:log|info|warn|error|debug|trace)\s*$/;
// A failure the package manager reports when the runner printed no summary.
const EXPLICIT_FAIL_RE =
  /^\s*npm (?:ERR!|error) (?:Test failed|code ELIFECYCLE|Lifecycle script [`'"]?test)|^\s*ERR_PNPM_\w+|^\s*error Command failed with exit code [1-9]/m;

// Did a test runner actually RUN? A command string that matches TEST_RUNNER_RE
// only says the runner was named; a chain like `python patch.py && npm test`
// that dies in patch.py never reaches it, yet exits non-zero (#409). Before a
// non-zero exit is read as a red run, the OUTPUT must carry a runner's own
// summary line. One anchored form per runner family:
//   node:test  ℹ tests N / ℹ pass N / ℹ fail N      vitest/jest  Tests: | Test Files
//   TAP        ok N / not ok N / 1..N               pytest       N passed / N failed / N error(s)
//   mocha      N passing / N failing / N pending    go test      ok|FAIL|---
//   cargo      test result:                          dotnet       Passed!|Failed!
//   phpunit    OK (N tests / Tests: N               rspec        N examples
//   unittest   Ran N tests in                        dotnet 8+    Test summary: total:
//   maven      Tests run: N / BUILD SUCCESS|FAILURE  gradle       BUILD SUCCESSFUL|FAILED, N tests completed
//   go         a bare PASS / FAIL line
// The unittest / dotnet 8+ / maven / gradle / go-bare forms are matched
// case-sensitively: "Build failed" from a build step or a stray "pass" line is
// no runner summary, and must keep a dead chain at #409's `unknown`.
const RUNNER_OUTPUT_CS_RE =
  /^\s*Ran\s+\d+\s+tests?\s+in\s|\bTest summary:\s+total:\s*\d+|^\s*(?:\[[A-Z]+\]\s+)?Tests run:\s*\d+,|^\s*(?:\[[A-Z]+\]\s+)?BUILD (?:SUCCESS(?:FUL)?|FAILURE|FAILED)\b|^\s*\d+\s+tests?\s+completed,|^(?:PASS|FAIL)\s*$/m;
const RUNNER_OUTPUT_RE =
  /ℹ\s+(?:tests|pass|fail|suites)\s+\d+|\bTests?(?:\s+Files)?:?\s+\d+\s+(?:passed|failed|skipped|total)|\bTests?\s+\d+\s+(?:passed|failed)\b|^(?:ok|not ok)\s+\d+|^1\.\.\d+\s*$|\b\d+\s+(?:passed|failed|errors?|skipped)\b|\b\d+\s+(?:passing|failing|pending)\b|^(?:ok|FAIL|---\s+(?:PASS|FAIL))\s+\S|\btest result:\s+(?:ok|FAILED)\b|\b(?:Passed|Failed)!\s+-\s+Failed:\s+\d+|\bOK \(\d+ tests?\b|\b\d+ examples?,\s+\d+ failures?\b/im;

/**
 * Does the output carry a test runner's own summary line — i.e. did a runner
 * actually run, whatever the exit code says?
 * @param {string} text — normalized tool_response text
 * @returns {boolean}
 */
function hasRunnerOutput(text) {
  if (!text) return false;
  const s = String(text).replace(ANSI_RE, '');
  return RUNNER_OUTPUT_CS_RE.test(s) || RUNNER_OUTPUT_RE.test(s) || OTHER_SUMMARY_RE.test(s);
}

/**
 * Pull a usable text blob + numeric exit hint out of a PostToolUse tool_response,
 * whose exact shape varies by Claude Code version. Defensive on every field.
 * @param {*} toolResponse
 * @returns {{ text: string, exitCode: (number|null), interrupted: boolean }}
 */
function normalizeToolResponse(toolResponse) {
  let text = '';
  let exitCode = null;
  let interrupted = false;
  if (toolResponse == null) return { text, exitCode, interrupted };
  if (typeof toolResponse === 'string') return { text: toolResponse, exitCode, interrupted };
  if (typeof toolResponse === 'object') {
    const r = toolResponse;
    for (const k of ['exit_code', 'exitCode', 'code', 'returnCode', 'status']) {
      if (typeof r[k] === 'number') { exitCode = r[k]; break; }
    }
    if (r.interrupted === true) interrupted = true;
    for (const k of ['stdout', 'stderr', 'output', 'text', 'result']) {
      if (typeof r[k] === 'string') text += '\n' + r[k];
    }
    // content may be a plain string or an array of { type, text } blocks.
    if (typeof r.content === 'string') text += '\n' + r.content;
    if (Array.isArray(r.content)) {
      for (const b of r.content) {
        if (b && typeof b.text === 'string') text += '\n' + b.text;
      }
    }
    if (!text) { try { text = JSON.stringify(r); } catch { /* ignore */ } }
  }
  return { text, exitCode, interrupted };
}

/** @param {string[]} lines @returns {string[]} lines outside console blocks */
function dropConsoleBlocks(lines) {
  const out = [];
  let inBlock = false;
  for (const line of lines) {
    if (CONSOLE_BLOCK_START_RE.test(line)) { inBlock = true; continue; }
    if (inBlock) {
      if (line.trim() === '') inBlock = false;
      continue;
    }
    out.push(line);
  }
  return out;
}

/**
 * Verdict read from a run's text alone, or 'none' when it carries none. A
 * runner's red marker is 'fail'. When the text carries a runner's own summary
 * line, only those lines count: a non-zero failure count on one is 'fail',
 * else 'pass' — a passing test's title or a logged "1 failed attempt" is no
 * verdict (AUD-015). Without a recognised summary line a failure count
 * anywhere, then a passed-count summary, then the loose signals (✗,
 * AssertionError, …) and package-manager failure lines (`npm ERR! Test
 * failed`) decide. With no red signal, text that shows the runner ran (a
 * passing test's line, a runner's own output line) is 'pass'; text that
 * shows no runner at all — a crash before anything ran, an empty response —
 * is 'none'.
 * @param {string} text — normalized tool_response text
 * @returns {'pass'|'fail'|'none'}
 */
function verdictFromText(text) {
  if (!text) return 'none';
  const all = String(text).replace(ANSI_RE, '').split(/\r\n|\r|\n/);
  const lines = dropConsoleBlocks(all.filter(line => !PASSING_TEST_LINE_RE.test(line)));
  // A passing test's own line (✓ title, TAP `ok 5`) shows the runner ran.
  const sawPassingTest = lines.length < all.length && all.some(line => PASSING_TEST_LINE_RE.test(line));
  const body = lines.join('\n');
  if (FAIL_MARKER_RE.test(body)) return 'fail';
  const summaryLines = lines.filter(line => SUMMARY_LINE_RE.test(line) || OTHER_SUMMARY_RE.test(line));
  if (summaryLines.length > 0) {
    return summaryLines.some(hasFailCount) ? 'fail' : 'pass';
  }
  if (hasFailCount(body)) return 'fail';
  if (PASS_SUMMARY_RE.test(body)) return 'pass';
  if (LOOSE_FAIL_RE.test(body) || EXPLICIT_FAIL_RE.test(body)) return 'fail';
  // The runner ran (a passing test's line, a runner's own output line) and
  // nothing above says red: a pass. Only text showing no runner at all — a
  // crash before anything ran, an empty response — carries no verdict.
  return sawPassingTest || RUNNER_OUTPUT_CS_RE.test(body) || RUNNER_OUTPUT_RE.test(body) ? 'pass' : 'none';
}

/**
 * Outcome read from a run's text alone, for a run whose exit code said it
 * ended cleanly (a background task that exited 0): no verdict stays a pass.
 * @param {string} text — normalized tool_response text
 * @returns {'pass'|'fail'}
 */
function outcomeFromText(text) {
  return verdictFromText(text) === 'fail' ? 'fail' : 'pass';
}

/**
 * Best-effort outcome of a test run from its PostToolUse response.
 * 'fail' only on strong signals (numeric non-zero exit WITH a runner summary
 * in the output, interrupted, or an unambiguous failure summary). A zero exit
 * code is authoritative. A non-zero exit whose output carries no runner
 * summary is 'unknown' (#409): the command named a runner but died before it
 * — `python patch.py && npm test` failing in patch.py — and neither verifies
 * nor reddens the session. Without an exit code (the Bash tool reports none)
 * the text decides — see verdictFromText; text with no verdict in it is
 * 'unknown', never a pass (AUD-015).
 *
 * A run the harness put in the background — launched with run_in_background,
 * or moved there when it outlived its timeout (#530) — is 'unknown' too: its
 * response is the launch report, not the run, and an empty report used to
 * read as a pass. Its outcome comes later, from its task-notification
 * (backgroundRunOutcome).
 * @param {*} toolResponse
 * @returns {'pass'|'fail'|'unknown'}
 */
function testRunOutcome(toolResponse) {
  if (responseTaskId(toolResponse)) return 'unknown';
  const { text, exitCode, interrupted } = normalizeToolResponse(toolResponse);
  if (typeof exitCode === 'number') {
    if (exitCode === 0) return 'pass';
    if (hasRunnerOutput(text) || outcomeFromText(text) === 'fail') return 'fail';
    return 'unknown';
  }
  if (interrupted) return 'fail';
  // No exit code (the Bash tool reports none): text without any verdict — a
  // runner that crashed before its summary — verifies nothing (AUD-015).
  const verdict = verdictFromText(text);
  return verdict === 'none' ? 'unknown' : verdict;
}

// ---------------------------------------------------------------------------
// Background runs — the outcome of a test run the harness backgrounded
// ---------------------------------------------------------------------------

/**
 * How long a recorded background run counts as still running. A watch-mode
 * runner never ends and a run stopped with TaskStop gets no notification, so
 * the grace in which the gate does not block has to end on its own.
 */
const BG_RUN_MAX_MS = 30 * 60 * 1000;

/**
 * Recorded background runs (flag light-bgrun): `<taskId> <launchedAtMs>` per
 * line. A malformed line is dropped.
 * @param {string} content
 * @returns {Array<{ id: string, at: number }>}
 */
function parseBackgroundRuns(content) {
  const runs = [];
  for (const line of String(content || '').split(/\r?\n/)) {
    const m = line.trim().match(/^([A-Za-z0-9_-]+)\s+(\d+)$/);
    if (m) runs.push({ id: m[1], at: Number(m[2]) });
  }
  return runs;
}

/** @param {Array<{ id: string, at: number }>} runs */
function formatBackgroundRuns(runs) {
  return runs.map(r => `${r.id} ${r.at}`).join('\n');
}

// How a background Bash task's notification summary ends:
//   Background command "…" completed (exit code 0) · … failed with exit code 1
const TASK_EXIT_RE = /(?:completed \(exit code (-?\d+)\)|failed with exit code (-?\d+))\.?$/;

/**
 * Outcome of a background test run from how it ended (pending-tasks.taskEnds)
 * and the tail of its output file. A task that was killed or stopped produced
 * no result: 'unknown'. Exit 0 — the output decides, as it does for a
 * foreground run: `npm test | tail` exits 0 whatever the tests did. A non-zero
 * exit reads as in testRunOutcome: red with a runner summary in the output,
 * 'unknown' without one (#409).
 * @param {{ status?: string, summary?: string }} end
 * @param {string} outputText
 * @returns {'pass'|'fail'|'unknown'}
 */
function backgroundRunOutcome(end, outputText) {
  const status = end && end.status;
  if (status !== 'completed' && status !== 'failed') return 'unknown';
  const m = String(end.summary || '').trim().match(TASK_EXIT_RE);
  const exitCode = m ? Number(m[1] !== undefined ? m[1] : m[2]) : (status === 'failed' ? 1 : 0);
  if (exitCode === 0) return outcomeFromText(outputText);
  return testRunOutcome({ exit_code: exitCode, stdout: outputText || '' });
}

/**
 * Settle recorded background runs against the task ends seen so far: a run
 * whose notification arrived yields its outcome, one launched less than
 * BG_RUN_MAX_MS ago is still running, an older one is dropped unverified.
 * @param {Array<{ id: string, at: number }>} runs
 * @param {Map<string, { status: string, summary: string, outputFile: string }>} ends
 * @param {(outputFile: string) => string} readOutput — tail of a task's output file
 * @param {number} now — epoch ms
 * @returns {{ outcomes: Array<'pass'|'fail'|'unknown'>, running: Array<{ id: string, at: number }> }}
 */
function settleBackgroundRuns(runs, ends, readOutput, now) {
  const outcomes = [];
  const running = [];
  for (const run of runs) {
    const end = ends.get(run.id);
    if (end) outcomes.push(backgroundRunOutcome(end, end.outputFile ? readOutput(end.outputFile) : ''));
    else if (now - run.at < BG_RUN_MAX_MS) running.push(run);
  }
  return { outcomes, running };
}

// ---------------------------------------------------------------------------
// Explicit skip token (Escalation)
// ---------------------------------------------------------------------------

// Claude must write this token (with a reason) to consciously skip verification
// before the block cap is reached — e.g. genuinely no startable surface here.
const SKIP_TOKEN_RE = /\bSKIP[- ]?VERIFICATION\b\s*[-:]\s*\S/i;

/**
 * Did the response contain an explicit, reasoned skip token?
 * @param {string} text — last assistant message text
 * @returns {boolean}
 */
function hasSkipJustification(text) {
  if (!text) return false;
  return SKIP_TOKEN_RE.test(String(text));
}

// ---------------------------------------------------------------------------
// Card-recorded skip (#612)
// ---------------------------------------------------------------------------

// The completion card carries a conscious skip as `verification: { skipped,
// reason }` and records it in this flag; the Stop gate below reads it as a
// justified skip, so the reason never has to follow the card as prose.
const LIGHT_SKIPPED_FLAG = 'dotclaude-devops-light-skipped';

/** Card variants that never finish code work — the card pre-gate never asks them for a check. */
const VERIFICATION_EXEMPT_VARIANTS = new Set(['analysis', 'aborted', 'paused', 'test-minimal', 'fallback']);

/**
 * The reason of a card payload's deliberate skip, or '' when it carries none.
 * @param {object} input — render_completion_card params
 * @returns {string}
 */
function cardSkipReason(input) {
  const v = input && input.verification;
  if (!v || typeof v !== 'object' || v.skipped !== true) return '';
  return typeof v.reason === 'string' ? v.reason.trim() : '';
}

/**
 * Card pre-gate text: the card would finish while the Light check is still
 * owed. Refused once (card-pregate.js), so naming both ways out is enough.
 * @param {'dom'|'runner'|'any'} [kind]
 * @param {{ red?: boolean }} [opts]
 * @returns {string}
 */
function buildCardVerificationReason(kind, { red = false } = {}) {
  const check = kind === 'dom' ? 'a browser check of the changed view'
    : kind === 'runner' ? 'a passing test run (npm test / vitest / pytest / …)'
    : 'a browser check or a passing test run';
  const head = red
    ? '[stop.flow.browsertest] Code changed and the last test run FAILED — this card would finish unverified.'
    : '[stop.flow.browsertest] Code changed but no matching Light check ran — this card would finish unverified.';
  return [
    head,
    `Run ${check} now and render the card again — or, when verification is genuinely`,
    'impossible here, render it with `verification: { skipped: true, reason: "<one line>" }`:',
    'the card then shows the skip as ⚠ unverified with your reason and a decision point.',
    'Never write the reason as prose below the card.',
  ].join('\n');
}

// ---------------------------------------------------------------------------
// Decision
// ---------------------------------------------------------------------------

/**
 * Decide whether the Stop hook should block to force a Light verification.
 *
 * @param {object} s
 * @param {boolean} s.pending        — a code file changed, Light check still owed
 * @param {boolean} s.verified       — a matching Light verification ran AND passed
 * @param {boolean} [s.red]          — a test ran this turn but FAILED (enriches reason)
 * @param {boolean} s.stopHookActive — prior Stop hook already blocked this cycle
 * @param {boolean} [s.silent]       — background tick (cron / autonomous loop)
 * @param {'dom'|'runner'|'any'} [s.kind] — required verification kind (for reason)
 * @param {number}  [s.blockCount]   — how many times this gate already blocked
 * @param {boolean} [s.skipJustified]— response carries an explicit SKIP-VERIFICATION token
 * @param {boolean} [s.inFlight]     — a test run is still running in the background
 * @returns {{ action:'block'|'pass', resetFlags:boolean, reason?:string,
 *            incrementBlock?:boolean, markSkipped?:boolean }}
 */
function decideLightTest({
  pending, verified, red, stopHookActive, silent, kind,
  blockCount = 0, skipJustified = false, inFlight = false,
}) {
  if (silent) {
    // Background tick — never enforce. Clear our own flags so the next real
    // turn starts clean. (The silent flag itself is owned by stop.flow.guard.)
    return { action: 'pass', resetFlags: true };
  }

  const owed = pending && !verified;
  if (!owed) {
    // Verification satisfied (or nothing owed) — pass and clear gate flags.
    return { action: 'pass', resetFlags: true };
  }

  // --- verification is still owed ---

  if (inFlight) {
    // A test run is still running in the background: its notification settles
    // it — a pass verifies, a red run blocks then. Until then no block, and
    // every flag stays; nothing is verified, nothing counted.
    return { action: 'pass', resetFlags: false };
  }

  if (skipJustified) {
    // Conscious, reasoned skip — yield and record it so the card stays honest.
    return { action: 'pass', resetFlags: true, markSkipped: true };
  }

  if (blockCount >= BLOCK_CAP) {
    // Hard cap reached — never wedge the session. Yield, but record the skip.
    return { action: 'pass', resetFlags: true, markSkipped: true };
  }

  if (stopHookActive && blockCount === 0) {
    // Safety net: a Stop is already active but our counter never advanced
    // (flag write failed). Degrade to the legacy one-block behaviour rather
    // than risk a loop — yield and record the skip.
    return { action: 'pass', resetFlags: true, markSkipped: true };
  }

  return {
    action: 'block',
    resetFlags: false,
    incrementBlock: true,
    reason: buildLightTestReason(kind, { escalated: blockCount >= 1, red: red === true }),
  };
}

// ---------------------------------------------------------------------------
// Reason text
// ---------------------------------------------------------------------------

function escFooter(escalated) {
  const lead = escalated
    ? [
        '',
        'ESCALATED — this gate already asked once. It blocks up to ' + BLOCK_CAP +
          ' times, then yields.',
      ]
    : [];
  return lead.concat([
    '',
    'A subagent delegation does NOT satisfy this gate — verification must be',
    'observable in THIS thread (a browser or test-runner tool call). If a subagent',
    'did the testing, re-run a quick observable check or surface its evidence.',
    '',
    'Auto-excluded: docs/markdown/config edits, *.test/*.spec files,',
    'concept pages under docs/concepts/*.html, and any path listed in',
    'no_runtime_static_paths of .claude/skills/devops-test-plan/profile.json.',
    '',
    'To CONSCIOUSLY skip (genuinely no startable surface / non-runtime change):',
    'render the completion card with `verification: { skipped: true, reason: "<one line>" }`',
    '— again, if it is already shown. The card then carries the skip as ⚠ unverified',
    'with your reason and a decision point; never write the reason as prose below the',
    'card. A turn that ends without a card may instead put a line',
    '`SKIP-VERIFICATION: <one-line reason>` in its response. Without either the gate',
    'keeps blocking until it yields after ' + BLOCK_CAP + ' blocks.',
  ]);
}

function domReason() {
  return [
    '[stop.flow.browsertest] Web-renderable changes were made but no browser verification ran this session.',
    '',
    'Per deep-knowledge/test-autonomy.md (DOM surface → Light = browser snapshot)',
    'this is mandatory for web tech. Do this FIRST, before the completion card:',
    '',
    '1. Make the changed view reachable: dev server (npm run dev) or a file:// URL in the pane.',
    '2. Verify via the built-in browser pane (mcp__Claude_Browser__*) for the localhost /',
    '   file:// app; Claude-in-Chrome (Edge) only for logged-in external sites; Playwright',
    '   last. Never plain Chrome, never computer-use for browser work (see browser-tool-strategy.md).',
    '3. Snapshot the DOM (read_page / browser_snapshot) AND read',
    '   console + network errors (read_console_messages + read_network_requests /',
    '   browser_console_messages + browser_network_requests).',
    '4. Mocks for missing backends are expected — exercise the changed view.',
  ];
}

function runnerReason(red) {
  const head = red
    ? [
        '[stop.flow.browsertest] A test ran this session but FAILED — a red run does not verify.',
        '',
        'Fix the failure, then re-run the suite green. Do this FIRST, before the completion card:',
      ]
    : [
        '[stop.flow.browsertest] Code changed but no passing test run was observed this session.',
        '',
        'Per deep-knowledge/test-autonomy.md (non-DOM surface → Light = run the test',
        'suite) this is mandatory. Do this FIRST, before the completion card:',
      ];
  return head.concat([
    '',
    '1. Run the project test suite: npm test (or vitest / jest / pytest / go test / …).',
    '2. The run must PASS — a failing run does not satisfy this gate.',
    '3. For a CLI, also exercise the changed command path once and read its output.',
  ]);
}

function anyReason() {
  return [
    '[stop.flow.browsertest] Code changed but no Light verification ran this session,',
    'and no $TEST_PROFILE is pinned.',
    '',
    'Do this FIRST, before the completion card:',
    '',
    '1. Follow deep-knowledge/test-plan.md to detect + pin the profile.',
    '2. Then run the matching Light check: a browser snapshot for a web/DOM surface,',
    '   or the test suite (npm test / pytest / …) otherwise — and it must pass.',
  ];
}

/**
 * Build the block reason for a given verification kind.
 * @param {'dom'|'runner'|'any'} [kind]
 * @param {{ escalated?: boolean, red?: boolean }} [opts]
 * @returns {string}
 */
function buildLightTestReason(kind, opts = {}) {
  let body;
  if (kind === 'dom') body = domReason();
  else if (kind === 'runner') body = runnerReason(opts.red === true);
  else body = anyReason();
  return body
    .concat(['', 'Then render the completion card as the LAST action.'], escFooter(opts.escalated === true))
    .join('\n');
}

module.exports = {
  BLOCK_CAP,
  isWebRenderableChange,
  isCodeChange,
  isTempPath,
  classifyProfile,
  compileCarveOuts,
  carveOutsFromProfile,
  domPathsFromProfile,
  resolveVerificationKind,
  needsLightVerification,
  isBrowserTool,
  isBrowserScriptRun,
  isTestRunnerTool,
  isLightVerification,
  normalizeToolResponse,
  testRunOutcome,
  hasRunnerOutput,
  BG_RUN_MAX_MS,
  parseBackgroundRuns,
  formatBackgroundRuns,
  backgroundRunOutcome,
  settleBackgroundRuns,
  hasSkipJustification,
  LIGHT_SKIPPED_FLAG,
  VERIFICATION_EXEMPT_VARIANTS,
  cardSkipReason,
  buildCardVerificationReason,
  decideLightTest,
  buildLightTestReason,
};
