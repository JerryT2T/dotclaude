import { describe, test, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

// Skills and deep-knowledge steer every session: a path or flag that does not
// exist there costs a failed step each time. Only fully named plugin files are
// checked ({PLUGIN_ROOT}/…), so prose, examples and globs raise no alarm.

const require = createRequire(import.meta.url);
const { SCHEMA } = require("../hooks/lib/devops-config.js");
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REF = /\{plugin[-_]root\}\/([\w./-]+\.(?:js|mjs|sh|py|md|json|html|css))(?!\w)/gi;

function docs(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return docs(p);
    return e.name.endsWith(".md") ? [p] : [];
  });
}

const DOCS = ["deep-knowledge", "skills", "agents"].flatMap(d => docs(path.join(ROOT, d))).map(p => ({
  rel: path.relative(ROOT, p).split(path.sep).join("/"),
  // Shell continuation lines belong to one command.
  body: fs.readFileSync(p, "utf8").replace(/\\\r?\n\s*/g, " "),
}));

/** Source of a script plus every local file it requires. */
function sourceOf(file, seen = new Set()) {
  if (seen.has(file)) return "";
  seen.add(file);
  const src = fs.readFileSync(file, "utf8");
  let out = src;
  for (const m of src.matchAll(/(?:require\(|from\s+|import\()\s*["'](\.{1,2}\/[^"']+)["']/g)) {
    const base = path.resolve(path.dirname(file), m[1]);
    const hit = [base, `${base}.js`, path.join(base, "index.js")].find(f => fs.existsSync(f) && fs.statSync(f).isFile());
    if (hit) out += sourceOf(hit, seen);
  }
  return out;
}

/** `--flag` spelled out, or its bare name as a string or property (parsed args). */
function knowsFlag(src, flag) {
  const name = flag.slice(2);
  const camel = name.replace(/-(\w)/g, (_, c) => c.toUpperCase());
  return new RegExp(`${flag}(?![\\w-])|["'\`]${name}["'\`]|\\.${camel}\\b`).test(src);
}

describe("commands named in skills, agents and deep-knowledge", () => {
  test("every {PLUGIN_ROOT} file exists", () => {
    const missing = [];
    for (const { rel, body } of DOCS)
      for (const [, ref] of body.matchAll(REF)) if (!fs.existsSync(path.join(ROOT, ref))) missing.push(`${rel}: ${ref}`);
    expect(missing).toEqual([]);
  });

  test("every flag passed to a plugin script is known to it", () => {
    const unknown = [];
    const sources = new Map();
    let checked = 0;
    for (const { rel, body } of DOCS)
      // Arguments end with the line, the code span or the next shell command.
      for (const m of body.matchAll(/\{plugin[-_]root\}\/([\w./-]+\.js)["']?([^\n`;|&]*)/gi)) {
        const file = path.join(ROOT, m[1]);
        if (!fs.existsSync(file)) continue;
        if (!sources.has(file)) sources.set(file, sourceOf(file));
        for (const [flag] of m[2].matchAll(/(?<![\w-])--[a-z][\w-]*/g)) {
          checked++;
          if (!knowsFlag(sources.get(file), flag)) unknown.push(`${rel}: ${m[1]} ${flag}`);
        }
      }
    expect(checked).toBeGreaterThan(100);
    expect(unknown).toEqual([]);
  });

  test("every subcommand passed to a plugin script is known to it", () => {
    const unknown = [];
    let checked = 0;
    for (const { rel, body } of DOCS)
      for (const [, ref, word] of body.matchAll(/node\s+"?\{plugin[-_]root\}\/([\w./-]+\.js)["']?[ \t]+([a-z][\w-]*)(?![\w./:])/gi)) {
        const file = path.join(ROOT, ref);
        if (!fs.existsSync(file)) continue;
        checked++;
        // A string, or the key of a command table (`status({ cwd }) {`).
        if (!new RegExp(`["'\`]${word}["'\`]|^\\s*(?:async )?${word}\\(`, "m").test(sourceOf(file))) unknown.push(`${rel}: ${ref} ${word}`);
      }
    expect(checked).toBeGreaterThan(80);
    expect(unknown).toEqual([]);
  });

  test("every plugin MCP tool named is registered", () => {
    const servers = ["mcp-server/index.js", "mcp-server/ship/server.js", "mcp-server/issues/server.js"]
      .map(f => fs.readFileSync(path.join(ROOT, f), "utf8")).join("\n");
    const named = DOCS.flatMap(({ rel, body }) =>
      [...body.matchAll(/mcp__plugin_devops_dotclaude__([a-z_]+)/g)].map(m => [rel, m[1]]));
    expect(named.length).toBeGreaterThan(20);
    expect(named.filter(([, t]) => !servers.includes(`"${t}"`)).map(n => n.join(": "))).toEqual([]);
  });

  test("a numbered § of another doc is one of its numbered headings", () => {
    const missing = [];
    let checked = 0;
    for (const { rel, body } of DOCS)
      for (const [, ref, n] of body.matchAll(/\{plugin[-_]root\}\/([\w./-]+\.md)`?\)?\s*§\s?(\d+)\b/gi)) {
        const file = path.join(ROOT, ref);
        if (!fs.existsSync(file)) continue;
        checked++;
        if (!new RegExp(`^#{2,4} ${n}[. ]`, "m").test(fs.readFileSync(file, "utf8"))) missing.push(`${rel}: ${ref} § ${n}`);
      }
    expect(checked).toBeGreaterThan(5);
    expect(missing).toEqual([]);
  });

  test("a default stated for a ship limit is the one in the code", () => {
    const num = (file, name) => Number(
      new RegExp(`${name} = ([\\d_]+)`).exec(fs.readFileSync(path.join(ROOT, file), "utf8"))[1].replace(/_/g, ""));
    const limits = [
      [/`DOTCLAUDE_SHIP_DELEGATE_THRESHOLD`[^\d`]*default (\d+) k/g, num("hooks/lib/ship-delegate.js", "DEFAULT_THRESHOLD") / 1000],
      [/`checksTimeoutSec[^`]*` \(default (\d+)/g, num("mcp-server/ship/lib/github.js", "DEFAULT_CHECKS_TIMEOUT_SEC")],
      [/`ship_build`'s (\d+) s per-step/g, num("mcp-server/ship/tools/build.js", "DEFAULT_STEP_TIMEOUT_SEC")],
    ];
    for (const [re, real] of limits) {
      const said = DOCS.flatMap(({ rel, body }) => [...body.matchAll(re)].map(m => [rel, Number(m[1])]));
      expect(said.length, String(re)).toBeGreaterThan(0);
      expect(said.filter(([, v]) => v !== real), `code: ${real}`).toEqual([]);
    }
  });

  test("no doc runs Codex through /codex:rescue, which has no time limit", () => {
    const bad = DOCS.filter(({ body }) => /\*\*Automatically (?:run|invoke)\*\*\s+`\/codex:rescue`|\*\*Skill:\*\* `\/codex:rescue`/.test(body));
    expect(bad.map(d => d.rel)).toEqual([]);
  });

  test("every devops-config key is documented", () => {
    const all = fs.readFileSync(path.join(ROOT, "deep-knowledge/devops-config.md"), "utf8");
    const missing = Object.entries(SCHEMA).flatMap(([group, keys]) => {
      const section = all.split(/^### /m).find(s => s.startsWith(`\`${group}\``)) || "";
      return Object.keys(keys).filter(k => !section.includes(`\`${k}\``) && !all.includes(`\`${group}.${k}\``)).map(k => `${group}.${k}`);
    });
    expect(missing).toEqual([]);
  });
});
