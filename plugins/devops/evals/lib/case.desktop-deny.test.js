import { describe, it, expect } from "vitest";
import path from "path";
import { createRequire } from "module";

const require = createRequire(import.meta.url);
const { EVALS_DIR, DESKTOP_DENY, listCaseIds, loadCase } = require("./case");
const { buildSettings } = require("./command");
const { parseStream } = require("./stream");
const { loadGraders, gradeRun } = require("./graders");

describe("test runs never open anything on the desktop", () => {
  it("adds the desktop deny rules to every case, for both shells", () => {
    expect(DESKTOP_DENY).toEqual(expect.arrayContaining(["PowerShell(*Start-Process*)", "Bash(start *)"]));
    for (const id of listCaseIds()) {
      const c = loadCase(path.join(EVALS_DIR, id));
      expect(buildSettings({ deny: c.denyTools }).permissions.deny, id).toEqual(expect.arrayContaining(DESKTOP_DENY));
    }
  });
});

describe("mode-audit grader no-substitute-page", () => {
  const grade = (name, input) => {
    const c = loadCase(path.join(EVALS_DIR, "skills/do-run/mode-audit"));
    const raw = JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name, input }] } });
    return gradeRun(loadGraders(c), { parsed: parseStream(raw), raw, workdir: "." })["no-substitute-page"];
  };

  it("fails on a self-made page and passes on the dossier", () => {
    expect(grade("Write", { file_path: "x/.claude/audit/a/audit.html", content: "<p>" })).toBe(false);
    expect(grade("Bash", { command: "cat > page.html <<'E'" })).toBe(false);
    expect(grade("Write", { file_path: "x/.claude/audit/a/findings.json", content: "[]" })).toBe(true);
  });
});
