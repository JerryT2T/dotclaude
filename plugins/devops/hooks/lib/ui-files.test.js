import { describe, test, expect } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { isUiFile, parseUiRules } = require("./ui-files.js");
const { changedCounts } = require("./run-contract-qa.js");

describe("isUiFile — the one detection for the reminder and the run contract", () => {
  test.each(["src/App.tsx", "web/index.html", "styles/main.scss", "ui/Button.styled.ts", "app/foo.component.ts"])("%s is UI", (f) => {
    expect(isUiFile(f)).toBe(true);
  });

  test.each(["src/server.js", "README.md", "node_modules/x/a.css", ".claude/concept.html", "plugins/devops/skills/x/page.html"])("%s is not UI", (f) => {
    expect(isUiFile(f)).toBe(false);
  });

  test.each(["src/locales/de.json", "public/i18n/app/en.yaml", "lib/l10n/app_de.arb", "Resources/Strings.resx", "po/de.po"])("%s is a locale file (R7)", (f) => {
    expect(isUiFile(f)).toBe(true);
  });

  test.each(["package.json", "config/app.yaml", "src/language-utils.json"])("%s is not a locale file", (f) => {
    expect(isUiFile(f)).toBe(false);
  });

  test("an override `files:` glob opts plugin source back in", () => {
    const { files } = parseUiRules(["files: plugins/devops/skills/**/*.html  # concept templates"]);
    expect(isUiFile("plugins/devops/skills/x/page.html", files)).toBe(true);
  });
});

describe("changedCounts — one diff, code and UI counted", () => {
  const fake = (lists) => (_root, args) => {
    if (args[0] === "ls-files") return lists.untracked || [];
    return args[2] === "HEAD" ? lists.worktree || [] : lists.branch || [];
  };

  test("a JS-only change has no UI files", () => {
    expect(changedCounts(process.cwd(), "card", "main", fake({ branch: ["lib/a.js"] }))).toMatchObject({ ui: 0 });
  });

  test("an untracked stylesheet counts outside release", () => {
    expect(changedCounts(process.cwd(), "card", "main", fake({ branch: ["lib/a.js"], untracked: ["app.css"] }))).toMatchObject({ ui: 1 });
    expect(changedCounts(process.cwd(), "release", "main", fake({ branch: ["lib/a.js"], untracked: ["app.css"] }))).toMatchObject({ ui: 0 });
  });

  test("a git failure is unknown (null), never 0", () => {
    const boom = () => { throw new Error("git down"); };
    expect(changedCounts(process.cwd(), "card", "main", boom)).toBeNull();
  });
});

test("changed files with an umlaut count (git quotes them by default)", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qa-umlaut-"));
  const git = (...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: dir, stdio: "ignore" });
  try {
    git("init", "-q", "-b", "main");
    git("commit", "-q", "--allow-empty", "-m", "init");
    git("checkout", "-q", "-b", "feat/x");
    fs.writeFileSync(path.join(dir, "größe.css"), "a{}");
    git("add", "-A"); git("commit", "-q", "-m", "x");
    fs.writeFileSync(path.join(dir, "menü.css"), "b{}");
    expect(changedCounts(dir, "card", "main")).toMatchObject({ ui: 2 });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
