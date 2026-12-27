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
function run(cwd, { channel, record } = {}) {
  const home = tmp();
  fs.mkdirSync(path.join(home, ".claude", "plugins"), { recursive: true });
  fs.writeFileSync(path.join(home, ".claude", "settings.json"), JSON.stringify({ enabledPlugins: { "devops@dotclaude": true } }));
  if (record) {
    fs.mkdirSync(path.join(home, ".claude", "sessions"));
    fs.writeFileSync(path.join(home, ".claude", "sessions", `${record.pid}.json`), JSON.stringify(record));
  }
  if (channel) fs.writeFileSync(path.join(home, ".claude", "plugins", ".channels.json"), JSON.stringify({ dotclaude: channel }));
  return spawnSync(process.execPath, [HOOK], {
    cwd, encoding: "utf8", timeout: 20_000, input: JSON.stringify({ session_id: `multi-${Date.now()}`, source: "startup" }),
    env: { ...process.env, CLAUDE_PID: "999999", HOME: home, USERPROFILE: home, CLAUDE_PLUGIN_ROOT: path.resolve(import.meta.dirname, "..", "..") },
  }).stdout;
}
/** The reply plus the steps it keeps in a file. */
const whole = (out) => out + [...new Set([...out.matchAll(/steps are in (\S+\.md)/g)].map((m) => m[1]))].map((f) => fs.readFileSync(f, "utf8")).join("");
const open = (root) => CS.list(root).map((e) => e.state.slug).sort();

describe("ss.concept.resume with several concepts", () => {
  test("each worktree's concept is resumed at its own root from a parent folder", () => {
    const base = tmp();
    const w = ["w1", "w2"].map((n) => path.join(base, "repo", ".claude", "worktrees", n));
    add(w[0], "a", 1); add(w[1], "b", 2);
    const out = run(base);
    for (const r of w) expect(out).toMatch(new RegExp(`concept-server\\.py" \\d "${r.replace(/\\/g, "\\\\")}" --html`));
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
    expect(whole(out)).toMatch(/"a" .*already asks about another open concept/);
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

  // The test process stands for the other session: it is alive.
  const beat = (root, port, ago) => fs.writeFileSync(path.join(root, ".claude", `concept-waker-${port}.json`), JSON.stringify({ id: "w", ts: Date.now() - ago, owner_pid: process.pid }));

  test("another living session's concept survives while its page is missing", () => {
    const base = tmp();
    const [a, b] = ["w1", "w2"].map((n) => path.join(base, ".claude", "worktrees", n));
    add(a, "theirs", 1, {}, { page: false }); beat(a, 1, 1000);
    add(b, "ours", 2);
    expect(run(base)).toMatch(/"?theirs"?.*belongs to another running Claude session/);
    expect(open(a)).toEqual(["theirs"]);
  });

  test("a session that works on a round keeps its page although the waker is gone; a reused pid does not", () => {
    const root = tmp();
    add(root, "a", 1); beat(root, 1, 10 * 60_000);
    store(root, "a", { decisions: JSON.stringify({ submitted: true }) });
    expect(run(root, { record: { pid: process.pid, startedAt: Date.now() - H } })).toMatch(/belongs to another running Claude session/);
    expect(run(root, { record: { pid: process.pid, startedAt: Date.now() - 60_000 } })).toMatch(/RECOVERY/);
    expect(run(root)).toMatch(/RECOVERY/);
  });

  test("five open concepts: the submitted one first and whole, the rest one line each, all steps readable", () => {
    const root = tmp();
    for (let i = 1; i <= 5; i++) add(root, `c${i}`, i);
    store(root, "c2", { decisions: JSON.stringify({ submitted: true }) });
    const out = run(root);
    expect(out.length).toBeLessThan(5500);
    expect(out.slice(0, 160)).toMatch(/SUBMITTED ROUND WAITING.*c2 \(port 2\)/);
    expect(out).toMatch(/RECOVERY .*unprocessed submission[\s\S]*concept-server\.py" 2 /);
    const file = /Its steps are in (\S+\.md)/.exec(out)[1];
    const rest = fs.readFileSync(file, "utf8");
    for (const i of [1, 3, 4]) {
      expect(out).toMatch(new RegExp(`Also open: c${i} \\(port ${i}\\)`));
      expect(rest).toMatch(new RegExp(`concept-server\\.py" ${i} `));
    }
    expect(out).toMatch(/slug c5\), but the bridge does not answer/);
    fs.rmSync(file, { force: true });
  });
});
