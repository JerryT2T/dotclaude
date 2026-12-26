import { describe, test, expect } from "vitest";
import os from "os";
import fs from "fs";
import path from "path";
import {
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
} from "./browsertest-guard.js";

// ---------------------------------------------------------------------------
// isWebRenderableChange
// ---------------------------------------------------------------------------

describe("isWebRenderableChange", () => {
  test("markup / style / framework files always count", () => {
    for (const p of [
      "index.html",
      "src/App.vue",
      "lib/Button.svelte",
      "pages/about.astro",
      "components/Card.tsx",
      "views/list.jsx",
      "styles/main.css",
      "theme/_vars.scss",
    ]) {
      expect(isWebRenderableChange(p)).toBe(true);
    }
  });

  test("bare .ts/.js count only under a UI source directory", () => {
    expect(isWebRenderableChange("src/store.ts")).toBe(true);
    expect(isWebRenderableChange("app/router.js")).toBe(true);
    expect(isWebRenderableChange("renderer/main.ts")).toBe(true);
    expect(isWebRenderableChange("scripts/build.js")).toBe(false);
    expect(isWebRenderableChange("mcp-server/index.js")).toBe(false);
    expect(isWebRenderableChange("hooks/lib/foo.ts")).toBe(false);
  });

  test("Windows backslash paths are normalized", () => {
    expect(isWebRenderableChange("src\\components\\Nav.tsx")).toBe(true);
    expect(isWebRenderableChange("C:\\proj\\src\\store.ts")).toBe(true);
    expect(isWebRenderableChange("C:\\proj\\docs\\concepts\\plan.html")).toBe(false);
  });

  test("concept pages are carved out", () => {
    expect(isWebRenderableChange("docs/concepts/2026-06-05-plan.html")).toBe(false);
    expect(isWebRenderableChange("docs/guide.html")).toBe(true);
  });

  test("test / spec files do not count", () => {
    expect(isWebRenderableChange("src/App.test.tsx")).toBe(false);
    expect(isWebRenderableChange("src/util.spec.ts")).toBe(false);
  });

  test("non-web files never count", () => {
    for (const p of ["README.md", "package.json", "data.csv", "config.yaml"]) {
      expect(isWebRenderableChange(p)).toBe(false);
    }
  });

  test("empty / missing input → false", () => {
    expect(isWebRenderableChange("")).toBe(false);
    expect(isWebRenderableChange(null)).toBe(false);
    expect(isWebRenderableChange(undefined)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// isCodeChange
// ---------------------------------------------------------------------------

describe("isCodeChange", () => {
  test("source files of many languages count", () => {
    for (const p of [
      "mcp-server/index.js",
      "hooks/lib/foo.ts",
      "src/app.py",
      "cmd/main.go",
      "lib/thing.rs",
      "Service.java",
      "styles/main.css",
      "src/App.vue",
    ]) {
      expect(isCodeChange(p)).toBe(true);
    }
  });

  test("docs / config / markdown never count (Option-A exclusion)", () => {
    for (const p of [
      "README.md",
      "deep-knowledge/test-autonomy.md",
      "package.json",
      "tsconfig.json",
      "config.yaml",
      "settings.toml",
      ".gitignore",
      "pnpm-lock.yaml",
      "logo.png",
    ]) {
      expect(isCodeChange(p)).toBe(false);
    }
  });

  test("test / spec files and concept pages are excluded", () => {
    expect(isCodeChange("src/util.spec.ts")).toBe(false);
    expect(isCodeChange("hooks/lib/guard.test.js")).toBe(false);
    expect(isCodeChange("docs/concepts/plan.html")).toBe(false);
  });

  test("empty / missing input → false", () => {
    expect(isCodeChange("")).toBe(false);
    expect(isCodeChange(null)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// compileCarveOuts / configurable no-runtime static carve-outs (#237)
// ---------------------------------------------------------------------------

describe("compileCarveOuts", () => {
  test("bare directory name matches the directory anywhere in the path", () => {
    const res = compileCarveOuts(["ideas"]);
    expect(res.some(re => re.test("ideas/pitch.html"))).toBe(true);
    expect(res.some(re => re.test("C:/proj/ideas/pitch.html"))).toBe(true);
    expect(res.some(re => re.test("myideas/pitch.html"))).toBe(false);
    expect(res.some(re => re.test("src/App.tsx"))).toBe(false);
  });

  test("trailing slash is equivalent to bare directory", () => {
    const res = compileCarveOuts(["ideas/"]);
    expect(res.some(re => re.test("ideas/pitch.html"))).toBe(true);
    expect(res.some(re => re.test("ideas/sub/page.html"))).toBe(true);
    expect(res.some(re => re.test("myideas/pitch.html"))).toBe(false);
  });

  test("** glob matches nested paths", () => {
    const res = compileCarveOuts(["ideas/**"]);
    expect(res.some(re => re.test("ideas/sub/deep/page.html"))).toBe(true);
    expect(res.some(re => re.test("ideas/page.html"))).toBe(true);
    expect(res.some(re => re.test("other/page.html"))).toBe(false);
  });

  test("single * stays within one path segment", () => {
    const res = compileCarveOuts(["drafts/*.html"]);
    expect(res.some(re => re.test("drafts/a.html"))).toBe(true);
    expect(res.some(re => re.test("drafts/sub/a.html"))).toBe(false);
    expect(res.some(re => re.test("drafts/a.css"))).toBe(false);
  });

  test("regex special chars in patterns are escaped", () => {
    const res = compileCarveOuts(["docs+notes"]);
    expect(res.some(re => re.test("docs+notes/x.html"))).toBe(true);
    expect(res.some(re => re.test("docsXnotes/x.html"))).toBe(false);
  });

  test("invalid input → empty list", () => {
    expect(compileCarveOuts(undefined)).toEqual([]);
    expect(compileCarveOuts(null)).toEqual([]);
    expect(compileCarveOuts("ideas")).toEqual([]);
    expect(compileCarveOuts([42, "", null])).toEqual([]);
  });
});

describe("carveOutsFromProfile", () => {
  test("reads no_runtime_static_paths from a parsed profile object", () => {
    const res = carveOutsFromProfile({ no_runtime_static_paths: ["ideas/"] });
    expect(res.some(re => re.test("ideas/pitch.html"))).toBe(true);
  });

  test("missing / malformed field → empty list", () => {
    expect(carveOutsFromProfile({})).toEqual([]);
    expect(carveOutsFromProfile(null)).toEqual([]);
    expect(carveOutsFromProfile({ no_runtime_static_paths: "ideas" })).toEqual([]);
  });
});

describe("configured carve-outs in change detection", () => {
  const carve = compileCarveOuts(["ideas/"]);

  test("isWebRenderableChange respects configured carve-outs", () => {
    expect(isWebRenderableChange("ideas/pitch.html", carve)).toBe(false);
    expect(isWebRenderableChange("C:\\proj\\ideas\\pitch.html", carve)).toBe(false);
    expect(isWebRenderableChange("docs/guide.html", carve)).toBe(true);
  });

  test("isCodeChange respects configured carve-outs", () => {
    expect(isCodeChange("ideas/inline.js", carve)).toBe(false);
    expect(isCodeChange("src/store.ts", carve)).toBe(true);
  });

  test("needsLightVerification threads carve-outs through", () => {
    expect(needsLightVerification("dom", "ideas/pitch.html", carve)).toBe(false);
    expect(needsLightVerification("runner", "ideas/inline.js", carve)).toBe(false);
    expect(needsLightVerification("dom", "src/App.vue", carve)).toBe(true);
  });

  test("default behavior unchanged without carve-outs", () => {
    expect(isWebRenderableChange("ideas/pitch.html")).toBe(true);
    expect(isCodeChange("ideas/inline.js")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// scratchpad / temp carve-out (#290b)
// ---------------------------------------------------------------------------

describe("harness scratchpad is never a project change", () => {
  const scratch = (f) =>
    `${os.tmpdir()}\\claude\\C--Users-x-IdeaProjects-proj\\d27f6d54-e962\\scratchpad\\${f}`;

  test("a probe script in the scratchpad does not arm the gate", () => {
    for (const f of ["probe.js", "check.cjs", "dump.py", "render.html", "patch.ts"]) {
      expect(isCodeChange(scratch(f))).toBe(false);
      expect(isWebRenderableChange(scratch(f))).toBe(false);
      expect(needsLightVerification("runner", scratch(f))).toBe(false);
      expect(needsLightVerification("dom", scratch(f))).toBe(false);
    }
  });

  test("recognised by shape too — any tmpdir root, both separators", () => {
    expect(isTempPath("/var/folders/t9/claude/proj/sess/scratchpad/probe.js")).toBe(true);
    expect(isCodeChange("D:\\other-temp\\claude\\proj\\sess\\scratchpad\\probe.js")).toBe(false);
  });

  test("anything else under the OS temp dir is not project source either", () => {
    expect(isTempPath(`${os.tmpdir()}/some-tool/out.js`.replace(/\\/g, "/"))).toBe(true);
    expect(isCodeChange(`${os.tmpdir()}\\some-tool\\out.js`)).toBe(false);
  });

  test("a real project file is unaffected", () => {
    expect(isTempPath("src/app/store.ts")).toBe(false);
    expect(isCodeChange("src/app/store.ts")).toBe(true);
    expect(isWebRenderableChange("src/App.vue")).toBe(true);
    // A project directory that merely contains the word 'scratchpad' still counts.
    expect(isCodeChange("src/scratchpad/editor.ts")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// classifyProfile
// ---------------------------------------------------------------------------

describe("classifyProfile", () => {
  test("DOM profiles", () => {
    for (const n of ["web-vite", "web-angular", "electron-ow", "tauri-app", "my-pwa"]) {
      expect(classifyProfile(n)).toBe("dom");
    }
  });

  test("runner profiles", () => {
    for (const n of ["cli-node", "lib", "generic", "python-api", "go-service"]) {
      expect(classifyProfile(n)).toBe("runner");
    }
  });

  test("unknown / empty → any", () => {
    expect(classifyProfile("")).toBe("any");
    expect(classifyProfile(null)).toBe("any");
    expect(classifyProfile("some-exotic-profile")).toBe("any");
  });
});

// ---------------------------------------------------------------------------
// needsLightVerification
// ---------------------------------------------------------------------------

describe("needsLightVerification", () => {
  // Behaviour change: a backend file under a DOM profile used to owe NOTHING,
  // which left the whole non-DOM half of a hybrid project (Electron/Tauri +
  // Node backend) unverified. It now owes a verification too — just a test run
  // rather than a browser check. Which kind is owed is resolveVerificationKind's
  // job; this boolean only says "something is owed".
  test("dom profile → renderable AND backend source files are pending", () => {
    expect(needsLightVerification("dom", "src/App.vue")).toBe(true);
    expect(needsLightVerification("dom", "mcp-server/index.js")).toBe(true);
    expect(resolveVerificationKind("dom", "src/App.vue")).toBe("dom");
    expect(resolveVerificationKind("dom", "mcp-server/index.js")).toBe("runner");
    expect(needsLightVerification("dom", "README.md")).toBe(false);
  });

  test("runner profile → any source file is pending", () => {
    expect(needsLightVerification("runner", "mcp-server/index.js")).toBe(true);
    expect(needsLightVerification("runner", "src/app.py")).toBe(true);
    expect(needsLightVerification("runner", "README.md")).toBe(false);
  });

  test("any profile → any source file is pending", () => {
    expect(needsLightVerification("any", "scripts/build.js")).toBe(true);
    expect(needsLightVerification("any", "config.json")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// isBrowserTool
// ---------------------------------------------------------------------------

describe("isBrowserTool", () => {
  test("Chrome-MCP / Preview / Playwright tools count", () => {
    expect(isBrowserTool("mcp__Claude_in_Chrome__navigate")).toBe(true);
    expect(isBrowserTool("mcp__Claude_Preview__preview_snapshot")).toBe(true);
    expect(isBrowserTool("mcp__plugin_playwright_playwright__browser_snapshot")).toBe(true);
    expect(isBrowserTool("preview_snapshot")).toBe(true);
  });

  test("non-browser tools do not count", () => {
    for (const t of ["Edit", "Write", "Bash", "Read", "Agent", ""]) {
      expect(isBrowserTool(t)).toBe(false);
    }
  });

  test("null / undefined → false", () => {
    expect(isBrowserTool(null)).toBe(false);
    expect(isBrowserTool(undefined)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// isTestRunnerTool
// ---------------------------------------------------------------------------

describe("isTestRunnerTool", () => {
  test("common runners in a Bash command count", () => {
    for (const c of [
      "npm test",
      "npm run test",
      "npm run test:unit",
      "pnpm test",
      "yarn test",
      "npx vitest run",
      "vitest",
      "jest --ci",
      "python -m pytest",
      "pytest -q",
      "go test ./...",
      "cargo test",
      "dotnet test",
      "./gradlew test",
      "npx playwright test",
      "node --test tests/unit/shared/*.test.js",
      "node --test --test-reporter=spec tests/",
    ]) {
      expect(isTestRunnerTool("Bash", c)).toBe(true);
    }
  });

  test("non-test Bash commands do not count", () => {
    for (const c of ["npm install", "npm run build", "git status", "node app.js", "ls", "node --check app.js"]) {
      expect(isTestRunnerTool("Bash", c)).toBe(false);
    }
  });

  test("PowerShell counts too (Windows shell)", () => {
    expect(isTestRunnerTool("PowerShell", "npm test")).toBe(true);
    expect(isTestRunnerTool("PowerShell", "npm run build")).toBe(false);
  });

  test("only shell tools count; missing command → false", () => {
    expect(isTestRunnerTool("Edit", "npm test")).toBe(false);
    expect(isTestRunnerTool("Read", "pytest")).toBe(false);
    expect(isTestRunnerTool("Bash", "")).toBe(false);
    expect(isTestRunnerTool("Bash", null)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// isLightVerification
// ---------------------------------------------------------------------------

// #1122 — a Playwright script run from the shell is a browser check
describe("isBrowserScriptRun", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bscript-"));
  fs.writeFileSync(path.join(dir, "qa.cjs"),
    "const { chromium } = require('playwright-core');\n(async()=>{const page=await (await chromium.launch()).newPage();await page.screenshot({path:'a.png'});})();");
  fs.writeFileSync(path.join(dir, "plain.cjs"), "console.log('hi');");
  fs.writeFileSync(path.join(dir, "qa.mjs"), "import { chromium } from '@playwright/test';");
  fs.writeFileSync(path.join(dir, "qa.py"), "from playwright.sync_api import sync_playwright\n");

  test("node <file> requiring playwright-core counts, resolved against cwd", () => {
    expect(isBrowserScriptRun("Bash", "node qa.cjs", dir)).toBe(true);
    expect(isBrowserScriptRun("PowerShell", "cd x; node ./qa.cjs", dir)).toBe(true);
    expect(isBrowserScriptRun("Bash", "node qa.mjs", dir)).toBe(true);
    expect(isBrowserScriptRun("Bash", "python qa.py", dir)).toBe(true);
  });
  test("a plain script, a missing file, or another tool does not", () => {
    expect(isBrowserScriptRun("Bash", "node plain.cjs", dir)).toBe(false);
    expect(isBrowserScriptRun("Bash", "node nope.cjs", dir)).toBe(false);
    expect(isBrowserScriptRun("Read", "node qa.cjs", dir)).toBe(false);
    expect(isBrowserScriptRun("Bash", "", dir)).toBe(false);
  });
  test("npx playwright (not test) and node -e with chromium.launch count", () => {
    expect(isBrowserScriptRun("Bash", "npx playwright screenshot http://x a.png", dir)).toBe(true);
    expect(isBrowserScriptRun("Bash", "npx playwright test", dir)).toBe(false);
    expect(isBrowserScriptRun("Bash", "node -e \"require('playwright').chromium.launch()\"", dir)).toBe(true);
    expect(isBrowserScriptRun("Bash", "node -e \"console.log(1)\"", dir)).toBe(false);
  });
  test("a script run is not a Light check by tool name alone (npm test stays dom-false)", () => {
    expect(isLightVerification("dom", "Bash", "npm test")).toBe(false);
    expect(isLightVerification("dom", "Bash", "node qa.cjs")).toBe(false);
  });
});

describe("isLightVerification", () => {
  test("dom → only a browser tool satisfies", () => {
    expect(isLightVerification("dom", "mcp__Claude_in_Chrome__read_page")).toBe(true);
    expect(isLightVerification("dom", "Bash", "npm test")).toBe(false);
  });

  test("runner → only a test run satisfies", () => {
    expect(isLightVerification("runner", "Bash", "npm test")).toBe(true);
    expect(isLightVerification("runner", "mcp__Claude_in_Chrome__read_page")).toBe(false);
  });

  test("any → browser OR test run satisfies", () => {
    expect(isLightVerification("any", "mcp__Claude_Preview__preview_snapshot")).toBe(true);
    expect(isLightVerification("any", "Bash", "pytest")).toBe(true);
    expect(isLightVerification("any", "Bash", "npm run build")).toBe(false);
  });

  test("a subagent delegation never satisfies (closed loophole)", () => {
    // Agent spawns are no longer special-cased — only observable tool calls count.
    expect(isLightVerification("dom", "Agent")).toBe(false);
    expect(isLightVerification("any", "Agent")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// decideLightTest — decision matrix
// ---------------------------------------------------------------------------

describe("decideLightTest", () => {
  test("pending + not verified → BLOCK, keep flags", () => {
    const d = decideLightTest({ pending: true, verified: false, stopHookActive: false, kind: "dom" });
    expect(d.action).toBe("block");
    expect(d.resetFlags).toBe(false);
    expect(d.reason).toMatch(/browser verification/);
  });

  test("runner-kind block reason names the test suite", () => {
    const d = decideLightTest({ pending: true, verified: false, stopHookActive: false, kind: "runner" });
    expect(d.action).toBe("block");
    expect(d.reason).toMatch(/test suite/);
    expect(d.reason).toMatch(/npm test/);
  });

  test("pending + verified → pass, reset", () => {
    const d = decideLightTest({ pending: true, verified: true, stopHookActive: false, kind: "dom" });
    expect(d.action).toBe("pass");
    expect(d.resetFlags).toBe(true);
  });

  test("no pending → pass, reset", () => {
    const d = decideLightTest({ pending: false, verified: false, stopHookActive: false });
    expect(d.action).toBe("pass");
    expect(d.resetFlags).toBe(true);
  });

  test("stop_hook_active short-circuits — one-time bypass, reset", () => {
    const d = decideLightTest({ pending: true, verified: false, stopHookActive: true, kind: "dom" });
    expect(d.action).toBe("pass");
    expect(d.resetFlags).toBe(true);
  });

  test("silent turn → pass + reset regardless of pending state", () => {
    const d = decideLightTest({ pending: true, verified: false, stopHookActive: false, silent: true });
    expect(d.action).toBe("pass");
    expect(d.resetFlags).toBe(true);
  });

  test("silent short-circuits before stop_hook_active check", () => {
    const d = decideLightTest({ pending: true, verified: false, stopHookActive: true, silent: true });
    expect(d.action).toBe("pass");
    expect(d.resetFlags).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// buildLightTestReason — output contract
// ---------------------------------------------------------------------------

describe("buildLightTestReason", () => {
  test("dom: names the browser tool order and never-plain-Chrome", () => {
    const r = buildLightTestReason("dom");
    expect(r).toMatch(/built-in browser pane \(mcp__Claude_Browser__\*\)/);
    expect(r).toMatch(/Claude-in-Chrome \(Edge\) only for logged-in external sites/);
    expect(r).toMatch(/Playwright\s+last/);
    expect(r).toMatch(/Never plain Chrome/);
    expect(r).toMatch(/read_console_messages/);
    expect(r).toMatch(/read_network_requests/);
  });

  test("runner: tells you to run the suite", () => {
    const r = buildLightTestReason("runner");
    expect(r).toMatch(/test suite/);
    expect(r).toMatch(/pytest/);
  });

  test("any: routes through the test-plan reference", () => {
    const r = buildLightTestReason("any");
    expect(r).toMatch(/deep-knowledge\/test-plan\.md/);
  });

  test("every kind documents the delegation rule, concept carve-out and one-block escape", () => {
    for (const kind of ["dom", "runner", "any"]) {
      const r = buildLightTestReason(kind);
      expect(r).toMatch(/delegation does NOT satisfy/);
      expect(r).toMatch(/docs\/concepts/);
      expect(r).toMatch(/yields/);
    }
  });

  test("every kind documents the explicit skip token", () => {
    for (const kind of ["dom", "runner", "any"]) {
      expect(buildLightTestReason(kind)).toMatch(/SKIP-VERIFICATION:/);
    }
  });

  test("escalated reason is louder; runner red reason names the failure", () => {
    expect(buildLightTestReason("runner", { escalated: true })).toMatch(/ESCALATED/);
    expect(buildLightTestReason("runner", { escalated: false })).not.toMatch(/ESCALATED/);
    const red = buildLightTestReason("runner", { red: true });
    expect(red).toMatch(/FAILED|red run/);
  });
});

// ---------------------------------------------------------------------------
// normalizeToolResponse — defensive field extraction
// ---------------------------------------------------------------------------

describe("normalizeToolResponse", () => {
  test("string response → text only", () => {
    const r = normalizeToolResponse("raw output");
    expect(r.text).toBe("raw output");
    expect(r.exitCode).toBe(null);
    expect(r.interrupted).toBe(false);
  });

  test("object with stdout/stderr → concatenated text", () => {
    const r = normalizeToolResponse({ stdout: "out", stderr: "err" });
    expect(r.text).toMatch(/out/);
    expect(r.text).toMatch(/err/);
  });

  test("content array of text blocks is flattened", () => {
    const r = normalizeToolResponse({ content: [{ type: "text", text: "hello" }] });
    expect(r.text).toMatch(/hello/);
  });

  test("numeric exit code is picked up from several field names", () => {
    expect(normalizeToolResponse({ exit_code: 0 }).exitCode).toBe(0);
    expect(normalizeToolResponse({ exitCode: 2 }).exitCode).toBe(2);
    expect(normalizeToolResponse({ code: 127 }).exitCode).toBe(127);
  });

  test("interrupted flag is surfaced", () => {
    expect(normalizeToolResponse({ interrupted: true }).interrupted).toBe(true);
  });

  test("null / undefined → empty, neutral", () => {
    for (const v of [null, undefined]) {
      const r = normalizeToolResponse(v);
      expect(r.text).toBe("");
      expect(r.exitCode).toBe(null);
      expect(r.interrupted).toBe(false);
    }
  });
});

// Consumer projects: [command, green output, red output]. An unrecognised
// runner kept the Stop gate blocking although the tests were green.
describe("test runners of other ecosystems", () => {
  const RUNS = [
    ["ng test --watch=false", "Chrome Headless: Executed 5 of 5 SUCCESS (0.1 secs / 0.02 secs)", "Chrome Headless: Executed 5 of 5 (1 FAILED) (0.1 secs)"],
    ["python3 -m unittest", "Ran 5 tests in 0.001s\n\nOK", "Ran 5 tests in 0.001s\n\nFAILED (failures=1)"],
    ["python3.12 -W error -m unittest discover", "Ran 5 tests in 0.001s\n\nOK", "Ran 5 tests in 0.001s\n\nFAILED (errors=1)"],
    ["python manage.py test", "Ran 5 tests in 0.001s\n\nOK", "FAILED (failures=2)"],
    ["cd build && ctest", "100% tests passed, 0 tests failed out of 5", "80% tests passed, 1 tests failed out of 5"],
    ["swift test", "Executed 5 tests, with 0 failures (0 unexpected) in 0.1 seconds", "Executed 5 tests, with 1 failure (0 unexpected) in 0.1 seconds"],
    ["flutter test", "00:02 +5: All tests passed!", "00:02 +4 -1: Some tests failed."],
    ["bun test", " 5 pass\n 0 fail\nRan 5 tests across 1 files. [12.00ms]", " 4 pass\n 1 fail\nRan 5 tests across 1 files."],
    ["mix test", "5 tests, 0 failures", "5 doctests, 3 tests, 1 failure"],
    ["bin/rails test", "5 runs, 5 assertions, 0 failures, 0 errors, 0 skips", "5 runs, 5 assertions, 0 failures, 1 errors, 0 skips"],
    ["tox", "  congratulations :) (2.00 seconds)", "  evaluation failed :( (2.00 seconds)"],
    ["npx cypress run", "All specs passed!", "✖  1 of 3 failed (33%)"],
    ["./gradlew clean :app:testDebugUnitTest", "BUILD SUCCESSFUL in 1s", "BUILD FAILED in 1s"],
    ["mvn -B clean verify", "[INFO] BUILD SUCCESS", "[INFO] BUILD FAILURE"],
    ["make -C lib test", "=== 5 passed in 0.1s ===", "=== 1 failed, 4 passed in 0.1s ==="],
    ["composer test", "OK (5 tests, 5 assertions)", "FAILURES!\nTests: 5, Assertions: 5, Failures: 1."],
    ["npm -w packages/api test", "Tests:       5 passed, 5 total", "Tests:       1 failed, 4 passed, 5 total"],
    ["pnpm --filter web run test:unit", "Tests  5 passed (5)", "Tests  1 failed | 4 passed (5)"],
    ["yarn workspace web test", "Tests  5 passed (5)", "Tests  1 failed | 4 passed (5)"],
    ["npx nx run web:test", "Tests  5 passed (5)", "Tests  1 failed | 4 passed (5)"],
  ];
  test.each(RUNS)("%s", (cmd, green, red) => {
    expect(isTestRunnerTool("Bash", cmd)).toBe(true);
    expect(testRunOutcome({ stdout: green, stderr: "" })).toBe("pass");
    expect(testRunOutcome({ stdout: red, stderr: "" })).toBe("fail");
    expect(testRunOutcome({ exit_code: 1, stdout: red })).toBe("fail");
  });

  test.each(["npm install test", "npm --silent install e2e", "npm run build", "make", "make testdata", 'git commit -m "just test it"',
    "cat tox.ini", "./gradlew testClasses", "mvn package && ls test", "rails server", "composer require test/x"])("%s is no test run", (cmd) => {
    expect(isTestRunnerTool("Bash", cmd)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// testRunOutcome — green-not-just-ran (Kern ②)
// ---------------------------------------------------------------------------

describe("testRunOutcome", () => {
  test("zero exit code is authoritative pass; non-zero is fail once the runner's own summary is in the output", () => {
    expect(testRunOutcome({ exit_code: 0 })).toBe("pass");
    expect(testRunOutcome({ exit_code: 1, stdout: "ℹ tests 9\nℹ pass 8\nℹ fail 1" })).toBe("fail");
    expect(testRunOutcome({ exitCode: 2, stdout: "Test Files  1 failed | 3 passed\nTests  2 failed | 40 passed" })).toBe("fail");
    expect(testRunOutcome({ exit_code: 1, stdout: "=== 1 failed, 3 passed in 0.4s ===" })).toBe("fail");
    expect(testRunOutcome({ exit_code: 1, stdout: "FAIL src/foo.test.ts" })).toBe("fail");
  });

  // #409: `python patch.py && npm run test:gate && git commit …` that dies in
  // patch.py exits 1 and never reaches the runner. The command string matched
  // TEST_RUNNER_RE, so the non-zero exit was read as a red RUN and the card
  // stamped TESTS ROT over a session whose every real run had passed.
  test("non-zero exit WITHOUT a runner summary is 'unknown' — a chain that died before the runner", () => {
    expect(testRunOutcome({ exit_code: 1 })).toBe("unknown");
    expect(testRunOutcome({ exit_code: 1, stdout: "", stderr: "Traceback (most recent call last):\n  File \"patch.py\", line 3\nKeyError: 'x'" })).toBe("unknown");
    expect(testRunOutcome({ exit_code: 127, stderr: "bash: pytest: command not found" })).toBe("unknown");
    expect(testRunOutcome({ exitCode: 2, stdout: "npm ERR! missing script: test:gate" })).toBe("unknown");
  });

  test("a runner that ran but exited non-zero for its own reasons still counts as a run", () => {
    // vitest: all tests green, exit 1 because of unhandled worker errors
    expect(testRunOutcome({ exit_code: 1, stdout: "Test Files  144 passed (144)\nTests  3554 passed (3554)\nErrors  2 errors" })).toBe("fail");
    // node:test summary with every runner family's anchored form
    for (const out of [
      "ℹ tests 3\nℹ pass 3",
      "ok 1 - a\nnot ok 2 - b\n1..2",
      "3 passing (12ms)\n1 failing",
      "ok  \tgithub.com/x/y\t0.012s",
      "--- FAIL: TestThing (0.00s)",
      "test result: FAILED. 1 passed; 1 failed",
      "Failed!  - Failed:     1, Passed:     4",
      "OK (12 tests, 30 assertions)",
      "5 examples, 1 failure",
    ]) {
      expect(testRunOutcome({ exit_code: 1, stdout: out })).toBe("fail");
    }
  });

  test("hasRunnerOutput recognises a runner summary and nothing else", () => {
    expect(hasRunnerOutput("ℹ tests 9\nℹ pass 9")).toBe(true);
    expect(hasRunnerOutput("Tests: 12 passed, 12 total")).toBe(true);
    expect(hasRunnerOutput("Traceback (most recent call last)")).toBe(false);
    expect(hasRunnerOutput("build done")).toBe(false);
    expect(hasRunnerOutput("")).toBe(false);
    expect(hasRunnerOutput(null)).toBe(false);
  });

  test("the maven/gradle/go-bare forms are case-sensitive: a build step's own words are no runner", () => {
    expect(hasRunnerOutput("Build failed")).toBe(false);
    expect(hasRunnerOutput("pass")).toBe(false);
    expect(hasRunnerOutput("[INFO] BUILD SUCCESS")).toBe(true);
    expect(hasRunnerOutput("FAIL")).toBe(true);
  });

  // Node's spec reporter prints counts AFTER the word ("ℹ fail 0") — without
  // an exit code in the response, the bare \bFAIL\b signal used to flag every
  // GREEN node --test run as red and the gate blocked on passing suites.
  test("node spec-reporter green summary (fail 0) is a pass without exit code", () => {
    const green = "ℹ tests 89\nℹ pass 89\nℹ fail 0\nℹ cancelled 0\nℹ skipped 0";
    expect(testRunOutcome({ output: green })).toBe("pass");
    expect(testRunOutcome({ output: "ℹ pass 20\nℹ failed 0" })).toBe("pass");
  });

  test("node spec-reporter real failures still count as fail", () => {
    expect(testRunOutcome({ output: "ℹ pass 88\nℹ fail 1\n✖ failing tests:" })).toBe("fail");
    expect(testRunOutcome({ output: "3 failed, 12 passed" })).toBe("fail");
  });

  test("interrupted run is a fail", () => {
    expect(testRunOutcome({ interrupted: true })).toBe("fail");
  });

  test("failure summaries in text are detected", () => {
    expect(testRunOutcome("Tests  2 failed | 5 passed")).toBe("fail");
    expect(testRunOutcome("=== 1 failed, 3 passed ===")).toBe("fail");
    expect(testRunOutcome("FAIL src/foo.test.ts")).toBe("fail");
    expect(testRunOutcome({ stdout: "  3 passing\n  1 failing" })).toBe("fail");
    expect(testRunOutcome("Tests: 1 failed, 2 total")).toBe("fail");
  });

  test("'0 failed' / all-passing output is a pass (no false fail)", () => {
    expect(testRunOutcome("Tests  0 failed | 7 passed")).toBe("pass");
    expect(testRunOutcome("Test Suites: 3 passed, 3 total\nTests: 12 passed")).toBe("pass");
    expect(testRunOutcome("ok 5 - everything works")).toBe("pass");
    expect(testRunOutcome("failures=0")).toBe("pass");
  });

  test("unparseable / empty output without an exit code is unknown — never a pass, never red (AUD-015)", () => {
    expect(testRunOutcome(null)).toBe("unknown");
    expect(testRunOutcome("")).toBe("unknown");
    expect(testRunOutcome({ stdout: "build done" })).toBe("unknown");
  });

  test("a runner that crashed before its summary is not a pass (AUD-015a)", () => {
    const vitestStartup = [
      " RUN  v3.2.4 C:/repo",
      "",
      "failed to load config from C:/repo/vitest.config.ts",
      "",
      "⎯⎯⎯⎯⎯⎯⎯ Startup Error ⎯⎯⎯⎯⎯⎯⎯⎯",
      "Error: Cannot find module 'vite-tsconfig-paths'",
      "    at Module._resolveFilename (node:internal/modules/cjs/loader:1225:15)",
    ].join("\n");
    expect(testRunOutcome({ stdout: vitestStartup })).not.toBe("pass");
    const tsc = "src/app.ts(3,7): error TS2322: Type 'string' is not assignable to type 'number'.";
    expect(testRunOutcome({ stdout: tsc })).not.toBe("pass");
  });

  test("'npm ERR! Test failed' without a runner summary → fail (AUD-015a)", () => {
    expect(testRunOutcome({ stderr: "npm ERR! Test failed.  See above for more details." })).toBe("fail");
    expect(testRunOutcome({ stderr: "npm error Lifecycle script `test` failed with error:\nnpm error code 1" })).toBe("fail");
  });

  test("a logged '1 failed attempt' inside a green run stays a pass (AUD-015b)", () => {
    const vitest = [
      " ✓ src/retry.test.ts (3 tests) 12ms",
      "stdout | src/retry.test.ts > retries once",
      "retry: 1 failed attempt",
      "",
      " Test Files  1 passed (1)",
      "      Tests  3 passed (3)",
    ].join("\n");
    expect(testRunOutcome({ stdout: vitest })).toBe("pass");
    // Even outside a stdout | block, a summary line decides, not a log line.
    const inline = "retry: 1 failed attempt\n  3 passing (12ms)";
    expect(testRunOutcome({ stdout: inline })).toBe("pass");
    // …while a red summary beside it is still red.
    expect(testRunOutcome({ stdout: "retry: 1 failed attempt\n      Tests  1 failed | 2 passed (3)" })).toBe("fail");
  });

  test("zero exit code wins even if text mentions a failure", () => {
    expect(testRunOutcome({ exit_code: 0, stdout: "note: a flaky thing FAILED earlier" })).toBe("pass");
  });
});

// ---------------------------------------------------------------------------
// testRunOutcome — the runner's summary decides, not a test title
// ---------------------------------------------------------------------------

// The Bash PostToolUse tool_response carries no exit code, so the text decides.
// The case-insensitive \bFAIL\b signal used to match the lowercase word in a
// PASSING test's title ("✓ … must not fail") and the gate reported a green
// vitest run (2 files / 57 tests passed) as "A test ran this session but FAILED".
describe("testRunOutcome — summary decides (Bash response, no exit code)", () => {
  const bash = (stdout) => ({ stdout, stderr: "", interrupted: false, isImage: false });
  const ESC = "\x1b";

  const greenVitest = [
    " ✓ plugins/devops/hooks/stop/stop.flow.guard.test.js (31 tests) 812ms",
    "   ✓ R2 Q10: a defensive `done` without an active contract must not fail > keeps the card gate  412ms",
    " ✓ plugins/devops/hooks/lib/card-guard.test.js (26 tests) 40ms",
    "",
    " Test Files  2 passed (2)",
    "      Tests  57 passed (57)",
  ].join("\n");

  test("green vitest run whose passing test title says 'must not fail' → pass", () => {
    expect(testRunOutcome(bash(greenVitest))).toBe("pass");
  });

  test("the same run as vitest really prints it, in colour → pass", () => {
    const coloured = [
      ` ${ESC}[32m✓${ESC}[39m plugins/devops/hooks/lib/card-guard.test.js ${ESC}[2m(${ESC}[22m${ESC}[2m57 tests${ESC}[22m${ESC}[2m)${ESC}[22m`,
      `   ${ESC}[33m${ESC}[2m✓${ESC}[22m${ESC}[39m degraded inputs must not fail open${ESC}[2m > ${ESC}[22mconfig is not JSON ${ESC}[33m 1694${ESC}[2mms${ESC}[22m${ESC}[39m`,
      "",
      `${ESC}[2m Test Files ${ESC}[22m ${ESC}[1m${ESC}[32m2 passed${ESC}[39m${ESC}[22m${ESC}[90m (2)${ESC}[39m`,
      `${ESC}[2m      Tests ${ESC}[22m ${ESC}[1m${ESC}[32m57 passed${ESC}[39m${ESC}[22m${ESC}[90m (57)${ESC}[39m`,
    ].join("\n");
    expect(testRunOutcome(bash(coloured))).toBe("pass");
    expect(hasRunnerOutput(coloured)).toBe(true);
  });

  // 2026-09-26: `npm test -- plugins/devops/mcp-server | tail` ended "Tests 794
  // passed (794)" and still reddened the session — vitest had listed a slow
  // passing card test whose title carries the ✗ glyph.
  test("a ✗ glyph in a passing test title does not redden a green summary", () => {
    const tail = [
      `   ${ESC}[33m${ESC}[2m✓${ESC}[22m${ESC}[39m card > '2 rot' is ✗ 2 Tests rot and routes to the ⚠ heading ${ESC}[33m 7392${ESC}[2mms${ESC}[22m${ESC}[39m`,
      "",
      " Test Files  36 passed (36)",
      "      Tests  794 passed (794)",
    ].join("\n");
    expect(testRunOutcome(bash(tail))).toBe("pass");
    expect(testRunOutcome(bash(tail.replace(" Test Files  36 passed (36)\n      Tests  794 passed (794)",
      " Test Files  1 failed | 35 passed (36)\n      Tests  1 failed | 793 passed (794)")))).toBe("fail");
  });

  test("a non-zero failure count in the summary → fail", () => {
    expect(testRunOutcome(bash(" Test Files  1 failed | 1 passed (2)\n      Tests  1 failed | 56 passed (57)"))).toBe("fail");
    expect(testRunOutcome(bash("Tests  1 failed | 56 passed"))).toBe("fail");
    // In colour the count sits right after an escape code: "[31m1 failed".
    expect(testRunOutcome(bash(`${ESC}[2m      Tests ${ESC}[22m ${ESC}[1m${ESC}[31m1 failed${ESC}[39m${ESC}[22m${ESC}[2m | ${ESC}[22m${ESC}[1m${ESC}[32m56 passed${ESC}[39m`))).toBe("fail");
  });

  test("a runner's capital FAIL line → fail", () => {
    expect(testRunOutcome(bash("FAIL plugins/x.test.js"))).toBe("fail");
    expect(testRunOutcome(bash(` ${ESC}[41m${ESC}[1m FAIL ${ESC}[22m${ESC}[49m plugins/x.test.js > suite > case`))).toBe("fail");
    // A file that failed to load: every collected test passed, the file did not.
    expect(testRunOutcome(bash(" FAIL  src/x.test.js [ src/x.test.js ]\n\n Test Files  1 failed | 1 passed (2)\n      Tests  57 passed (57)"))).toBe("fail");
  });

  test("node:test spec summary 'ℹ fail 0' → pass", () => {
    expect(testRunOutcome(bash("✔ must not fail (1.2ms)\nℹ tests 3\nℹ pass 3\nℹ fail 0\nℹ cancelled 0\nℹ skipped 0"))).toBe("pass");
  });

  test("a failure count anywhere beats a green summary elsewhere", () => {
    // cargo prints one summary per test binary; the old global "0 failed"
    // excuse let the first green line hide the second red one.
    expect(testRunOutcome(bash("test result: ok. 10 passed; 0 failed; 0 ignored\n\ntest result: FAILED. 5 passed; 1 failed; 0 ignored"))).toBe("fail");
  });

  test("with a green summary, loose signals in titles or logs do not redden", () => {
    expect(testRunOutcome(bash("stderr | x.test.js > rejects bad input\nAssertionError [ERR_ASSERTION]: expected\n\n Test Files  1 passed (1)\n      Tests  4 passed (4)"))).toBe("pass");
    expect(testRunOutcome(bash(" ✓ prints FAIL when the build breaks\n\n Tests  3 passed (3)"))).toBe("pass");
    expect(testRunOutcome(bash("  suite\n    √ does not fail\n\n  1 passing (4ms)"))).toBe("pass");
  });

  test("without a summary, loose signals still redden", () => {
    expect(testRunOutcome(bash("✗ smoke check"))).toBe("fail");
    expect(testRunOutcome(bash("AssertionError [ERR_ASSERTION]: expected 1 to equal 2"))).toBe("fail");
  });

  test("unittest: failures=N is red, expected failures are not", () => {
    expect(testRunOutcome(bash("Ran 5 tests in 0.1s\n\nFAILED (failures=1)"))).toBe("fail");
    expect(testRunOutcome(bash("[py] FAILED (failures=2, errors=1)"))).toBe("fail");
    expect(testRunOutcome(bash("Ran 5 tests in 0.1s\n\nOK (expected failures=1)"))).toBe("pass");
  });

  test("a non-zero exit whose text only says 'fail' in prose stays unknown (#409)", () => {
    expect(testRunOutcome({ exit_code: 1, stderr: "patch.py: hunk 2 did not apply, the build will fail" })).toBe("unknown");
  });
});

// ---------------------------------------------------------------------------
// testRunOutcome — every runner TEST_RUNNER_RE accepts reads its own verdict
// ---------------------------------------------------------------------------

// R1: after AUD-015 a Bash response without a recognised verdict reads
// 'unknown'. A passing `go test` / `mvn test` / `gradle test` / unittest /
// dotnet run printed no verdict the patterns knew, so the V&V gate blocked a
// green run. One real passing and one real failing sample per runner family.
describe("testRunOutcome — each runner family's own summary decides (R1)", () => {
  const bash = (stdout) => ({ stdout, stderr: "", interrupted: false, isImage: false });
  const cases = [
    ["go test", "pass", "ok  \texample.com/pkg\t0.012s"],
    ["go test (cached)", "pass", "ok  \texample.com/pkg\t(cached)"],
    ["go test -v", "pass", "=== RUN   TestAdd\n--- PASS: TestAdd (0.00s)\nPASS\nok  \texample.com/pkg\t0.010s"],
    ["go test -v, a passing test named for failure", "pass", "=== RUN   TestNoFailOnEmpty\n--- PASS: TestNoFailOnEmpty (0.00s)\nPASS"],
    ["go test", "fail", "--- FAIL: TestAdd (0.00s)\n    add_test.go:9: got 3, want 4\nFAIL\nFAIL\texample.com/pkg\t0.011s\nFAIL"],
    ["go test (build failure)", "fail", "# example.com/pkg\n./add.go:3:1: syntax error\nFAIL\texample.com/pkg [build failed]"],
    ["mvn test", "pass", "[INFO] Results:\n[INFO] \n[INFO] Tests run: 5, Failures: 0, Errors: 0, Skipped: 0\n[INFO] \n[INFO] ------------------------------------------------------------------------\n[INFO] BUILD SUCCESS"],
    ["mvn test", "fail", "[ERROR] Tests run: 5, Failures: 1, Errors: 0, Skipped: 0, Time elapsed: 0.05 s <<< FAILURE! -- in com.x.AppTest\n[ERROR] Tests run: 5, Failures: 1, Errors: 0, Skipped: 0\n[INFO] BUILD FAILURE"],
    ["mvn test (errors only)", "fail", "[ERROR] Tests run: 3, Failures: 0, Errors: 1, Skipped: 0"],
    ["gradle test", "pass", "> Task :test\n\nBUILD SUCCESSFUL in 3s\n4 actionable tasks: 2 executed, 2 up-to-date"],
    ["gradle test", "fail", "> Task :test FAILED\n\nAppTest > adds() FAILED\n    org.opentest4j.AssertionFailedError at AppTest.java:9\n\n5 tests completed, 1 failed\n\nFAILURE: Build failed with an exception.\n\nBUILD FAILED in 4s"],
    ["gradle test (count only)", "fail", "5 tests completed, 1 failed"],
    ["python -m unittest (bare OK)", "pass", "......\n----------------------------------------------------------------------\nRan 6 tests in 0.010s\n\nOK"],
    ["python -m unittest (OK skipped)", "pass", "..s\n----------------------------------------------------------------------\nRan 3 tests in 0.001s\n\nOK (skipped=1)"],
    ["python -m unittest", "fail", "F.\n======================================================================\nFAIL: test_add (test_x.T.test_add)\n----------------------------------------------------------------------\nRan 2 tests in 0.001s\n\nFAILED (failures=1)"],
    ["dotnet test (.NET 8+)", "pass", "Restore complete (0.4s)\n  App.Tests test succeeded (1.2s)\n\nTest summary: total: 3, failed: 0, succeeded: 3, skipped: 0, duration: 1.1s\nBuild succeeded in 3.0s"],
    ["dotnet test (.NET 8+)", "fail", "Test summary: total: 3, failed: 1, succeeded: 2, skipped: 0, duration: 1.1s\nBuild failed with 1 error(s) in 3.0s"],
    ["dotnet test (legacy)", "pass", "Passed!  - Failed:     0, Passed:     3, Skipped:     0, Total:     3, Duration: 45 ms - App.Tests.dll (net6.0)"],
    ["dotnet test (legacy)", "fail", "Failed!  - Failed:     1, Passed:     2, Skipped:     0, Total:     3, Duration: 45 ms - App.Tests.dll (net6.0)"],
    ["cargo test", "pass", "running 3 tests\ntest tests::a ... ok\ntest tests::b ... ok\ntest tests::c ... ok\n\ntest result: ok. 3 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s"],
    ["cargo test", "fail", "running 3 tests\ntest tests::a ... FAILED\n\nfailures:\n    tests::a\n\ntest result: FAILED. 2 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out"],
    ["vitest", "pass", " ✓ src/a.test.ts (3 tests) 4ms\n\n Test Files  1 passed (1)\n      Tests  3 passed (3)"],
    ["vitest", "fail", " FAIL  src/a.test.ts > adds\n\n Test Files  1 failed (1)\n      Tests  1 failed | 2 passed (3)"],
    ["jest", "pass", "PASS src/a.test.js\nTest Suites: 1 passed, 1 total\nTests:       3 passed, 3 total"],
    ["jest", "fail", "FAIL src/a.test.js\nTest Suites: 1 failed, 1 total\nTests:       1 failed, 2 passed, 3 total"],
    ["mocha", "pass", "  suite\n    ✔ adds\n\n  1 passing (4ms)"],
    ["mocha", "fail", "  suite\n    1) adds\n\n  0 passing (4ms)\n  1 failing"],
    ["pytest", "pass", "============================= 3 passed in 0.02s =============================="],
    ["pytest", "fail", "FAILED test_x.py::test_add - assert 3 == 4\n========================= 1 failed, 2 passed in 0.03s ========================="],
    ["node:test", "pass", "✔ adds (0.5ms)\nℹ tests 1\nℹ pass 1\nℹ fail 0"],
    ["node:test", "fail", "✖ adds (0.5ms)\nℹ tests 1\nℹ pass 0\nℹ fail 1"],
  ];
  test.each(cases)("%s → %s", (_runner, expected, out) => {
    expect(testRunOutcome(bash(out))).toBe(expected);
  });

  test("the AUD-015 rules still hold", () => {
    // A runner that printed nothing of its own stays unknown.
    expect(testRunOutcome(bash(""))).toBe("unknown");
    expect(testRunOutcome(bash("build done"))).toBe("unknown");
    // A logged failure count inside a console block never decides.
    expect(testRunOutcome(bash("stdout | a.test.ts > x\nFailures: 2\n\nRan 3 tests in 0.1s\n\nOK"))).toBe("pass");
    // A logged `Failures: 1` beside a green summary line does not redden it.
    expect(testRunOutcome(bash("retry log Failures: 1\n[INFO] Tests run: 5, Failures: 0, Errors: 0, Skipped: 0\n[INFO] BUILD SUCCESS"))).toBe("pass");
  });
});

// ---------------------------------------------------------------------------
// hasSkipJustification — explicit skip token
// ---------------------------------------------------------------------------

describe("hasSkipJustification", () => {
  test("token with a reason is honored", () => {
    expect(hasSkipJustification("SKIP-VERIFICATION: no startable surface here")).toBe(true);
    expect(hasSkipJustification("...\nskip verification: pure docs change\n...")).toBe(true);
  });

  test("token without a reason does NOT count", () => {
    expect(hasSkipJustification("SKIP-VERIFICATION:")).toBe(false);
  });

  test("incidental mention does NOT count", () => {
    expect(hasSkipJustification("I will not skip-verification this time")).toBe(false);
    expect(hasSkipJustification("let me run the tests")).toBe(false);
  });

  test("empty / missing → false", () => {
    expect(hasSkipJustification("")).toBe(false);
    expect(hasSkipJustification(null)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// decideLightTest — escalation & explicit skip
// ---------------------------------------------------------------------------

describe("decideLightTest — escalation", () => {
  test("BLOCK_CAP is 2", () => {
    expect(BLOCK_CAP).toBe(2);
  });

  test("first owed stop → block + incrementBlock", () => {
    const d = decideLightTest({ pending: true, verified: false, stopHookActive: false, kind: "runner", blockCount: 0 });
    expect(d.action).toBe("block");
    expect(d.incrementBlock).toBe(true);
    expect(d.resetFlags).toBe(false);
  });

  test("second owed stop (blockCount 1) → block again, escalated reason", () => {
    const d = decideLightTest({ pending: true, verified: false, stopHookActive: true, kind: "runner", blockCount: 1 });
    expect(d.action).toBe("block");
    expect(d.incrementBlock).toBe(true);
    expect(d.reason).toMatch(/ESCALATED/);
  });

  test("cap reached (blockCount >= CAP) → yield, mark skipped, never wedge", () => {
    const d = decideLightTest({ pending: true, verified: false, stopHookActive: true, kind: "runner", blockCount: 2 });
    expect(d.action).toBe("pass");
    expect(d.resetFlags).toBe(true);
    expect(d.markSkipped).toBe(true);
  });

  test("explicit skip token yields early + marks skipped", () => {
    const d = decideLightTest({ pending: true, verified: false, stopHookActive: false, kind: "runner", blockCount: 0, skipJustified: true });
    expect(d.action).toBe("pass");
    expect(d.markSkipped).toBe(true);
  });

  test("safety net: stop active but counter never advanced → yield (legacy one-block)", () => {
    const d = decideLightTest({ pending: true, verified: false, stopHookActive: true, kind: "runner", blockCount: 0 });
    expect(d.action).toBe("pass");
    expect(d.resetFlags).toBe(true);
    expect(d.markSkipped).toBe(true);
  });

  test("red run still owes verification (red is not verified)", () => {
    const d = decideLightTest({ pending: true, verified: false, red: true, stopHookActive: false, kind: "runner", blockCount: 0 });
    expect(d.action).toBe("block");
    expect(d.reason).toMatch(/FAILED|red run/);
  });

  test("verified green → pass even with a stale red flag absent", () => {
    const d = decideLightTest({ pending: true, verified: true, stopHookActive: false, kind: "runner", blockCount: 1 });
    expect(d.action).toBe("pass");
    expect(d.resetFlags).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Hybrid projects — a DOM profile with a non-DOM backend (#gate-misclassify)
// ---------------------------------------------------------------------------

describe("classifyProfile — explicit class field", () => {
  test("an explicit class overrides the name heuristic", () => {
    expect(classifyProfile({ profile: "electron-ow", class: "any" })).toBe("any");
    expect(classifyProfile({ profile: "electron-ow", class: "runner" })).toBe("runner");
    expect(classifyProfile({ profile: "cli-node", class: "dom" })).toBe("dom");
  });

  test("an invalid or missing class falls back to the name heuristic", () => {
    expect(classifyProfile({ profile: "electron-ow", class: "bogus" })).toBe("dom");
    expect(classifyProfile({ profile: "electron-ow" })).toBe("dom");
    expect(classifyProfile({ profile: "cli-node" })).toBe("runner");
    expect(classifyProfile({})).toBe("any");
  });

  test("plain string input keeps working", () => {
    expect(classifyProfile("electron-ow")).toBe("dom");
    expect(classifyProfile("cli-node")).toBe("runner");
    expect(classifyProfile("")).toBe("any");
  });
});

describe("resolveVerificationKind", () => {
  test("non-code changes owe nothing", () => {
    expect(resolveVerificationKind("dom", "README.md")).toBe(null);
    expect(resolveVerificationKind("runner", "docs/guide.md")).toBe(null);
    expect(resolveVerificationKind("dom", "src/App.test.tsx")).toBe(null);
  });

  test("under a DOM profile a renderer file owes a browser check", () => {
    expect(resolveVerificationKind("dom", "src/components/Nav.tsx")).toBe("dom");
    expect(resolveVerificationKind("dom", "renderer/main.ts")).toBe("dom");
  });

  // The regression this whole change is about: a backend file under a DOM
  // profile used to owe a browser check that no view could ever satisfy.
  test("under a DOM profile a backend file owes a test run, not a browser check", () => {
    expect(resolveVerificationKind("dom", "scripts/build.js")).toBe("runner");
    expect(resolveVerificationKind("dom", "mcp-server/index.js")).toBe("runner");
  });

  test("explicit dom_paths override the heuristic for monorepo layouts", () => {
    const domPaths = domPathsFromProfile({ dom_paths: ["modules/*/ui-angular/**"] });
    const kind = (p) => resolveVerificationKind("dom", p, { domPaths });

    // Backend module that merely contains a generic `src/` segment.
    expect(kind("modules/core/src/core/overlay-manager.js")).toBe("runner");
    expect(kind("modules/shared/ipc.js")).toBe("runner");
    // The real renderer surface still demands a browser check.
    expect(kind("modules/desktop/ui-angular/src/app/app.component.ts")).toBe("dom");
  });

  test("runner and any profiles are unaffected by dom_paths", () => {
    const domPaths = domPathsFromProfile({ dom_paths: ["ui/**"] });
    expect(resolveVerificationKind("runner", "ui/index.ts", { domPaths })).toBe("runner");
    expect(resolveVerificationKind("any", "ui/index.ts", { domPaths })).toBe("any");
  });

  test("carve-outs still win over everything", () => {
    const carveOuts = compileCarveOuts(["ideas"]);
    expect(resolveVerificationKind("dom", "ideas/sketch.html", { carveOuts })).toBe(null);
  });
});

describe("needsLightVerification stays consistent with resolveVerificationKind", () => {
  test("boolean wrapper matches the kind result", () => {
    expect(needsLightVerification("dom", "src/App.tsx")).toBe(true);
    expect(needsLightVerification("dom", "README.md")).toBe(false);
    // Backend under a DOM profile now DOES owe verification (as a test run),
    // where the old surface-scoped boolean returned false.
    expect(needsLightVerification("dom", "scripts/build.js")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Background runs — a launch report is no run
// ---------------------------------------------------------------------------

// A test command started with run_in_background returned the empty launch
// report { stdout: "", …, backgroundTaskId }; normalizeToolResponse fell back
// to its JSON, no failure signal matched, and the gate recorded a PASS for a
// run that had not produced a single result yet.
describe("testRunOutcome — a background launch verifies nothing", () => {
  const LAUNCH = { stdout: "", stderr: "", interrupted: false, isImage: false, backgroundTaskId: "b68oycrr6" };

  test("run_in_background launch → unknown", () => {
    expect(testRunOutcome(LAUNCH)).toBe("unknown");
  });

  test("a run moved to the background at its timeout (#530) → unknown, whatever it printed so far", () => {
    const moved = { stdout: " ✓ a.test.js (3 tests) 12ms", stderr: "", interrupted: false, backgroundTaskId: "bad36w5pu", timedOutAfterMs: 120000 };
    expect(testRunOutcome(moved)).toBe("unknown");
  });

  test("the launch sentence as a plain-string response → unknown", () => {
    expect(testRunOutcome("Command running in background with ID: b123abc. Output is being written to: x.output")).toBe("unknown");
  });

  test("a foreground green run still passes", () => {
    expect(testRunOutcome({ stdout: " Test Files  1 passed (1)\n      Tests  3 passed (3)", stderr: "", interrupted: false, isImage: false })).toBe("pass");
  });
});

describe("backgroundRunOutcome — the result of a background run", () => {
  const done = (code) => ({ status: "completed", summary: `Background command "Run the suite" completed (exit code ${code})` });
  const failed = (code) => ({ status: "failed", summary: `Background command "Run the suite" failed with exit code ${code}` });
  const GREEN = " Test Files  2 passed (2)\n      Tests  57 passed (57)";
  const RED = " Test Files  1 failed | 1 passed (2)\n      Tests  1 failed | 56 passed (57)";

  test("exit 0 with a green summary → pass", () => {
    expect(backgroundRunOutcome(done(0), GREEN)).toBe("pass");
  });

  test("exit 0 with no output to read → pass", () => {
    expect(backgroundRunOutcome(done(0), "")).toBe("pass");
  });

  test("exit 0 but a red summary (`npm test | tail` hides the exit code) → fail", () => {
    expect(backgroundRunOutcome(done(0), RED)).toBe("fail");
  });

  test("non-zero exit with the runner's summary → fail", () => {
    expect(backgroundRunOutcome(failed(1), RED)).toBe("fail");
  });

  test("non-zero exit without a runner summary → unknown (#409: died before the runner)", () => {
    expect(backgroundRunOutcome(failed(1), "Traceback (most recent call last):\nKeyError: 'x'")).toBe("unknown");
    expect(backgroundRunOutcome(failed(127), "")).toBe("unknown");
  });

  test("a killed or stopped task produced no result → unknown", () => {
    expect(backgroundRunOutcome({ status: "killed", summary: 'Task "Run the suite" was stopped by the user' }, GREEN)).toBe("unknown");
    expect(backgroundRunOutcome({ status: "stopped", summary: "Background shell command didn't finish before the previous session ended" }, GREEN)).toBe("unknown");
    expect(backgroundRunOutcome(null, GREEN)).toBe("unknown");
  });
});

describe("settleBackgroundRuns / light-bgrun records", () => {
  const NOW = 1_800_000_000_000;
  const end = { status: "completed", summary: 'Background command "t" completed (exit code 0)', outputFile: "C:\\Temp\\tasks\\b1.output" };

  test("a run whose notification arrived settles from its output file", () => {
    const read = [];
    const { outcomes, running } = settleBackgroundRuns(
      [{ id: "b1", at: NOW - 1000 }],
      new Map([["b1", end]]),
      (file) => { read.push(file); return " Tests  4 passed (4)"; },
      NOW,
    );
    expect(outcomes).toEqual(["pass"]);
    expect(running).toEqual([]);
    expect(read).toEqual(["C:\\Temp\\tasks\\b1.output"]);
  });

  test("a run without a notification is still running — until BG_RUN_MAX_MS, then dropped unverified", () => {
    const runs = [{ id: "fresh", at: NOW - 60_000 }, { id: "stale", at: NOW - BG_RUN_MAX_MS - 1 }];
    const { outcomes, running } = settleBackgroundRuns(runs, new Map(), () => "", NOW);
    expect(outcomes).toEqual([]);
    expect(running).toEqual([{ id: "fresh", at: NOW - 60_000 }]);
  });

  test("records round-trip; a malformed line is dropped", () => {
    const runs = [{ id: "b68oycrr6", at: 1 }, { id: "bad36w5pu", at: 2 }];
    expect(parseBackgroundRuns(formatBackgroundRuns(runs))).toEqual(runs);
    expect(parseBackgroundRuns("b1 5\r\nnot a record\n\nb2 x\nb3 7")).toEqual([{ id: "b1", at: 5 }, { id: "b3", at: 7 }]);
    expect(parseBackgroundRuns(undefined)).toEqual([]);
  });
});

describe("decideLightTest — a background run still in flight", () => {
  const owed = { pending: true, verified: false, stopHookActive: false, kind: "runner", blockCount: 0 };

  test("owed + in flight → no block, flags kept, nothing counted", () => {
    const d = decideLightTest({ ...owed, inFlight: true });
    expect(d.action).toBe("pass");
    expect(d.resetFlags).toBe(false);
    expect(d.incrementBlock).toBeUndefined();
    expect(d.markSkipped).toBeUndefined();
  });

  test("an earlier red run does not block while a rerun is in flight", () => {
    expect(decideLightTest({ ...owed, red: true, inFlight: true }).action).toBe("pass");
  });

  test("nothing owed → reset as before, in flight or not", () => {
    expect(decideLightTest({ ...owed, verified: true, inFlight: true }).resetFlags).toBe(true);
  });

  test("owed and nothing in flight → blocks as before", () => {
    expect(decideLightTest({ ...owed, inFlight: false }).action).toBe("block");
  });
});

// #612 — a deliberate skip is a card field, not prose below the card.
describe("card-recorded verification skip (#612)", () => {
  test("cardSkipReason reads only a skipped: true with a non-empty reason", () => {
    expect(cardSkipReason({ verification: { skipped: true, reason: "  no surface  " } })).toBe("no surface");
    expect(cardSkipReason({ verification: { skipped: true } })).toBe("");
    expect(cardSkipReason({ verification: { skipped: false, reason: "x" } })).toBe("");
    expect(cardSkipReason({})).toBe("");
    expect(cardSkipReason(null)).toBe("");
  });

  test("the pre-gate reason names the check per kind and the card field", () => {
    expect(buildCardVerificationReason("dom")).toMatch(/browser check of the changed view/);
    expect(buildCardVerificationReason("runner")).toMatch(/passing test run/);
    expect(buildCardVerificationReason("any")).toMatch(/verification: \{ skipped: true, reason/);
    expect(buildCardVerificationReason("runner", { red: true })).toMatch(/FAILED/);
  });

  test("exempt variants and the flag name are fixed", () => {
    expect([...VERIFICATION_EXEMPT_VARIANTS].sort()).toEqual(["aborted", "analysis", "fallback", "paused", "test-minimal"]);
    expect(LIGHT_SKIPPED_FLAG).toBe("dotclaude-devops-light-skipped");
  });

  test("the Stop block text points to the card field before the prose token", () => {
    const reason = buildLightTestReason("runner");
    expect(reason).toMatch(/verification: \{ skipped: true, reason/);
    expect(reason).toMatch(/never write the reason as prose below the/);
    expect(reason.indexOf("verification: {")).toBeLessThan(reason.indexOf("SKIP-VERIFICATION:"));
  });
});
