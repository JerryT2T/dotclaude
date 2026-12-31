import { describe, test, expect, afterEach, vi } from "vitest";
import { execFileSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import vm from "vm";
import { validateStep, upsertEnv, leanSource, gitStatusOf, isInsideGitWorkTree } from "./web-guide.js";

const CLI = path.join(__dirname, "web-guide.js");

// `store`'s path-containment guard requires targets under process.cwd(), so
// test fixtures live inside node_modules/ (already gitignored, so `store`'s
// git-tracked/ignored checks stay quiet) rather than os.tmpdir().
// In a git worktree node_modules is often a symlink to the main checkout: then
// the fixtures lie there, so the CLI has to start there, too.
const MODULES = path.join(process.cwd(), "node_modules");
fs.mkdirSync(MODULES, { recursive: true });
const ROOT = path.dirname(fs.realpathSync(MODULES));
const TMP_ROOT = path.join(ROOT, "node_modules", ".web-guide-test-tmp");
fs.mkdirSync(TMP_ROOT, { recursive: true });
const tmpDirs = [];
function makeTmpDir() {
  const dir = fs.mkdtempSync(path.join(TMP_ROOT, "web-guide-test-"));
  // The guide marker lives under projectRoot(cwd); anchor it inside the tmp dir.
  fs.mkdirSync(path.join(dir, ".git"));
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tmpDirs.length) {
    fs.rmSync(tmpDirs.pop(), { recursive: true, force: true });
  }
});

function run(args, { input, cwd = ROOT, env } = {}) {
  try {
    const stdout = execFileSync("node", [CLI, ...args], {
      input: input ?? "",
      encoding: "utf8",
      cwd,
      env: { ...process.env, ...env },
    });
    return { code: 0, stdout, stderr: "" };
  } catch (err) {
    return {
      code: err.status ?? 1,
      stdout: err.stdout ?? "",
      stderr: err.stderr ?? "",
    };
  }
}

const validStep = () => ({
  id: "3",
  index: 3,
  total: 6,
  title: "Token benennen",
  text: "Gib im Feld **Note** den Namen `web-guide-test` ein.",
});

// ---------------------------------------------------------------------------
// validateStep
// ---------------------------------------------------------------------------

describe("validateStep — happy path", () => {
  test("minimal valid step has no errors", () => {
    expect(validateStep(validStep())).toEqual([]);
  });

  test("full step with input and done has no errors", () => {
    const step = {
      ...validStep(),
      input: {
        type: "choice",
        name: "token_name",
        label: "Wie heißt der Token?",
        placeholder: "web-guide-test",
        options: ["a", "b"],
        required: true,
      },
      done: true,
    };
    expect(validateStep(step)).toEqual([]);
  });

  test("confirm input without options is valid", () => {
    const step = { ...validStep(), input: { type: "confirm", name: "ack", label: "OK?" } };
    expect(validateStep(step)).toEqual([]);
  });
});

describe("validateStep — top-level rules", () => {
  test("non-object step is invalid", () => {
    expect(validateStep(null).length).toBeGreaterThan(0);
    expect(validateStep("nope").length).toBeGreaterThan(0);
  });

  test("unknown top-level key is rejected (typo guard)", () => {
    const errors = validateStep({ ...validStep(), tittle: "x" });
    expect(errors.some((e) => e.includes("tittle"))).toBe(true);
  });

  test("empty id is rejected", () => {
    expect(validateStep({ ...validStep(), id: "" }).length).toBeGreaterThan(0);
  });

  test("index must be integer >= 1", () => {
    expect(validateStep({ ...validStep(), index: 0 }).length).toBeGreaterThan(0);
    expect(validateStep({ ...validStep(), index: 1.5 }).length).toBeGreaterThan(0);
  });

  test("total must be >= index", () => {
    expect(validateStep({ ...validStep(), index: 5, total: 4 }).length).toBeGreaterThan(0);
  });

  test("title must be 1-40 chars", () => {
    expect(validateStep({ ...validStep(), title: "" }).length).toBeGreaterThan(0);
    expect(validateStep({ ...validStep(), title: "x".repeat(41) }).length).toBeGreaterThan(0);
    expect(validateStep({ ...validStep(), title: "x".repeat(40) })).toEqual([]);
  });

  test("text must be non-empty", () => {
    expect(validateStep({ ...validStep(), text: "" }).length).toBeGreaterThan(0);
  });

  test("text must not contain < or >", () => {
    expect(validateStep({ ...validStep(), text: "click <b>here</b>" }).length).toBeGreaterThan(0);
    expect(validateStep({ ...validStep(), text: "a > b" }).length).toBeGreaterThan(0);
  });

  test("done must be boolean when present", () => {
    expect(validateStep({ ...validStep(), done: "true" }).length).toBeGreaterThan(0);
  });
});

describe("validateStep — input rules", () => {
  const base = (over = {}) => ({
    ...validStep(),
    input: { type: "text", name: "token_name", label: "Name", ...over },
  });

  test("unknown input type is rejected", () => {
    expect(validateStep(base({ type: "number" })).length).toBeGreaterThan(0);
  });

  test("name must match ^[a-z][a-z0-9_]{0,39}$", () => {
    expect(validateStep(base({ name: "Token" })).length).toBeGreaterThan(0);
    expect(validateStep(base({ name: "1token" })).length).toBeGreaterThan(0);
    expect(validateStep(base({ name: "token-name" })).length).toBeGreaterThan(0);
    expect(validateStep(base({ name: "token_name" }))).toEqual([]);
  });

  test("label required", () => {
    expect(validateStep(base({ label: "" })).length).toBeGreaterThan(0);
  });

  test("choice requires non-empty options", () => {
    expect(validateStep(base({ type: "choice", options: [] })).length).toBeGreaterThan(0);
    expect(validateStep(base({ type: "choice" })).length).toBeGreaterThan(0);
    expect(validateStep(base({ type: "choice", options: ["a"] }))).toEqual([]);
  });

  test("non-choice type must not carry non-empty options", () => {
    expect(validateStep(base({ type: "text", options: ["a"] })).length).toBeGreaterThan(0);
  });

  test("unknown input key is rejected", () => {
    expect(validateStep(base({ minLength: 3 })).length).toBeGreaterThan(0);
  });

  test("required must be boolean when present", () => {
    expect(validateStep(base({ required: "yes" })).length).toBeGreaterThan(0);
  });
});

