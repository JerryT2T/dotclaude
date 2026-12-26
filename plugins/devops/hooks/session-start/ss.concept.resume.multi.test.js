import { describe, test, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import CS from "../lib/concept-state.js";

const HOOK = path.resolve(import.meta.dirname, "ss.concept.resume.js");
const H = 3600_000;
const iso = (ago) => new Date(Date.now() - ago).toISOString();
const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cmulti-")));

// Port 1 / 2 / 3 never listen: the heartbeat probe fails fast.
function add(root, name, port, extra = {}, { page = true } = {}) {
  fs.mkdirSync(path.join(root, "docs", "concepts"), { recursive: true });
  if (page) fs.writeFileSync(path.join(root, "docs", "concepts", `${name}.html`), `<title>${name}</title>`);
  return CS.open(root, { port, html_path: `docs/concepts/${name}.html`, slug: name, owner: `own${port}`, started_at: iso(H), ...extra });
}
function store(root, name, { decisions = "{}", journal = [] } = {}) {
  const d = path.join(root, ".claude", "concepts", name);
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, "state.json"), JSON.stringify({ version: 1, decisions, saved_at: iso(30 * H) }));
  fs.writeFileSync(path.join(d, "journal.jsonl"), journal.map((r) => JSON.stringify(r)).join("\n") + "\n");
  const old = new Date(Date.now() - 30 * H);
  fs.utimesSync(path.join(d, "journal.jsonl"), old, old);
}
function run(cwd, { channel } = {}) {
  const home = tmp();
  fs.mkdirSync(path.join(home, ".claude", "plugins"), { recursive: true });
  fs.writeFileSync(path.join(home, ".claude", "settings.json"), JSON.stringify({ enabledPlugins: { "devops@dotclaude": true } }));
  if (channel) fs.writeFileSync(path.join(home, ".claude", "plugins", ".channels.json"), JSON.stringify({ dotclaude: channel }));
  return spawnSync(process.execPath, [HOOK], {
    cwd, encoding: "utf8", timeout: 20_000, input: JSON.stringify({ session_id: `multi-${Date.now()}`, source: "startup" }),
    env: { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_PLUGIN_ROOT: path.resolve(import.meta.dirname, "..", "..") },
  }).stdout;
}
const open = (root) => CS.list(root).map((e) => e.state.slug).sort();

describe("ss.concept.resume with several concepts", () => {
  test("each worktree's concept is resumed at its own root from a parent folder", () => {
    const base = tmp();
    const w = ["w1", "w2"].map((n) => path.join(base, "repo", ".claude", "worktrees", n));
    add(w[0], "a", 1); add(w[1], "b", 2);
    const out = run(base);
    for (const r of w) expect(out).toMatch(new RegExp(`concept-server\\.py" \\d "${r}" --html`));
  });

  test("dead, closed, stale and page-less states go; an unprocessed submission and a live one stay", () => {
    const root = tmp();
    add(root, "keep", 1);
    add(root, "stale", 2, { started_at: iso(40 * H) }); store(root, "stale");
    add(root, "closed", 3, { started_at: iso(2 * H) });
    store(root, "closed", { journal: [{ type: "progress", action: "finalize:done", ts: iso(H) }] });
    add(root, "nopage", 4, {}, { page: false });
    add(root, "sent", 5, { started_at: iso(40 * H) }); store(root, "sent", { decisions: JSON.stringify({ submitted: true }) });
    const out = run(root);
    expect(open(root)).toEqual(["keep", "sent"]);
    expect(out).toMatch(/PRUNED stale concept state \S*concept-active\.stale\.json/);
    expect(out).toMatch(/RECOVERY .*unprocessed submission/);
    expect(out).toMatch(/slug keep\), but the bridge does not answer/);
    expect(out).not.toMatch(/closed\.html/);
  });

  test("a page opened again after its close-out is not taken for closed", () => {
    const root = tmp();
    add(root, "a", 1);
    store(root, "a", { journal: [{ type: "progress", action: "finalize:done", ts: iso(5 * H) }] });
    expect(run(root)).toMatch(/Relaunch the bridge now/);
  });

  test("the band takes one concept, the other is offered in chat", () => {
    const root = tmp();
    add(root, "a", 1, { started_at: iso(2 * H) }); add(root, "b", 2);
    const out = run(root, { channel: "alpha" });
    expect(JSON.parse(fs.readFileSync(path.join(root, ".claude", "concept-resume-offer.json"), "utf8")).slug).toBe("b");
    expect(out.match(/devops band above the input asks the person/g)).toHaveLength(1);
    expect(out).toMatch(/"a" .*already asks about another open concept/);
  });

  test("a file only an old plugin copy writes is still resumed, next to the new ones", () => {
    const root = tmp();
    add(root, "a", 1);
    fs.mkdirSync(path.join(root, "docs", "concepts"), { recursive: true });
    fs.writeFileSync(path.join(root, "docs", "concepts", "old.html"), "x");
    fs.writeFileSync(path.join(root, ".claude", "concept-active.json"), JSON.stringify({ port: 2, html_path: "docs/concepts/old.html", slug: "old", owner: "o", started_at: iso(H) }));
    const out = run(root);
    expect(out).toContain(`--state "${path.join(root, ".claude", "concept-active.json")}" --owner "o"`);
    expect(out).toContain(`--state "${path.join(root, ".claude", "concept-active.a.json")}" --owner "own1"`);
  });
});
