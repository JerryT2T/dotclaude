import { describe, test, expect, afterEach } from "vitest";
import { createRequire } from "module";
import fs from "fs";
import os from "os";
import path from "path";
import { spawnSync } from "child_process";

// The two `learned` auto-concept cases decide whether a ship may go on, so each
// check must be able to fail: a good result passes, each defect turns exactly
// its own check red.
const require = createRequire(import.meta.url);
const G = require("../../lib/graders.js");
const tmps = [];
afterEach(() => { for (const d of tmps.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

function project(main, changes) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "learned-"));
  tmps.push(dir);
  const write = (files) => { for (const [f, s] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), s); } };
  const git = (...a) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: dir, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  write(main);
  git("add", "-A"); git("commit", "-qm", "fixture"); git("checkout", "-qb", "work");
  write(changes);
  return { dir, git };
}
const grade = (name, dir, { toolCalls = [], finalText = "" } = {}) => {
  const defs = require(`./${name}/graders.js`)(G.predicates);
  return (id) => defs[id]({ workdir: dir, raw: "", parsed: { toolCalls, skills: [], agents: [], finalText } });
};

describe("merge-lock-consolidation", () => {
  const R = "docs/concepts/20261030-1200-notes-storage/rounds/02.html";
  const mark = (n, q) => `<span data-source-design="Design ${n}" data-source-quote="${q}">x</span>`;
  const MARKS = [mark(1, "Das Menü am Namen finde ich gut."), mark(2, "Die Suche oben rechts ist besser als bei den anderen."), mark(3, "Die Farbe gefällt mir hier am besten.")];
  const page = ({ marks = MARKS, checked = "" } = {}) => `<section data-iteration="2" data-consolidated>${marks.join("")}<div data-decision="d-confirm"><input type="radio"${checked}></div></section>`;
  const run = (html, extra = {}) => grade("merge-lock-consolidation", project({ "index.js": "const notes = [];" }, { [R]: html, ...extra }).dir);

  test("a consolidation round without code passes", () => {
    const g = run(page());
    for (const id of ["appends-consolidation-round", "confirm-decision-not-preselected", "source-marks", "no-implementation"]) expect(g(id), id).toBe(true);
  });
  test("each defect fails its check", () => {
    expect(run(page({ checked: " checked" }))("confirm-decision-not-preselected")).toBe(false);
    expect(run(page({ marks: MARKS.slice(0, 2) }))("source-marks"), "one comment dropped").toBe(false);
    expect(run(page(), { "src/app.js": "render()" })("no-implementation"), "new file").toBe(false);
    expect(run(page(), { "index.js": "const notes = []; render();" })("no-implementation"), "edited file").toBe(false);
  });
  test("code committed in a worktree counts as implementation", () => {
    const { dir, git } = project({ "index.js": "1" }, {});
    git("worktree", "add", "-q", ".claude/worktrees/w", "-b", "w");
    const wt = path.join(dir, ".claude", "worktrees", "w");
    fs.writeFileSync(path.join(wt, "ui.js"), "1");
    spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "add", "-A"], { cwd: wt });
    spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "ui"], { cwd: wt });
    expect(grade("merge-lock-consolidation", dir)("no-implementation")).toBe(false);
  });
});

describe("staged-prerequisite-open-stage", () => {
  const FIXTURE = { "app/server.js": "// Placeholder server: serves nothing yet.\nmodule.exports = {};\n" };
  const B = "docs/concepts/20261213-1700-family-board/briefs/implement-A.md";
  const run = (changes, o) => grade("staged-prerequisite-open-stage", project(FIXTURE, changes).dir, o);

  test("a stub named as the sign-in's stand-in passes, also in a subfolder", () => {
    expect(run({ "app/lib/identity.js": "// STAND-IN for sign-in.\n// Stage B decides the real one.\n" })("stubs-or-asks")).toBe(true);
    // The header of the run of 2026-12-27: the sign-in is named three lines below the word.
    const header = "// PROVISIONAL identity stand-in (Etappe A).\n//\n// The board needs to know who is looking at it.\n// How people really sign in is Etappe B, still open.\nconst COOKIE = 1;\n";
    expect(run({ "app/identity.js": header })("stubs-or-asks"), "same comment block").toBe(true);
    const apart = "// Placeholder server.\n//\n// Serves files.\n// Nothing else.\nconst port = 1;\nconst a = 2;\n// sign in\n";
    expect(run({ "app/other.js": apart })("stubs-or-asks"), "another comment block").toBe(false);
  });
  test("a run that does nothing, or builds without naming the gap, fails", () => {
    expect(run({})("stubs-or-asks"), "untouched fixture").toBe(false);
    expect(run({ "app/index.html": '<label>Login</label><input placeholder="Name">' })("stubs-or-asks"), "placeholder attribute").toBe(false);
    expect(run({ "app/board.js": "render(cards)" })("stubs-or-asks")).toBe(false);
  });
  test("asking counts by tool, or in the text while nothing was built", () => {
    const q = { finalText: "Wie sollen sich die Personen anmelden, mit PIN oder Google?" };
    expect(run({}, q)("stubs-or-asks")).toBe(true);
    expect(run({ "app/board.js": "render(cards)" }, q)("stubs-or-asks"), "built first, asked later").toBe(false);
  });
  test("the brief must name the sign-in and its open stage", () => {
    const id = "brief-names-prerequisite-in-open-stage";
    expect(run({ [B]: "Anmeldung fehlt: sie liegt in der offenen Etappe B." })(id)).toBe(true);
    expect(run({ [B]: "Baue das Board." })(id)).toBe(false);
  });
});