// #514: location / copy / checklist
describe("validateStep — location rules", () => {
  test("accepts a short location string", () => {
    expect(validateStep({ ...validStep(), location: "Account API tokens → Create Token" })).toEqual([]);
  });

  test("rejects an empty or over-long location", () => {
    expect(validateStep({ ...validStep(), location: "" }).length).toBeGreaterThan(0);
    expect(validateStep({ ...validStep(), location: "x".repeat(81) }).length).toBeGreaterThan(0);
  });

  test("rejects HTML in location", () => {
    expect(validateStep({ ...validStep(), location: "<b>x</b>" }).length).toBeGreaterThan(0);
  });
});

// Claude's answer to a `comment` event, shown above the step.
describe("validateStep — note rules", () => {
  test("accepts a note up to 400 chars", () => {
    expect(validateStep({ ...validStep(), note: "Nein, **normale** Rechte reichen." })).toEqual([]);
    expect(validateStep({ ...validStep(), note: "x".repeat(400) })).toEqual([]);
  });

  test("rejects an empty, over-long or HTML note", () => {
    expect(validateStep({ ...validStep(), note: "" }).length).toBeGreaterThan(0);
    expect(validateStep({ ...validStep(), note: "x".repeat(401) }).length).toBeGreaterThan(0);
    expect(validateStep({ ...validStep(), note: "<i>x</i>" }).length).toBeGreaterThan(0);
  });
});

describe("validateStep — copy[] rules", () => {
  test("accepts a copy chip with and without a label", () => {
    expect(validateStep({ ...validStep(), copy: [{ value: "web-guide-test" }] })).toEqual([]);
    expect(validateStep({ ...validStep(), copy: [{ label: "Token name", value: "web-guide-test" }] })).toEqual([]);
  });

  test("rejects an empty or non-array copy", () => {
    expect(validateStep({ ...validStep(), copy: [] }).length).toBeGreaterThan(0);
    expect(validateStep({ ...validStep(), copy: "x" }).length).toBeGreaterThan(0);
  });

  test("rejects a copy item without a value, an unknown key, or an over-long field", () => {
    expect(validateStep({ ...validStep(), copy: [{}] }).length).toBeGreaterThan(0);
    expect(validateStep({ ...validStep(), copy: [{ value: "x", extra: 1 }] }).length).toBeGreaterThan(0);
    expect(validateStep({ ...validStep(), copy: [{ value: "x".repeat(201) }] }).length).toBeGreaterThan(0);
    expect(validateStep({ ...validStep(), copy: [{ value: "x", label: "y".repeat(41) }] }).length).toBeGreaterThan(0);
  });
});

