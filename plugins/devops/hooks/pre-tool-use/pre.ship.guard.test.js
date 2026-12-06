import { describe, test, expect } from "vitest";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const HOOK = fileURLToPath(new URL("./pre.ship.guard.js", import.meta.url));
const PLUGIN_ROOT = fileURLToPath(new URL("../..", import.meta.url));

const run = (tool_name, command) =>
  spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({ tool_name, tool_input: { command } }),
    encoding: "utf8",
    windowsHide: true,
    env: { ...process.env, CLAUDE_PLUGIN_ROOT: PLUGIN_ROOT, DOTCLAUDE_ALLOW_MANUAL_SHIP: "" },
  });

describe("pre.ship.guard", () => {
  test.each(["Bash", "PowerShell"])("%s: gh.exe pr create is blocked", (tool) => {
    const r = run(tool, "gh.exe pr create --fill");
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("BLOCKED: Manual PR creation");
  });

  test("pr create says the push is fine and the PR comes from the ship step; pr merge does not", () => {
    const c = run("Bash", "gh pr create --fill");
    expect(c.status).toBe(2);
    expect(c.stderr).toMatch(/The push is fine: the PR comes from the ship step/);
    // #1320: the block names the sanctioned review-only PR path.
    expect(c.stderr).toContain("mcp__plugin_devops_dotclaude__ship_open_pr");
    const m = run("Bash", "gh pr merge 5");
    expect(m.status).toBe(2);
    expect(m.stderr).not.toMatch(/The push is fine/);
    expect(m.stderr).not.toContain("ship_open_pr");
  });

  test("another tool passes", () => {
    expect(run("Task", "gh pr create").status).toBe(0);
  });

  test("a read of the merge status passes", () => {
    expect(run("Bash", "gh api repos/o/r/pulls/5/merge").status).toBe(0);
  });
});
