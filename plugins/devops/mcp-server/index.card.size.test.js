// #1443: the user-wide card size, through the offline renderer (the same model and flags as the MCP tool).
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import size from "../hooks/lib/card-size.js";
import cfg from "../hooks/lib/devops-config.js";

const run = promisify(execFile);
const ENTRY = join(dirname(fileURLToPath(import.meta.url)), "index.js");
const RUN = `card-size-${process.pid}`;
const FULL = {
  variant: "ready", lang: "de", summary: "Login repariert", answer: "Die lange Antwort.",
  changes: [{ area: "Login", description: "geht wieder" }], tests: [{ method: "npm test", result: "12 grün" }],
  validation: [{ requirement: "Login geht", status: "met", evidence: "Test" }],
  open: [{ text: "Soll das Limit bei 5 bleiben?", reply: "Ja, 5." }], state: { branch: "fix/login", pushed: true },
};
let dir;
let n = 0;
async function render(payload, env = {}) {
  const file = join(dir, `p${(n += 1)}.json`);
  const id = `${RUN}-${n}`;
  writeFileSync(file, JSON.stringify({ ...payload, session_id: id }));
  const r = await run(process.execPath, [ENTRY, "--render-card", file], {
    encoding: "utf8", cwd: dir,
    env: { ...process.env, DEVOPS_COMPLETION_NO_USAGE: "1", CLAUDE_CODE_ENTRYPOINT: "cli", DEVOPS_CARD_PREGATE: "0", DOTCLAUDE_CARD_QUESTION: "0", CLAUDE_CODE_REMOTE: "", ...env },
  });
  return { ...r, flag: existsSync(join(tmpdir(), `dotclaude-devops-card-rendered-${id}`)), id };
}
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), "card-size-")); });
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
  for (let i = 1; i <= n; i++) for (const f of ["card-rendered", "validation-attested", "validation-open", "card-widget"]) for (const x of ["", ".html"]) rmSync(join(tmpdir(), `dotclaude-devops-${f}-${RUN}-${i}${x}`), { force: true });
});

describe("card.size (#1443)", () => {
  test("minimal: title, pointer, what waits for the user; the answer is not lost silently", async () => {
    const r = await render(FULL, { DEVOPS_CARD_SIZE: "minimal" });
    expect(r.stdout).toContain("✨✨✨ Login repariert ✨✨✨");
    expect(r.stdout).toContain("› Das Ergebnis steht oben im Text.");
    expect(r.stdout).toContain("Soll das Limit bei 5 bleiben?");
    for (const gone of ["Die lange Antwort", "geht wieder", "12 Tests grün"]) expect(r.stdout, gone).not.toContain(gone);
    expect(r.stderr).toMatch(/Not drawn: answer, changes, tests/);
    expect(r.flag).toBe(true); // the stop guard sees a card, as with the full one
  });

  test("minimal without answer and result lines passes and names nothing as lost", async () => {
    const { answer: _a, changes: _c, tests: _t, ...rest } = FULL;
    const r = await render(rest, { DEVOPS_CARD_SIZE: "minimal" });
    expect(r.stdout).toContain("✨✨✨ Login repariert ✨✨✨");
    expect(r.stderr).not.toMatch(/Not drawn/);
  });

  test("the Desktop widget keeps heading and buttons and draws no answer", async () => {
    const r = await render(FULL, { DEVOPS_CARD_SIZE: "minimal", CLAUDE_CODE_ENTRYPOINT: "claude-desktop" });
    const html = r.stderr.slice(r.stderr.indexOf("----- widget_code -----"));
    expect(html).toContain("Das Ergebnis steht oben im Text.");
    expect(html).toContain('role="button"');
    expect(html).not.toContain("Die lange Antwort");
    expect(r.stderr).toContain("the result stands in your own text before this widget");
  });

  test("full is the default and unchanged", async () => {
    const r = await render(FULL);
    for (const t of ["Die lange Antwort.", "geht wieder", "12 Tests grün"]) expect(r.stdout, t).toContain(t);
    expect(r.stdout).not.toContain("steht oben im Text");
    expect(r.stderr).not.toContain("CARD SIZE");
  });

  test("the setting is the user's: read from the home folder, a project value counts for nothing", () => {
    const home = join(dir, "home");
    const repo = join(dir, "repo");
    for (const d of [join(home, ".claude"), join(repo, ".git"), join(repo, ".claude")]) mkdirSync(d, { recursive: true });
    const read = () => size.cardSize({}, { home, cwd: repo });
    writeFileSync(join(repo, ".claude", "devops-config.json"), JSON.stringify({ card: { size: "minimal" } }));
    expect(read()).toBe("full");
    writeFileSync(join(home, ".claude", "devops-config.json"), JSON.stringify({ card: { size: "minimal" } }));
    expect(read()).toBe("minimal");
    expect(cfg.specOf("card.size").spec.globalOnly).toBe(true);
  });
});
