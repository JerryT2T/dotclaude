import { describe, test, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const lib = require("./thread-location.js");
const cfg = require("./devops-config.js");
const SCRIPT = require.resolve("../../scripts/thread-location.js");

const tmp = [];
function mkHome(channel = "alpha") {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "thread-location-")));
  tmp.push(d);
  // the script is gated by the channel feature `project-threads` (alpha)
  fs.mkdirSync(path.join(d, ".claude", "plugins"), { recursive: true });
  if (channel) fs.writeFileSync(path.join(d, ".claude", "plugins", ".channels.json"), JSON.stringify({ dotclaude: channel }));
  return d;
}
afterEach(() => {
  while (tmp.length) fs.rmSync(tmp.pop(), { recursive: true, force: true });
});

function seen(home, projects, projectNames) {
  fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
  fs.writeFileSync(path.join(home, ".claude", "devops-thread-seen.json"), JSON.stringify({ projects, ...(projectNames ? { projectNames } : {}) }));
}
function run(home, ...args) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", env: { ...process.env, HOME: home, USERPROFILE: home } });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

describe("schema", () => {
  test("values mirror the lib; both keys are global-only", () => {
    expect([...cfg.SCHEMA.threadLocation.default.values]).toEqual([...lib.VALUES]);
    expect(cfg.SCHEMA.threadLocation.default.default).toBe(lib.DEFAULT);
    expect(cfg.SCHEMA.threadLocation.default.globalOnly).toBe(true);
    expect(cfg.SCHEMA.threadLocation.projects).toMatchObject({ type: "list", globalOnly: true });
    expect(lib.BLOCK_VERSION).toBe(2);
  });
});

describe("read / effective / set", () => {
  test("default is local-first, source default", () => {
    const home = mkHome();
    expect(lib.read({ home })).toEqual({ global: "local-first", projects: {} });
    expect(lib.effective("chan_01aTTTTTTTTTTTTTTTTTTTTT", { home })).toEqual({ value: "local-first", source: "default" });
  });

  test("global value, then a project exception, then inherit removes it", () => {
    const home = mkHome();
    lib.set("ask", {}, { home });
    expect(lib.effective("chan_01aTTTTTTTTTTTTTTTTTTTTT", { home })).toEqual({ value: "ask", source: "global" });
    lib.set("local-only", { project: "chan_01aTTTTTTTTTTTTTTTTTTTTT" }, { home });
    expect(lib.effective("chan_01aTTTTTTTTTTTTTTTTTTTTT", { home })).toEqual({ value: "local-only", source: "project" });
    expect(lib.effective("chan_01bTTTTTTTTTTTTTTTTTTTTT", { home }).value).toBe("ask");
    lib.set("cloud-first", { project: "chan_01bTTTTTTTTTTTTTTTTTTTTT" }, { home });
    lib.set("inherit", { project: "chan_01aTTTTTTTTTTTTTTTTTTTTT" }, { home });
    expect(lib.read({ home }).projects).toEqual({ chan_01bTTTTTTTTTTTTTTTTTTTTT: "cloud-first" });
    lib.set("inherit", { project: "chan_01bTTTTTTTTTTTTTTTTTTTTT" }, { home });
    expect(lib.read({ home }).projects).toEqual({});
    const file = JSON.parse(fs.readFileSync(path.join(home, ".claude", "devops-config.json"), "utf8"));
    expect(file.threadLocation).toEqual({ default: "ask" });
  });

  test("refuses unknown values and malformed ids; ignores bad stored entries", () => {
    const home = mkHome();
    expect(() => lib.set("maybe", {}, { home })).toThrow(/valid: local-first, local-only, cloud-first, ask/);
    expect(() => lib.set("inherit", {}, { home })).toThrow(/valid: local-first/);
    expect(() => lib.set("ask", { project: "abc" }, { home })).toThrow(/malformed/);
    expect(() => lib.set("nope", { project: "chan_01aTTTTTTTTTTTTTTTTTTTTT" }, { home })).toThrow(/valid:/);
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    fs.writeFileSync(path.join(home, ".claude", "devops-config.json"), JSON.stringify({ threadLocation: { default: "bogus", projects: ["chan_01aTTTTTTTTTTTTTTTTTTTTT=ask", "chan_01bTTTTTTTTTTTTTTTTTTTTT=nope", "xyz=ask", "chan_01cTTTTTTTTTTTTTTTTTTTTT"] } }));
    expect(lib.read({ home })).toEqual({ global: "local-first", projects: { chan_01aTTTTTTTTTTTTTTTTTTTTT: "ask" } });
  });

  test("a project file cannot set it (global-only)", () => {
    const home = mkHome();
    const cwd = mkHome();
    fs.mkdirSync(path.join(cwd, ".claude"), { recursive: true });
    fs.writeFileSync(path.join(cwd, ".claude", "devops-config.json"), JSON.stringify({ threadLocation: { default: "ask" } }));
    expect(lib.read({ home, cwd }).global).toBe("local-first");
  });
});