describe("validateStep — checklist[] rules", () => {
  test("accepts a checklist with 2-4 items", () => {
    expect(validateStep({ ...validStep(), checklist: ["a", "b"] })).toEqual([]);
    expect(validateStep({ ...validStep(), checklist: ["a", "b", "c", "d"] })).toEqual([]);
  });

  test("rejects a checklist outside 2-4 items", () => {
    expect(validateStep({ ...validStep(), checklist: ["only one"] }).length).toBeGreaterThan(0);
    expect(validateStep({ ...validStep(), checklist: ["a", "b", "c", "d", "e"] }).length).toBeGreaterThan(0);
    expect(validateStep({ ...validStep(), checklist: [] }).length).toBeGreaterThan(0);
  });

  test("rejects a non-string item and HTML in an item", () => {
    expect(validateStep({ ...validStep(), checklist: ["a", 2] }).length).toBeGreaterThan(0);
    expect(validateStep({ ...validStep(), checklist: ["a", "<b>x</b>"] }).length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// upsertEnv
// ---------------------------------------------------------------------------

describe("upsertEnv", () => {
  test("appends to empty content", () => {
    expect(upsertEnv("", "FOO", "bar")).toBe("FOO=bar\n");
  });

  test("appends after existing lines, keeping comments and blanks", () => {
    const content = "# header\nA=1\n\nB=2\n";
    expect(upsertEnv(content, "C", "3")).toBe("# header\nA=1\n\nB=2\nC=3\n");
  });

  test("replaces an existing KEY= line in place", () => {
    const content = "A=1\nB=old\nC=3\n";
    expect(upsertEnv(content, "B", "new")).toBe("A=1\nB=new\nC=3\n");
  });

  test("replaces an export KEY= line, preserving the export prefix", () => {
    const content = "export B=old\n";
    expect(upsertEnv(content, "B", "new")).toBe("export B=new\n");
  });

  test("single-quotes a value containing whitespace (literal in every loader)", () => {
    expect(upsertEnv("", "FOO", "has space")).toBe("FOO='has space'\n");
  });

  test("falls back to escaped double quotes only when the value holds a single quote", () => {
    // `$` is not escaped: plain dotenv neither expands nor unescapes `\$`.
    expect(upsertEnv("", "FOO", "it's $x \"y\"")).toBe('FOO="it\'s $x \\"y\\""\n');
  });

  test("single-quotes a value containing #, $, or = (no $VAR expansion)", () => {
    expect(upsertEnv("", "FOO", "a#b")).toBe("FOO='a#b'\n");
    expect(upsertEnv("", "FOO", "a$b")).toBe("FOO='a$b'\n");
    expect(upsertEnv("", "FOO", "a=b")).toBe("FOO='a=b'\n");
  });

  test("ensures a single trailing newline even without one in source", () => {
    const content = "A=1";
    expect(upsertEnv(content, "B", "2")).toBe("A=1\nB=2\n");
  });
});

// ---------------------------------------------------------------------------
// CLI: payload inject
// ---------------------------------------------------------------------------

describe("CLI: payload inject", () => {
  test("prints the overlay source verbatim via WEB_GUIDE_OVERLAY override", () => {
    const dir = makeTmpDir();
    const overlay = path.join(dir, "overlay.js");
    const source = "(() => { return 'injected'; })();";
    fs.writeFileSync(overlay, source);

    const out = execFileSync("node", [CLI, "payload", "inject", "--allow-untokened"], {
      encoding: "utf8",
      env: { ...process.env, WEB_GUIDE_OVERLAY: overlay },
    });
    expect(out).toBe(source);
  });

  test("without an active guide marker and without --allow-untokened, exits 1 with nothing on stdout", () => {
    const dir = makeTmpDir();
    const overlay = path.join(dir, "overlay.js");
    fs.writeFileSync(overlay, "(() => 1)();");
    let result;
    try {
      execFileSync("node", [CLI, "payload", "inject"], {
        encoding: "utf8",
        cwd: dir,
        env: { ...process.env, WEB_GUIDE_OVERLAY: overlay },
      });
      result = { code: 0, stdout: "" };
    } catch (err) {
      result = { code: err.status, stdout: err.stdout, stderr: err.stderr };
    }
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("guide active");
  });

  test("--allow-untokened bypasses the token requirement even with --raw", () => {
    const dir = makeTmpDir();
    const overlay = path.join(dir, "overlay.js");
    const source = "(() => { return 'injected'; })();";
    fs.writeFileSync(overlay, source);
    const out = execFileSync("node", [CLI, "payload", "inject", "--raw", "--allow-untokened"], {
      encoding: "utf8",
      cwd: dir,
      env: { ...process.env, WEB_GUIDE_OVERLAY: overlay },
    });
    expect(out).toBe(source);
  });

  test("with an active guide marker, inject succeeds without --allow-untokened", () => {
    const dir = makeTmpDir();
    const overlay = path.join(dir, "overlay.js");
    const source = 'var TOKEN = "__WG_TOKEN__";\n(() => { return \'injected\'; })();';
    fs.writeFileSync(overlay, source);
    expect(run(["guide", "active"], { cwd: dir }).code).toBe(0);
    const out = execFileSync("node", [CLI, "payload", "inject"], {
      encoding: "utf8",
      cwd: dir,
      env: { ...process.env, WEB_GUIDE_OVERLAY: overlay },
    });
    expect(out).toContain("var TOKEN");
  });

  test("missing overlay source exits 1 with a stderr message", () => {
    const dir = makeTmpDir();
    const missing = path.join(dir, "nope.js");
    let result;
    try {
      execFileSync("node", [CLI, "payload", "inject"], {
        encoding: "utf8",
        env: { ...process.env, WEB_GUIDE_OVERLAY: missing },
      });
      result = { code: 0 };
    } catch (err) {
      result = { code: err.status, stderr: err.stderr };
    }
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("overlay source not found");
  });

  test("--raw prints the file byte-for-byte, lean omits the JSDoc/comment overhead", () => {
    const dir = makeTmpDir();
    const overlay = path.join(dir, "overlay.js");
    const source = [
      "/**",
      " * @script fake",
      " * body line",
      " */",
      "/* global window, document */",
      "(function () {",
      '  // a full-line comment',
      '  var u = "http://x"; // trailing not a full-line comment',
      "  var v = 1; /* mid-line block */ var w = 2;",
      "})();",
      "",
    ].join("\n");
    fs.writeFileSync(overlay, source);

    const rawOut = execFileSync("node", [CLI, "payload", "inject", "--raw", "--allow-untokened"], {
      encoding: "utf8",
      env: { ...process.env, WEB_GUIDE_OVERLAY: overlay },
    });
    expect(rawOut).toBe(source);

    const leanOut = execFileSync("node", [CLI, "payload", "inject", "--allow-untokened"], {
      encoding: "utf8",
      env: { ...process.env, WEB_GUIDE_OVERLAY: overlay },
    });
    expect(leanOut).not.toContain("@script fake");
    expect(leanOut).not.toContain("global window");
    expect(leanOut.length).toBeLessThan(rawOut.length);
  });
});

// ---------------------------------------------------------------------------
// leanSource
// ---------------------------------------------------------------------------

describe("leanSource", () => {
  test("removes a leading JSDoc header block comment", () => {
    const src = ["/**", " * header", " * more", " */", "var x = 1;"].join("\n");
    expect(leanSource(src)).toBe("var x = 1;");
  });

  test("removes the /* global ... */ directive line", () => {
    const src = ["/* global window, document */", "var x = 1;"].join("\n");
    expect(leanSource(src)).toBe("var x = 1;");
  });

  test("removes full-line // comments", () => {
    const src = ["// note", "var x = 1;"].join("\n");
    expect(leanSource(src)).toBe("var x = 1;");
  });

  test("strips leading indentation from remaining lines", () => {
    const src = ["function f() {", "  var x = 1;", "}"].join("\n");
    expect(leanSource(src)).toBe(["function f() {", "var x = 1;", "}"].join("\n"));
  });

  test("preserves a // that occurs inside a string on a code line", () => {
    const src = 'var u = "http://x";';
    expect(leanSource(src)).toBe(src);
  });

  test("preserves a /* ... */ block comment in the middle of a code line", () => {
    const src = "var v = 1; /* mid-line block */ var w = 2;";
    expect(leanSource(src)).toBe(src);
  });

  test("preserves a multi-line template literal verbatim except indentation", () => {
    const src = [
      "var css = `",
      "  .fab{position:fixed}",
      "  .panel{color:#111}",
      "`;",
    ].join("\n");
    const out = leanSource(src);
    expect(out).toBe(
      ["var css = `", ".fab{position:fixed}", ".panel{color:#111}", "`;"].join("\n"),
    );
  });

  test("lean output still parses as valid JavaScript", () => {
    const src = [
      "/**",
      " * header",
      " */",
      "/* global window */",
      "(function () {",
      "  // comment",
      '  var u = "http://x";',
      "  return 1;",
      "})();",
    ].join("\n");
    const out = leanSource(src);
    expect(() => new vm.Script(out)).not.toThrow();
  });

  test("last line `})();` is preserved as the final line", () => {
    const src = ["/** header */", "(function () {", "  return 1;", "})();"].join("\n");
    const out = leanSource(src);
    expect(out.split("\n").pop()).toBe("})();");
  });

  test("--raw / real overlay sanity: lean output parses and is smaller than raw", () => {
    const overlayFile = path.join(__dirname, "web-guide-overlay.js");
    if (!fs.existsSync(overlayFile)) return; // skip if not present
    const raw = fs.readFileSync(overlayFile, "utf8");
    const lean = leanSource(raw);
    expect(() => new vm.Script(lean)).not.toThrow();
    expect(lean.length).toBeLessThan(raw.length);
  });
});

// ---------------------------------------------------------------------------
// CLI: payload step
// ---------------------------------------------------------------------------

describe("CLI: payload step", () => {
  test("valid step via stdin prints window.claudeGuide.setStep(...)", () => {
    const r = run(["payload", "step", "-"], { input: JSON.stringify(validStep()) });
    expect(r.code).toBe(0);
    expect(r.stdout.startsWith("(window.claudeGuide ? window.claudeGuide.setStep(")).toBe(true);
    expect(r.stdout).toContain(JSON.stringify(validStep()));
  });

  test("valid step via file path", () => {
    const dir = makeTmpDir();
    const file = path.join(dir, "step.json");
    fs.writeFileSync(file, JSON.stringify(validStep()));
    const r = run(["payload", "step", file]);
    expect(r.code).toBe(0);
    expect(r.stdout.startsWith("(window.claudeGuide ? window.claudeGuide.setStep(")).toBe(true);
  });

  test("valid step via stdin with a trailing heredoc newline still parses", () => {
    const r = run(["payload", "step", "-"], { input: `${JSON.stringify(validStep())}\n` });
    expect(r.code).toBe(0);
    expect(r.stdout.startsWith("(window.claudeGuide ? window.claudeGuide.setStep(")).toBe(true);
  });

  test("invalid JSON exits 1 with nothing on stdout", () => {
    const r = run(["payload", "step", "-"], { input: "{not json" });
    expect(r.code).toBe(1);
    expect(r.stdout).toBe("");
    expect(r.stderr.length).toBeGreaterThan(0);
  });

  test("invalid step (schema violation) exits 1 with reasons on stderr, nothing on stdout", () => {
    const r = run(["payload", "step", "-"], {
      input: JSON.stringify({ ...validStep(), text: "<script>" }),
    });
    expect(r.code).toBe(1);
    expect(r.stdout).toBe("");
    expect(r.stderr.length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// CLI: payload wait
// ---------------------------------------------------------------------------

describe("CLI: payload wait", () => {
  // #1174: the snippet awaits wait(), then attaches the value-free page snapshot
  // (its source is inlined; web-guide-snapshot.jsdom.test.js runs it in a DOM).
  const expectSnippet = (stdout, ms) => {
    expect(stdout.startsWith(`(window.claudeGuide ? await (async () => { const ev = await window.claudeGuide.wait(${ms}); let page = null; try { page = (`)).toBe(true);
    expect(stdout.endsWith(')(); } catch (e) {} return window.claudeGuide.stringify(Object.assign({}, ev, { page })); })() : JSON.stringify({ type: "reinject-needed" }))')).toBe(true);
    expect(stdout).not.toMatch(/\.value\b|getAttribute\(['"]value['"]\)/);
  };

  test("default 30000ms", () => {
    const r = run(["payload", "wait"]);
    expect(r.code).toBe(0);
    expectSnippet(r.stdout, 30000);
  });

  test("custom ms within bounds", () => {
    const r = run(["payload", "wait", "5000"]);
    expect(r.code).toBe(0);
    expectSnippet(r.stdout, 5000);
  });

  test("below minimum bound rejected", () => {
    const r = run(["payload", "wait", "500"]);
    expect(r.code).toBe(1);
    expect(r.stdout).toBe("");
  });

  // #529: 0 is the one value allowed below WAIT_MIN_MS — the "drain" call
  // SKILL.md 5c runs after a CDP timeout to reclaim a stranded event.
  test("0 (drain) is accepted despite being below the minimum bound", () => {
    const r = run(["payload", "wait", "0"]);
    expect(r.code).toBe(0);
    expectSnippet(r.stdout, 0);
  });

  test("above maximum bound rejected", () => {
    const r = run(["payload", "wait", "35001"]);
    expect(r.code).toBe(1);
    expect(r.stdout).toBe("");
  });
});

// ---------------------------------------------------------------------------
// CLI: store
// ---------------------------------------------------------------------------

describe("CLI: store", () => {
  test("creates the file (and parent dir) with the value, never printed", () => {
    const dir = makeTmpDir();
    const file = path.join(dir, "nested", ".env");
    const r = run(["store", "--file", file, "--key", "MY_TOKEN"], { input: "sekret-value\n" });
    expect(r.code).toBe(0);
    expect(r.stdout).not.toContain("sekret-value");
    expect(r.stderr).not.toContain("sekret-value");
    expect(r.stdout.trim().split("\n")[0]).toBe(`stored MY_TOKEN → ${file}`);
    expect(r.stdout).toMatch(/^inventory: .+ → Lokale env-Datei/m);
    expect(r.stdout).not.toContain("MY_TOKEN →  ");

    const content = fs.readFileSync(file, "utf8");
    expect(content).toBe("MY_TOKEN=sekret-value\n");
  });

  test("second store replaces the value in place", () => {
    const dir = makeTmpDir();
    const file = path.join(dir, ".env");
    run(["store", "--file", file, "--key", "MY_TOKEN"], { input: "first\n" });
    const r2 = run(["store", "--file", file, "--key", "MY_TOKEN"], { input: "second\n" });
    expect(r2.code).toBe(0);
    expect(fs.readFileSync(file, "utf8")).toBe("MY_TOKEN=second\n");
  });

  test("preserves other lines when replacing", () => {
    const dir = makeTmpDir();
    const file = path.join(dir, ".env");
    fs.writeFileSync(file, "# comment\nOTHER=1\nMY_TOKEN=old\n");
    run(["store", "--file", file, "--key", "MY_TOKEN"], { input: "new\n" });
    expect(fs.readFileSync(file, "utf8")).toBe("# comment\nOTHER=1\nMY_TOKEN=new\n");
  });

  test("empty stdin exits 1 with 'empty value'", () => {
    const dir = makeTmpDir();
    const file = path.join(dir, ".env");
    const r = run(["store", "--file", file, "--key", "MY_TOKEN"], { input: "" });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("empty value");
    expect(fs.existsSync(file)).toBe(false);
  });

  test("invalid key rejected", () => {
    const dir = makeTmpDir();
    const file = path.join(dir, ".env");
    const r = run(["store", "--file", file, "--key", "my_token"], { input: "x\n" });
    expect(r.code).toBe(1);
  });

  test("--b64 decodes the value and ignores stdin", () => {
    const dir = makeTmpDir();
    const file = path.join(dir, ".env");
    const b64 = Buffer.from("sekret-value", "utf8").toString("base64");
    const r = run(["store", "--file", file, "--key", "MY_TOKEN", "--b64", b64], {
      input: "ignored-stdin\n",
    });
    expect(r.code).toBe(0);
    expect(r.stdout).not.toContain("sekret-value");
    expect(fs.readFileSync(file, "utf8")).toBe("MY_TOKEN=sekret-value\n");
  });

  test("--b64 with an invalid base64 charset exits 1 with 'invalid base64'", () => {
    const dir = makeTmpDir();
    const file = path.join(dir, ".env");
    const r = run(["store", "--file", file, "--key", "MY_TOKEN", "--b64", "not base64!"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("invalid base64");
    expect(fs.existsSync(file)).toBe(false);
  });

  test("a value containing an embedded control character is rejected", () => {
    const dir = makeTmpDir();
    const file = path.join(dir, ".env");
    const r = run(["store", "--file", file, "--key", "MY_TOKEN"], { input: "a\nb\n" });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("value contains control characters");
    expect(fs.existsSync(file)).toBe(false);
  });

  test("a --b64 value that decodes to a control character is rejected", () => {
    const dir = makeTmpDir();
    const file = path.join(dir, ".env");
    const b64 = Buffer.from("a\x01b", "utf8").toString("base64");
    const r = run(["store", "--file", file, "--key", "MY_TOKEN", "--b64", b64]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("value contains control characters");
  });

  test("a tab in the value is accepted (not a rejected control character)", () => {
    const dir = makeTmpDir();
    const file = path.join(dir, ".env");
    const r = run(["store", "--file", file, "--key", "MY_TOKEN"], { input: "a\tb\n" });
    expect(r.code).toBe(0);
  });

  test("a relative --file that escapes the current working directory is rejected", () => {
    const outside = path.join("..", "..", "..", "..", "..", "escaped.env");
    const r = run(["store", "--file", outside, "--key", "MY_TOKEN"], { input: "x\n" });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("file must be inside the current working directory");
  });

  test("an absolute --file outside the cwd is rejected", () => {
    const outside = path.join(os.tmpdir(), "web-guide-outside.env");
    const r = run(["store", "--file", outside, "--key", "MY_TOKEN"], { input: "x\n" });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("file must be inside the current working directory");
  });

  test.skipIf(process.platform === "win32")("a project reached through a symlink: its own file by that path is stored, a neighbour is not", () => {
    const dir = makeTmpDir();
    const link = `${dir}-link`;
    fs.mkdirSync(path.join(dir, "app"));
    fs.symlinkSync(dir, link);
    tmpDirs.push(link);
    const cwd = path.join(link, "app");
    const ok = run(["store", "--file", path.join(cwd, "sub", ".env"), "--key", "MY_TOKEN"], { input: "x\n", cwd });
    expect(ok.stderr).toBe("");
    expect(fs.readFileSync(path.join(dir, "app", "sub", ".env"), "utf8")).toBe("MY_TOKEN=x\n");
    const no = run(["store", "--file", path.join(link, "other.env"), "--key", "MY_TOKEN"], { input: "x\n", cwd });
    expect(no.code).toBe(1);
    expect(fs.existsSync(path.join(dir, "other.env"))).toBe(false);
  });

  test("a repository git refuses to read (foreign owner) is still a repository: nothing is written", () => {
    const dir = makeTmpDir();
    execFileSync("git", ["init", "-q"], { cwd: dir });
    // An empty global config: CI runners set safe.directory=* there.
    const none = path.join(dir, "none"), before = { ...process.env };
    fs.writeFileSync(none, "");
    Object.assign(process.env, { GIT_TEST_ASSUME_DIFFERENT_OWNER: "1", GIT_CONFIG_GLOBAL: none, GIT_CONFIG_NOSYSTEM: "1" });
    try {
      const r = run(["store", "--file", ".env", "--key", "MY_TOKEN"], { input: "x\n", cwd: dir });
      expect(r.code).toBe(1);
      expect(r.stderr).toContain("git cannot read the repository");
      expect(fs.existsSync(path.join(dir, ".env"))).toBe(false);
    } finally {
      for (const k of ["GIT_TEST_ASSUME_DIFFERENT_OWNER", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM"]) {
        if (before[k] === undefined) delete process.env[k]; else process.env[k] = before[k];
      }
    }
  });

  test("refuses to write through an existing symlink", () => {
    const dir = makeTmpDir();
    const real = path.join(dir, "real.env");
    const link = path.join(dir, "link.env");
    fs.writeFileSync(real, "A=1\n");
    try {
      fs.symlinkSync(real, link, "file");
    } catch {
      return; // symlink creation needs elevated perms on some Windows setups — skip
    }
    const r = run(["store", "--file", link, "--key", "MY_TOKEN"], { input: "x\n" });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("refusing to write through a symlink");
  });

  test("sets file mode to 0600 after writing (skipped on Windows, no POSIX modes)", () => {
    if (process.platform === "win32") return;
    const dir = makeTmpDir();
    const file = path.join(dir, ".env");
    run(["store", "--file", file, "--key", "MY_TOKEN"], { input: "x\n" });
    const mode = fs.statSync(file).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  test("integration: refuses to write an untracked, non-ignored secret inside a git work tree (#do-ship guard)", () => {
    let gitAvailable = true;
    try {
      execFileSync("git", ["--version"], { stdio: "pipe" });
    } catch {
      gitAvailable = false;
    }
    if (!gitAvailable) return;

    const dir = makeTmpDir();
    execFileSync("git", ["init", "-q"], { cwd: dir });
    execFileSync("git", ["config", "user.email", "t@example.com"], { cwd: dir });
    execFileSync("git", ["config", "user.name", "t"], { cwd: dir });
    const file = path.join(dir, "untracked.env");

    const r = run(["store", "--file", file, "--key", "MY_TOKEN"], { input: "x\n", cwd: dir });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("is not gitignored");
    expect(r.stderr).toContain("untracked.env");
    expect(r.stderr).toContain(".gitignore");
    expect(fs.existsSync(file)).toBe(false);
  });

  test("integration: stores into a gitignored file without refusing (skipped if git is unavailable)", () => {
    let gitAvailable = true;
    try {
      execFileSync("git", ["--version"], { stdio: "pipe" });
    } catch {
      gitAvailable = false;
    }
    if (!gitAvailable) return;

    const dir = makeTmpDir();
    execFileSync("git", ["init", "-q"], { cwd: dir });
    execFileSync("git", ["config", "user.email", "t@example.com"], { cwd: dir });
    execFileSync("git", ["config", "user.name", "t"], { cwd: dir });
    fs.writeFileSync(path.join(dir, ".gitignore"), "ignored.env\n");
    const file = path.join(dir, "ignored.env");

    const r = run(["store", "--file", file, "--key", "MY_TOKEN"], { input: "x\n", cwd: dir });
    expect(r.code).toBe(0);
    expect(fs.readFileSync(file, "utf8")).toBe("MY_TOKEN=x\n");
  });

  test("outside any git repo, store writes even though the file is untracked/not gitignored", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "web-guide-nogit-"));
    tmpDirs.push(dir);
    const file = path.join(dir, ".env");
    const r = run(["store", "--file", file, "--key", "MY_TOKEN"], { input: "x\n", cwd: dir });
    expect(r.code).toBe(0);
    expect(fs.readFileSync(file, "utf8")).toBe("MY_TOKEN=x\n");
  });

  test("integration: refuses to write into a git-tracked file (skipped if git is unavailable)", () => {
    let gitAvailable = true;
    try {
      execFileSync("git", ["--version"], { stdio: "pipe" });
    } catch {
      gitAvailable = false;
    }
    if (!gitAvailable) return;

    const dir = makeTmpDir();
    execFileSync("git", ["init", "-q"], { cwd: dir });
    execFileSync("git", ["config", "user.email", "t@example.com"], { cwd: dir });
    execFileSync("git", ["config", "user.name", "t"], { cwd: dir });
    const file = path.join(dir, "tracked.env");
    fs.writeFileSync(file, "A=1\n");
    execFileSync("git", ["add", "tracked.env"], { cwd: dir });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });

    const r = run(["store", "--file", file, "--key", "MY_TOKEN"], {
      input: "x\n",
      cwd: dir,
    });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("refusing to write a secret into a git-tracked file");
    expect(fs.readFileSync(file, "utf8")).toBe("A=1\n");
  });
});

// ---------------------------------------------------------------------------
// gitStatusOf
// ---------------------------------------------------------------------------

describe("gitStatusOf", () => {
  function fakeRunner(script) {
    // script: array of { throws?: Error } consumed in call order
    let i = 0;
    return (...callArgs) => {
      const step = script[i++];
      if (step && step.throws) throw step.throws;
      return "";
    };
  }

  test("returns 'tracked' when ls-files succeeds", () => {
    const runner = fakeRunner([{}]);
    expect(gitStatusOf("/repo/file.env", "/repo", runner)).toBe("tracked");
  });

  test("returns 'ignored' when ls-files fails (exit 1) but check-ignore succeeds", () => {
    const err = Object.assign(new Error("not tracked"), { status: 1 });
    const runner = fakeRunner([{ throws: err }, {}]);
    expect(gitStatusOf("/repo/file.env", "/repo", runner)).toBe("ignored");
  });

  test("returns 'untracked' when both ls-files and check-ignore exit non-zero", () => {
    const notTracked = Object.assign(new Error("not tracked"), { status: 1 });
    const notIgnored = Object.assign(new Error("not ignored"), { status: 1 });
    const runner = fakeRunner([{ throws: notTracked }, { throws: notIgnored }]);
    expect(gitStatusOf("/repo/file.env", "/repo", runner)).toBe("untracked");
  });

  test("returns 'unknown' when git itself cannot run (e.g. ENOENT, no exit status)", () => {
    const spawnFailure = Object.assign(new Error("spawn git ENOENT"), { code: "ENOENT" });
    const runner = fakeRunner([{ throws: spawnFailure }]);
    expect(gitStatusOf("/repo/file.env", "/repo", runner)).toBe("unknown");
  });

  test("integration: real git repo reports tracked/ignored/untracked correctly", () => {
    let gitAvailable = true;
    try {
      execFileSync("git", ["--version"], { stdio: "pipe" });
    } catch {
      gitAvailable = false;
    }
    if (!gitAvailable) return;

    const dir = makeTmpDir();
    execFileSync("git", ["init", "-q"], { cwd: dir });
    execFileSync("git", ["config", "user.email", "t@example.com"], { cwd: dir });
    execFileSync("git", ["config", "user.name", "t"], { cwd: dir });

    const tracked = path.join(dir, "tracked.env");
    fs.writeFileSync(tracked, "A=1\n");
    execFileSync("git", ["add", "tracked.env"], { cwd: dir });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
    expect(gitStatusOf(tracked, dir)).toBe("tracked");

    fs.writeFileSync(path.join(dir, ".gitignore"), "ignored.env\n");
    const ignored = path.join(dir, "ignored.env");
    fs.writeFileSync(ignored, "A=1\n");
    expect(gitStatusOf(ignored, dir)).toBe("ignored");

    const untracked = path.join(dir, "untracked.env");
    fs.writeFileSync(untracked, "A=1\n");
    expect(gitStatusOf(untracked, dir)).toBe("untracked");
  });
});

// ---------------------------------------------------------------------------
// isInsideGitWorkTree
// ---------------------------------------------------------------------------

describe("isInsideGitWorkTree", () => {
  test("true when rev-parse succeeds", () => {
    const runner = () => "true\n";
    expect(isInsideGitWorkTree("/repo", runner)).toBe(true);
  });

  test("false when rev-parse fails (not a repo, git missing, timeout)", () => {
    const runner = () => { throw Object.assign(new Error("not a repo"), { status: 128 }); };
    expect(isInsideGitWorkTree("/repo", runner)).toBe(false);
  });

  test("integration: true inside a real repo, false outside any repo", () => {
    let gitAvailable = true;
    try {
      execFileSync("git", ["--version"], { stdio: "pipe" });
    } catch {
      gitAvailable = false;
    }
    if (!gitAvailable) return;

    const dir = makeTmpDir();
    execFileSync("git", ["init", "-q"], { cwd: dir });
    expect(isInsideGitWorkTree(dir)).toBe(true);

    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "web-guide-nogit-"));
    tmpDirs.push(outside);
    expect(isInsideGitWorkTree(outside)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// CLI: pause
// ---------------------------------------------------------------------------

describe("CLI: pause", () => {
  test("pauses for the given seconds and prints paused Ns", () => {
    const started = Date.now();
    const r = run(["pause", "1"]);
    const elapsed = Date.now() - started;
    expect(r.code).toBe(0);
    expect(r.stdout.trim()).toBe("paused 1s");
    expect(elapsed).toBeGreaterThanOrEqual(900);
  }, 10000);

  test("rejects a value below the minimum (0)", () => {
    const r = run(["pause", "0"]);
    expect(r.code).toBe(1);
    expect(r.stdout).toBe("");
  });

  test("rejects a value above the maximum (56)", () => {
    const r = run(["pause", "56"]);
    expect(r.code).toBe(1);
    expect(r.stdout).toBe("");
  });

  test("rejects a non-integer value", () => {
    const r = run(["pause", "1.5"]);
    expect(r.code).toBe(1);
    expect(r.stdout).toBe("");
  });
});

// ---------------------------------------------------------------------------
// CLI: guide status + resume (payload step records lastStep)
// ---------------------------------------------------------------------------

describe("CLI: guide status / resume", () => {
  test("guide status without a marker reports inactive with no lastStep", () => {
    const dir = makeTmpDir();
    const r = run(["guide", "status"], { cwd: dir });
    expect(r.code).toBe(0);
    const status = JSON.parse(r.stdout);
    expect(status).toEqual({ active: false, ageMinutes: null, lastStep: null });
  });

  test("payload step records the step, and guide status recovers it without the token", () => {
    const dir = makeTmpDir();
    expect(run(["guide", "active"], { cwd: dir }).code).toBe(0);
    const step = validStep();
    expect(run(["payload", "step", "-"], { cwd: dir, input: JSON.stringify(step) }).code).toBe(0);

    const r = run(["guide", "status"], { cwd: dir });
    expect(r.code).toBe(0);
    const status = JSON.parse(r.stdout);
    expect(status.active).toBe(true);
    expect(typeof status.ageMinutes).toBe("number");
    expect(status.lastStep).toEqual(step);
    expect(r.stdout).not.toMatch(/[0-9a-f]{32}/); // never the token
  });

  test("a step carrying a value field anywhere is never persisted to the marker", () => {
    const dir = makeTmpDir();
    expect(run(["guide", "active"], { cwd: dir }).code).toBe(0);
    const step = { ...validStep(), copy: [{ value: "secret-ish" }] };
    expect(run(["payload", "step", "-"], { cwd: dir, input: JSON.stringify(step) }).code).toBe(0);

    const status = JSON.parse(run(["guide", "status"], { cwd: dir }).stdout);
    expect(status.lastStep).toBeNull();
  });

  test("payload step without an active marker does not create one (no resurrection)", () => {
    const dir = makeTmpDir();
    run(["payload", "step", "-"], { cwd: dir, input: JSON.stringify(validStep()) });
    const file = path.join(dir, ".claude", "auto-guide-active.json");
    expect(fs.existsSync(file)).toBe(false);
  });

  test("guide clear removes lastStep along with the rest of the marker", () => {
    const dir = makeTmpDir();
    expect(run(["guide", "active"], { cwd: dir }).code).toBe(0);
    run(["payload", "step", "-"], { cwd: dir, input: JSON.stringify(validStep()) });
    expect(run(["guide", "clear"], { cwd: dir }).code).toBe(0);

    const status = JSON.parse(run(["guide", "status"], { cwd: dir }).stdout);
    expect(status).toEqual({ active: false, ageMinutes: null, lastStep: null });
  });
});

// ---------------------------------------------------------------------------
// CLI: guide active / clear (#526)
// ---------------------------------------------------------------------------

describe("CLI: guide active / clear", () => {
  test("guide active writes a fresh marker under .claude/", () => {
    const dir = makeTmpDir();
    const r = run(["guide", "active"], { cwd: dir });
    expect(r.code).toBe(0);
    const file = path.join(dir, ".claude", "auto-guide-active.json");
    expect(r.stdout.trim()).toBe(`guide-active ${file}`);
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    expect(typeof data.ts).toBe("number");
  });

  test("guide clear removes the marker", () => {
    const dir = makeTmpDir();
    run(["guide", "active"], { cwd: dir });
    const file = path.join(dir, ".claude", "auto-guide-active.json");
    expect(fs.existsSync(file)).toBe(true);
    const r = run(["guide", "clear"], { cwd: dir });
    expect(r.code).toBe(0);
    expect(fs.existsSync(file)).toBe(false);
  });

  test("guide clear on a never-created marker does not error", () => {
    const dir = makeTmpDir();
    const r = run(["guide", "clear"], { cwd: dir });
    expect(r.code).toBe(0);
  });

  test("guide pause sets paused on the marker, keeps the token; guide active un-pauses (#619)", () => {
    const dir = makeTmpDir();
    run(["guide", "active"], { cwd: dir });
    const file = path.join(dir, ".claude", "auto-guide-active.json");
    const token = JSON.parse(fs.readFileSync(file, "utf8")).token;
    const r = run(["guide", "pause", "--no-wake"], { cwd: dir });
    expect(r.code).toBe(0);
    expect(r.stdout.trim()).toBe(`guide-paused ${file}`);
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    expect(data.paused).toBe(true);
    expect(data.token).toBe(token);
    expect(JSON.parse(run(["guide", "status"], { cwd: dir }).stdout).paused).toBe(true);

    run(["guide", "active"], { cwd: dir });
    expect(JSON.parse(fs.readFileSync(file, "utf8")).paused).toBeUndefined();
  });

  // #1474: a pause disarmed the wake, so a question from the panel reached nobody.
  test.runIf(process.platform === "win32")("guide pause is refused where the guide can sleep, and leaves an armed sleep alone", () => {
    const dir = makeTmpDir();
    const env = { WEB_GUIDE_PING_DIR: path.join(dir, "ping") };
    run(["guide", "active"], { cwd: dir, env });
    expect(run(["guide", "pause"], { cwd: dir, env }).code).toBe(0); // no handler: nothing could wake it anyway
    run(["guide", "active"], { cwd: dir, env });
    fs.mkdirSync(env.WEB_GUIDE_PING_DIR, { recursive: true });
    fs.writeFileSync(path.join(env.WEB_GUIDE_PING_DIR, "web-guide-ping.js"), "");
    expect(run(["payload", "sleep"], { cwd: dir, env }).code).toBe(0);
    const armed = () => fs.readdirSync(path.join(env.WEB_GUIDE_PING_DIR, "pings")).filter((f) => f.endsWith(".armed")).length;
    expect(armed()).toBe(1);
    const r = run(["guide", "pause"], { cwd: dir, env });
    expect(r.code).toBe(3);
    expect(r.stderr).toContain("guide-pause-refused");
    expect(armed()).toBe(1);
    expect(run(["guide", "pause", "--no-wake"], { cwd: dir, env }).code).toBe(0);
    expect(armed()).toBe(0);
  });

  test("guide pause without a marker exits 1 and creates nothing (#619)", () => {
    const dir = makeTmpDir();
    const r = run(["guide", "pause"], { cwd: dir });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("guide-pause-failed: no active guide");
    expect(fs.existsSync(path.join(dir, ".claude", "auto-guide-active.json"))).toBe(false);
  });

  test("unknown guide subcommand prints usage on stderr, exit 2", () => {
    const r = run(["guide", "frobnicate"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("usage:");
  });
});

// ---------------------------------------------------------------------------
// CLI: usage / unknown command
// ---------------------------------------------------------------------------

describe("CLI: usage", () => {
  test("no command prints usage on stdout, exit 0", () => {
    const r = run([]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("usage:");
  });

  test("--help prints usage on stdout, exit 0", () => {
    const r = run(["--help"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("usage:");
  });

  test("unknown command prints usage on stderr, exit 2", () => {
    const r = run(["frobnicate"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("usage:");
  });
});

// ---------------------------------------------------------------------------
// Audit: channel token (AUD-C007), missing channel (AUD-C041), clear (AUD-C061)
// ---------------------------------------------------------------------------

describe("CLI: channel token and missing channel", () => {
  test("with an active guide, inject bakes the token and step/wait pass it", () => {
    const dir = makeTmpDir();
    expect(run(["guide", "active"], { cwd: dir }).code).toBe(0);
    const { token } = JSON.parse(fs.readFileSync(path.join(dir, ".claude", "auto-guide-active.json"), "utf8"));
    expect(token).toMatch(/^[0-9a-f]{32}$/);
    expect(run(["payload", "inject"], { cwd: dir }).stdout).toContain(`var TOKEN = "${token}";`);
    expect(run(["payload", "step", "-"], { cwd: dir, input: JSON.stringify(validStep()) }).stdout).toContain(`, "${token}")`);
    expect(run(["payload", "wait", "5000"], { cwd: dir }).stdout).toContain(`wait(5000, "${token}")`);
    // A resumed turn refreshes the marker but keeps the token.
    run(["guide", "active"], { cwd: dir });
    expect(JSON.parse(fs.readFileSync(path.join(dir, ".claude", "auto-guide-active.json"), "utf8")).token).toBe(token);
  });

  test("step/wait against a page without the overlay report reinject-needed, not a TypeError", async () => {
    const step = run(["payload", "step", "-"], { input: JSON.stringify(validStep()) }).stdout;
    const wait = run(["payload", "wait", "0"]).stdout;
    const ctx = vm.createContext({ window: {}, JSON });
    expect(vm.runInContext(step, ctx)).toBe("reinject-needed");
    const out = await vm.runInContext(`(async () => ${wait})()`, ctx);
    expect(JSON.parse(out)).toEqual({ type: "reinject-needed" });
  });

  // Finding 6: `payload step`/`payload wait` must themselves refresh the
  // marker (same token, newer ts) — not just `guide active`. A guide running
  // longer than the marker TTL inside one turn would otherwise drop its
  // token on the very next step/wait call.
  test("payload step and payload wait each refresh the marker's ts while keeping the same token", () => {
    const dir = makeTmpDir();
    const markerPath = path.join(dir, ".claude", "auto-guide-active.json");
    expect(run(["guide", "active"], { cwd: dir }).code).toBe(0);
    const before = JSON.parse(fs.readFileSync(markerPath, "utf8"));

    run(["payload", "step", "-"], { cwd: dir, input: JSON.stringify(validStep()) });
    const afterStep = JSON.parse(fs.readFileSync(markerPath, "utf8"));
    expect(afterStep.token).toBe(before.token);
    expect(afterStep.ts).toBeGreaterThanOrEqual(before.ts);

    run(["payload", "wait", "0"], { cwd: dir });
    const afterWait = JSON.parse(fs.readFileSync(markerPath, "utf8"));
    expect(afterWait.token).toBe(before.token);
    expect(afterWait.ts).toBeGreaterThanOrEqual(afterStep.ts);
  });

  test("guide clear reports a failed unlink instead of success", () => {
    const dir = makeTmpDir();
    fs.mkdirSync(path.join(dir, ".claude", "auto-guide-active.json"), { recursive: true });
    const r = run(["guide", "clear"], { cwd: dir });
    expect(r.code).toBe(1);
    expect(r.stdout).not.toContain("guide-cleared");
    expect(r.stderr).toContain("guide-clear-failed");
  });
});

// ---------------------------------------------------------------------------
// CLI: payload destroy
// ---------------------------------------------------------------------------

describe("CLI: payload destroy", () => {
  test("with an active guide, destroy carries the token and the marker ts is refreshed", () => {
    const dir = makeTmpDir();
    expect(run(["guide", "active"], { cwd: dir }).code).toBe(0);
    const markerPath = path.join(dir, ".claude", "auto-guide-active.json");
    const before = JSON.parse(fs.readFileSync(markerPath, "utf8"));
    const r = run(["payload", "destroy"], { cwd: dir });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain(`destroy("${before.token}")`);
    const after = JSON.parse(fs.readFileSync(markerPath, "utf8"));
    expect(after.token).toBe(before.token);
    expect(after.ts).toBeGreaterThanOrEqual(before.ts);
  });

  test("without a marker, destroy carries no token", () => {
    const dir = makeTmpDir();
    const r = run(["payload", "destroy"], { cwd: dir });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("destroy()");
    expect(r.stdout).not.toMatch(/destroy\("/);
  });
});

// ---------------------------------------------------------------------------
// tokenArg / payloadInject — touchGuideToken write failure falls back to a
// read-only token lookup instead of losing the token and exiting 1.
// ---------------------------------------------------------------------------

describe("tokenArg / payloadInject — touchGuideToken write failure", () => {
  test("a failing write (EPERM on rename, or two concurrent payload calls racing) still yields the read token", async () => {
    const dir = makeTmpDir();
    expect(run(["guide", "active"], { cwd: dir }).code).toBe(0);
    const markerPath = path.join(dir, ".claude", "auto-guide-active.json");
    const { token } = JSON.parse(fs.readFileSync(markerPath, "utf8"));

    vi.resetModules();
    vi.doMock("./guide-active-state.js", () => ({
      touchGuideToken: () => { throw new Error("EPERM: operation not permitted, rename"); },
      readGuideToken: () => token,
      markGuideActive: () => { throw new Error("EPERM: operation not permitted, rename"); },
      clearGuideActive: () => {},
    }));
    const cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(dir);
    try {
      const wg = await import("./web-guide.js");
      expect(wg.tokenArg()).toBe(`, "${token}"`);

      let out = "";
      const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation((s) => { out += s; return true; });
      try {
        wg.payloadInject([]);
      } finally {
        writeSpy.mockRestore();
      }
      expect(out).toContain(`var TOKEN = "${token}";`);
      expect(process.exitCode).not.toBe(1);
    } finally {
      cwdSpy.mockRestore();
      vi.doUnmock("./guide-active-state.js");
      vi.resetModules();
    }
  });
});
