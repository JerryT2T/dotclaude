import { describe, test, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { invalidEntries } = require("./devops-config.js");

/** AUD-C053: a hand-edited "autoClean": "false" (string) silently resolved to true. */
describe("devops-config CLI — wrong-typed hand edits are named, never silent", () => {
  test("a string boolean is reported with its strict fix; a real boolean is not", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "dc-home-"));
    const proj = fs.mkdtempSync(path.join(os.tmpdir(), "dc-proj-"));
    try {
      fs.mkdirSync(path.join(proj, ".claude"));
      fs.writeFileSync(path.join(proj, ".claude", "devops-config.json"),
        JSON.stringify({ cleanup: { autoClean: "false", nudgeThreshold: "80" } }));
      fs.mkdirSync(path.join(home, ".claude"));
      fs.writeFileSync(path.join(home, ".claude", "devops-config.json"), JSON.stringify({ cleanup: { autoClean: false } }));
      const bad = invalidEntries(proj, { home });
      const auto = bad.find((e) => e.key === "cleanup.autoClean");
      expect(auto).toMatchObject({ scope: "project", raw: "false", fix: false });
      expect(bad.find((e) => e.key === "cleanup.nudgeThreshold")).toMatchObject({ raw: "80", fix: 80 });
      expect(bad.some((e) => e.scope === "global")).toBe(false);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(proj, { recursive: true, force: true });
    }
  });

  test("set never replaces a file with a typo, and list names it; a BOM is no typo", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "dc-home-"));
    try {
      const file = path.join(home, ".claude", "devops-config.json");
      fs.mkdirSync(path.dirname(file));
      const cli = (...a) => spawnSync(process.execPath, [path.resolve(import.meta.dirname, "devops-config.js"), ...a],
        { cwd: home, encoding: "utf8", windowsHide: true, env: { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CODE_REMOTE: "" } });
      const broken = '{"cleanup":{"autoClean":false},}';
      fs.writeFileSync(file, broken);
      for (const args of [["set", "cleanup.nudgeThreshold", "80"], ["unset", "cleanup.autoClean"]]) {
        const r = cli(...args, "--global");
        expect(r.status).toBe(1);
        expect(r.stderr).toMatch(/not valid JSON, so nothing was changed/);
      }
      expect(fs.readFileSync(file, "utf8")).toBe(broken);
      expect(cli("list").stderr).toMatch(/ignored the whole global file/);
      fs.writeFileSync(file, '\ufeff{"cleanup":{"autoClean":false}}');
      expect(cli("set", "cleanup.nudgeThreshold", "80", "--global").status).toBe(0);
      expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({ cleanup: { autoClean: false, nudgeThreshold: 80 } });
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test("an unparseable value is reported without a fix", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "dc-home-"));
    const proj = fs.mkdtempSync(path.join(os.tmpdir(), "dc-proj-"));
    try {
      fs.mkdirSync(path.join(proj, ".claude"));
      fs.writeFileSync(path.join(proj, ".claude", "devops-config.json"), JSON.stringify({ cleanup: { autoClean: "maybe" } }));
      const [e] = invalidEntries(proj, { home });
      expect(e).toMatchObject({ key: "cleanup.autoClean", raw: "maybe", fix: null });
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(proj, { recursive: true, force: true });
    }
  });
  test("learn.crossRepoRoute: a bad hand-edited word is reported, a valid one is not", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "dc-home-"));
    const proj = fs.mkdtempSync(path.join(os.tmpdir(), "dc-proj-"));
    try {
      fs.mkdirSync(path.join(proj, ".claude"));
      fs.writeFileSync(path.join(proj, ".claude", "devops-config.json"), JSON.stringify({ learn: { crossRepoRoute: "always" } }));
      expect(invalidEntries(proj, { home })[0]).toMatchObject({ key: "learn.crossRepoRoute", raw: "always", fix: null });
      fs.writeFileSync(path.join(proj, ".claude", "devops-config.json"), JSON.stringify({ learn: { crossRepoRoute: "issue" } }));
      expect(invalidEntries(proj, { home })).toEqual([]);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(proj, { recursive: true, force: true });
    }
  });
});

describe("devops-config CLI — list --json --scopes", () => {
  test("adds what each layer holds by itself; no flag, no scopes", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "dc-home-"));
    const proj = fs.mkdtempSync(path.join(os.tmpdir(), "dc-proj-"));
    try {
      fs.mkdirSync(path.join(proj, ".claude"));
      fs.mkdirSync(path.join(home, ".claude"));
      fs.writeFileSync(path.join(proj, ".claude", "devops-config.json"), JSON.stringify({ cleanup: { autoClean: false, nudge: "yes" } }));
      fs.writeFileSync(path.join(home, ".claude", "devops-config.json"), JSON.stringify({ cleanup: { nudge: false }, apiCredit: { enabled: true } }));
      const run = (...a) => JSON.parse(spawnSync(process.execPath, [path.join(__dirname, "devops-config.js"), "list", "--json", ...a, "--cwd", proj],
        { encoding: "utf8", env: { ...process.env, HOME: home, USERPROFILE: home } }).stdout);
      const out = run("--scopes");
      expect(out.scopes.project).toEqual({ "cleanup.autoClean": false });
      expect(out.scopes.global).toMatchObject({ "cleanup.nudge": false, "apiCredit.enabled": true });
      expect(out.values.cleanup.autoClean).toBe(false);
      expect(run().scopes).toBe(undefined);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(proj, { recursive: true, force: true });
    }
  });
});

/** #1368: the Home pane's settings rows only expose keys the CLI can set per project. */
describe("Home settings rows — schema-drift guard", () => {
  test("every key of SETTING_ROWS in home.tsx is a non-globalOnly boolean in SCHEMA", () => {
    const { SCHEMA } = require("../hooks/lib/devops-config.js");
    const src = fs.readFileSync(path.join(__dirname, "..", "hooks", "mods", "home.tsx"), "utf8");
    const block = src.slice(src.indexOf("export const SETTING_ROWS"), src.indexOf("]\n", src.indexOf("export const SETTING_ROWS")));
    const keys = [...block.matchAll(/\{ key: '([^']+)'/g)].map(m => m[1]);
    expect(keys.length).toBeGreaterThanOrEqual(7);
    for (const key of keys) {
      const [sec, k] = key.split(".");
      const spec = SCHEMA[sec]?.[k];
      expect(spec, key).toBeTruthy();
      expect(spec.type, key).toBe("boolean");
      expect(!!spec.globalOnly, key).toBe(false);
    }
  });
});