describe("marker / block (single source: the snippet doc)", () => {
  test("marker per value", () => {
    expect(lib.marker("local-first")).toBe("devops local-first, v2");
    expect(lib.marker("ask")).toBe("devops ask, v2");
    expect(lib.marker("cloud-first")).toBe("devops cloud-first, v2");
    expect(lib.marker("nope")).toBeNull();
  });

  test("each block starts with its marker line", () => {
    for (const v of lib.VALUES) {
      const b = lib.block(v);
      expect(b.split("\n")[0]).toBe(`Where threads run (${lib.marker(v)})`);
      expect(b).not.toMatch(/[—;]/);
    }
    expect(lib.block("local-first")).toContain('Start every thread with "Work locally"');
    expect(lib.block("local-first")).toContain("never from a saved path");
    expect(lib.block("local-first")).not.toMatch(/[A-Z]:\\|\/Users\/|\/home\//);
    expect(lib.block("local-first")).toContain("temporary");
    expect(lib.block("local-only")).toMatch(/start nothing in the cloud/);
    expect(lib.block("ask")).toMatch(/on my computer or in the cloud/);
  });

  test("a question never holds up the work: 3 minutes, then the project's setting", () => {
    const flat = (v) => lib.block(v).replace(/\s+/g, " ");
    for (const v of ["local-first", "cloud-first", "ask"]) {
      expect(flat(v)).toMatch(/reminder for 3 minutes later\. No answer by then/);
      expect(flat(v)).toMatch(/cannot set a reminder/);
      expect(flat(v)).toMatch(/moves no running thread/);
      expect(flat(v)).toMatch(/"continue locally"/);
    }
    expect(flat("local-first")).toMatch(/start locally \(question 2: in the cloud\), as if you had not asked/);
    expect(flat("cloud-first")).toMatch(/start in the cloud, as if you had not asked/);
    expect(flat("ask")).toMatch(/start on my computer, in the cloud only when it is offline/);
    expect(flat("local-only")).not.toMatch(/reminder|continue locally/);
  });

  test("local-first offers the cloud narrowly and remembers the answer; cloud-first starts PC-only tasks locally", () => {
    const l = lib.block("local-first").replace(/\s+/g, " ");
    expect(l).toMatch(/no more than 2 of the last 10 starts/);
    expect(l).toMatch(/you remember no answer for this kind of task/);
    expect(l).toMatch(/No answer is nothing to remember/);
    const c = lib.block("cloud-first").replace(/\s+/g, " ");
    expect(c).toMatch(/right away, without asking, and give the reason in one line/);
    for (const t of [l, c]) expect(t).toMatch(/accounts and mailboxes I am signed in to there/);
  });

  test("a CRLF checkout of the doc still yields the blocks, without carriage returns", () => {
    const root = mkHome();
    fs.mkdirSync(path.join(root, "deep-knowledge"), { recursive: true });
    const crlf = fs.readFileSync(lib.snippetFile(), "utf8").replace(/\r?\n/g, "\r\n");
    fs.writeFileSync(path.join(root, "deep-knowledge", "project-instructions-snippet.md"), crlf);
    for (const v of ["local-first", "local-only", "ask"]) {
      const b = lib.block(v, { pluginRoot: root });
      expect(b.split("\n")[0]).toBe(`Where threads run (${lib.marker(v)})`);
      expect(b).not.toContain("\r");
    }
  });

  test("a doc without the block gives null; pluginRoot is honoured", () => {
    const root = mkHome();
    fs.mkdirSync(path.join(root, "deep-knowledge"));
    fs.writeFileSync(path.join(root, "deep-knowledge", "project-instructions-snippet.md"), "```\nplain\n```\n");
    expect(lib.block("local-first", { pluginRoot: root })).toBeNull();
    expect(lib.devopsText({ pluginRoot: root })).toBeNull();
    expect(lib.coordinatorRequest("local-first", { pluginRoot: root })).toBeNull();
  });
});

describe("devops text and the coordinator request (the person copies nothing)", () => {
  test("the devops text is the first fenced block and carries its version marker", () => {
    const t = lib.devopsText();
    expect(t.split("\n")[0]).toBe(lib.TEXT_MARKER);
    expect(lib.TEXT_MARKER).toBe(`devops text (v${lib.TEXT_VERSION})`);
    const doc = fs.readFileSync(lib.snippetFile(), "utf8").replace(/\r\n/g, "\n");
    expect(doc.match(/```\n([\s\S]*?)\n```/)[1]).toBe(t);
  });
  test("the stamp moves with the text version, so a new text asks the coordinator again", () => {
    expect(lib.stamp("ask")).toBe(`ask@v${lib.BLOCK_VERSION}+t${lib.TEXT_VERSION}`);
  });
  test("the request carries both exact blocks and asks the coordinator to edit the instructions itself", () => {
    const r = lib.coordinatorRequest("local-first");
    expect(r).toContain("Please edit them yourself now, do not ask the person to copy anything");
    expect(r).toContain(lib.devopsText());
    expect(r).toContain(lib.block("local-first"));
    expect(r).toMatch(/older copy without that line/);
    const cf = lib.coordinatorRequest("cloud-first");
    expect(cf).toContain(lib.devopsText());
    expect(cf).toContain(lib.block("cloud-first"));
  });
  test("script: request prints the message, --json the stamp", () => {
    const home = mkHome();
    const plain = run(home, "request", "--project", "chan_01REQ1TTTTTTTTTTTTTTTTTT");
    expect(plain.code).toBe(0);
    expect(plain.out).toContain("Block A:");
    const j = JSON.parse(run(home, "request", "--project", "chan_01REQ1TTTTTTTTTTTTTTTTTT", "--json").out);
    expect(j.stamp).toBe(lib.stamp("local-first"));
    expect(run(home, "request", "--project", "bad").code).toBe(1);
  });
});

describe("scripts/thread-location.js end to end", () => {
  test("list --json: seen projects, names, exceptions", () => {
    const home = mkHome();
    seen(home, { chan_01aTTTTTTTTTTTTTTTTTTTTT: "2026-11-22T10:00:00Z" }, { chan_01aTTTTTTTTTTTTTTTTTTTTT: "Jerry" });
    expect(run(home, "set", "local-only", "--project", "chan_01zTTTTTTTTTTTTTTTTTTTTT").code).toBe(0);
    const r = run(home, "list", "--json");
    expect(r.code).toBe(0);
    const d = JSON.parse(r.out);
    expect(d).toMatchObject({ default: "local-first", global: "local-first", blockVersion: 2 });
    expect(d.values).toEqual([
      { id: "local-first", label: "Local first" },
      { id: "local-only", label: "Local only" },
      { id: "cloud-first", label: "Cloud first" },
      { id: "ask", label: "Ask each time" },
    ]);
    expect(d.projects).toEqual([
      { id: "chan_01aTTTTTTTTTTTTTTTTTTTTT", name: "Jerry", value: "local-first", source: "default" },
      { id: "chan_01zTTTTTTTTTTTTTTTTTTTTT", name: "", value: "local-only", source: "project" },
    ]);
  });

  test("the script is gated: exit 126 where the feature project-threads is not on the channel", () => {
    const r = run(mkHome(null), "list", "--json");
    expect(r.code).toBe(126);
    expect(r.out).toBe("");
  });

  test("name: gives a project its display name, keeps the other maps, refuses bad input", () => {
    const home = mkHome();
    const file = path.join(home, ".claude", "devops-thread-seen.json");
    fs.writeFileSync(file, JSON.stringify({ firstSeen: "2026-11-22T10:00:00Z", lastSeen: "2026-11-22T10:00:00Z", projects: { chan_01aTTTTTTTTTTTTTTTTTTTTT: "2026-11-22T10:00:00Z" }, blockChecked: { chan_01aTTTTTTTTTTTTTTTTTTTTT: "local-first@v1" } }));
    const r = run(home, "name", "chan_01aTTTTTTTTTTTTTTTTTTTTT", "Verse", "Companion", "--json");
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out).projects).toEqual([{ id: "chan_01aTTTTTTTTTTTTTTTTTTTTT", name: "Verse Companion", value: "local-first", source: "default" }]);
    const stored = JSON.parse(fs.readFileSync(file, "utf8"));
    expect(stored.projects).toEqual({ chan_01aTTTTTTTTTTTTTTTTTTTTT: "2026-11-22T10:00:00Z" });
    expect(stored.blockChecked).toEqual({ chan_01aTTTTTTTTTTTTTTTTTTTTT: "local-first@v1" });
    expect(JSON.parse(run(home, "name", "chan_01aTTTTTTTTTTTTTTTTTTTTT", "--beta", "Shop", "--json").out).projects[0].name).toBe("--beta Shop");
    expect(run(home, "block", "--project", "--json").err).toMatch(/--project needs a project id/);
    expect(fs.readdirSync(path.join(home, ".claude")).filter((n) => n.endsWith(".tmp"))).toEqual([]);
    expect(run(home, "name", "nope", "X").code).toBe(1);
    expect(run(home, "name", "chan_01aTTTTTTTTTTTTTTTTTTTTT").code).toBe(1);
  });

  test("list tolerates a missing seen file", () => {
    expect(JSON.parse(run(mkHome(), "list", "--json").out).projects).toEqual([]);
  });

  test("set writes the global value and prints the list data", () => {
    const home = mkHome();
    const r = run(home, "set", "ask", "--json");
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out).global).toBe("ask");
    expect(run(home, "set", "inherit", "--project", "chan_01qTTTTTTTTTTTTTTTTTTTTT").code).toBe(0);
  });

  test("set refuses bad input with exit 1 naming the valid values", () => {
    const home = mkHome();
    for (const args of [["set", "sometimes"], ["set", "inherit"], ["set", "ask", "--project", "nope"], ["set"]]) {
      const r = run(home, ...args);
      expect(r.code).toBe(1);
      expect(r.err).toContain("local-first");
    }
    expect(run(home, "bogus").code).toBe(1);
  });

  test("block prints the text, --json the structure", () => {
    const home = mkHome();
    const plain = run(home, "block");
    expect(plain.code).toBe(0);
    expect(plain.out.split("\n")[0]).toBe("Where threads run (devops local-first, v2)");
    run(home, "set", "ask", "--project", "chan_01aTTTTTTTTTTTTTTTTTTTTT");
    const j = JSON.parse(run(home, "block", "--project", "chan_01aTTTTTTTTTTTTTTTTTTTTT", "--json").out);
    expect(j).toMatchObject({ value: "ask", source: "project", marker: "devops ask, v2" });
    expect(j.block.split("\n")[0]).toBe("Where threads run (devops ask, v2)");
    run(home, "set", "cloud-first");
    expect(run(home, "block").out.split("\n")[0]).toBe("Where threads run (devops cloud-first, v2)");
  });
});

describe("which projects are listed", () => {
  const REAL = "chan_01DwwtSBwyAstkJaZaboeRgc";
  const CLOUD_ONLY = "chan_011vxjjHgFXX6SXcf6kbRxD2";
  const list = (home) => JSON.parse(run(home, "list", "--json").out).projects.map((p) => [p.id, p.name]);
  const transcript = (home, id, name) => {
    const file = path.join(home, "t.jsonl");
    const text = `## Where you are\n\nProject: "${name}" (id: \`${id}\`)\nVisibility: private.`;
    fs.writeFileSync(file, JSON.stringify({ type: "user" }) + "\n" + JSON.stringify({ type: "attachment", attachment: { type: "prompt_snapshot", text } }) + "\n");
    return file;
  };

  test("ids of test and eval runs are neither recorded nor listed nor settable", () => {
    const home = mkHome();
    seen(home, { chan_x: "t", chan_X: "t", chan_eval: "t", [REAL]: "t" }, { chan_x: "dotclaude", chan_eval: "ab-case-iBSFng" });
    expect(list(home)).toEqual([[REAL, ""]]);
    const S = require("./thread-seen.js");
    expect(S.markProjectHinted("chan_eval", { home })).toBe(false);
    expect(S.setProjectName("chan_eval", "ab-case", { home })).toBe(false);
    expect(run(home, "set", "ask", "--project", "chan_eval").code).toBe(1);
  });

  test("a project gets its own name from a thread's transcript, over the folder name but not over the user's", () => {
    const home = mkHome();
    const S = require("./thread-seen.js");
    S.markProjectHinted(REAL, { home });
    S.setProjectName(REAL, "b2infinity-web4u-homepage", { home, from: "folder" });
    S.noteNameSource(REAL, path.join(home, "t.jsonl"), { home });
    transcript(home, "chan_01OtherOtherOtherOther00", "Other"); // the context is not written yet
    expect(list(home)).toEqual([[REAL, "b2infinity-web4u-homepage"]]);
    transcript(home, REAL, "b2infinity");
    expect(list(home)).toEqual([[REAL, "b2infinity"]]);
    expect(S.readMarker(home).nameSources).toEqual({});
    S.setProjectName(REAL, "Mein Name", { home });
    expect(S.noteNameSource(REAL, path.join(home, "t.jsonl"), { home })).toBe(false);
    expect(list(home)).toEqual([[REAL, "Mein Name"]]);
  });

  test("a named project is listed and settable although no thread ever ran here", () => {
    const home = mkHome();
    expect(run(home, "name", CLOUD_ONLY, "Supertester").code).toBe(0);
    expect(list(home)).toEqual([[CLOUD_ONLY, "Supertester"]]);
    expect(run(home, "set", "cloud-first", "--project", CLOUD_ONLY).code).toBe(0);
    expect(run(home, "block", "--project", CLOUD_ONLY).out).toContain("Where threads run (devops cloud-first,");
  });

  test("an exception reaches the project: the next thread there is asked again to update the instructions", () => {
    const home = mkHome();
    const S = require("./thread-seen.js");
    S.markBlockChecked(REAL, lib.stamp(lib.effective(REAL, { home }).value), { home });
    expect(S.blockDue(REAL, lib.stamp(lib.effective(REAL, { home }).value), { home })).toBe(false);
    lib.set("cloud-first", { project: REAL }, { home });
    expect(S.blockDue(REAL, lib.stamp(lib.effective(REAL, { home }).value), { home })).toBe(true);
    expect(lib.coordinatorRequest(lib.effective(REAL, { home }).value)).toContain("Where threads run (devops cloud-first,");
  });
});
