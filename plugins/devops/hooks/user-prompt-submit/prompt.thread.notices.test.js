/** prompt.thread.notices — SessionStart notices stay out of a thread; Desktop and terminal sessions are untouched. */
import { describe, test, expect } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import hook from "./prompt.thread.notices.js";

const HOOK = path.join(path.dirname(fileURLToPath(import.meta.url)), "prompt.thread.notices.js");
const run = (payload) => spawnSync(process.execPath, [HOOK], { input: JSON.stringify(payload), encoding: "utf8" });

describe("decide", () => {
  test("thread with the feature, first time -> the one-line instruction", () => {
    expect(hook.decide({ mode: "on", said: false })).toBe(hook.LINE);
    expect(hook.LINE).toMatch(/Do not post them into this thread/);
  });
  test("thread already told -> silent", () => {
    expect(hook.decide({ mode: "on", said: true })).toBeNull();
  });
  test("Desktop / terminal session (mode off) and feature-off thread (quiet) -> silent", () => {
    expect(hook.decide({ mode: "off", said: false })).toBeNull();
    expect(hook.decide({ mode: "quiet", said: false })).toBeNull();
  });
});

describe("prNotice", () => {
  test("thread gets the PR line once; Desktop / quiet gets nothing", () => {
    expect(hook.prNotice({ mode: "on", said: false })).toBe(hook.PR_LINE);
    expect(hook.PR_LINE).toMatch(/gh pr create/);
    expect(hook.prNotice({ mode: "on", said: true })).toBeNull();
    expect(hook.prNotice({ mode: "off", said: false })).toBeNull();
    expect(hook.prNotice({ mode: "quiet", said: false })).toBeNull();
  });
});

describe("hint and blockCheck texts", () => {
  const base = { mode: "on", projectId: "chan_01T1TTTTTTTTTTTTTTTTTTTT", remote: false, checked: false, value: "local-first", version: 1, lang: "en", pluginRoot: "/pr" };
  test("the setup hint names the real places and no project Plugins tab (de + en)", () => {
    for (const lang of ["de", "en"]) {
      const t = hook.HINT_TEXT[lang];
      expect(t).not.toMatch(/Projek\w*einstellungen > Plugins|Project settings > Plugins/);
      expect(t).not.toMatch(/—|;/);
    }
    expect(hook.HINT_TEXT.en).toMatch(/enabled once for your claude\.ai account under Plugins/);
    expect(hook.HINT_TEXT.en).toMatch(/Project settings > Memory > Project instructions/);
    expect(hook.HINT_TEXT.en).toMatch(/Environment > "Your computer"/);
    expect(hook.HINT_TEXT.de).toMatch(/Projekteinstellungen > Gedächtnis > Projektanweisungen/);
    expect(hook.HINT_TEXT.de).toMatch(/Umgebung > „Dein Computer“/);
  });
  test("hint tells the model to run the script for the location block and read the FIRST fenced block", () => {
    const t = hook.hint({ mode: "on", projectId: "chan_01T1TTTTTTTTTTTTTTTTTTTT", hinted: false, remote: false, lang: "en", pluginRoot: "/pr" });
    expect(t).toContain('node "/pr/scripts/thread-location.js" block --project chan_01T1TTTTTTTTTTTTTTTTTTTT');
    expect(t).toMatch(/FIRST fenced block/);
  });
  test("hint stays silent when hinted, remote, feature off or no id", () => {
    const o = { mode: "on", projectId: "chan_01T1TTTTTTTTTTTTTTTTTTTT", hinted: false, remote: false };
    expect(hook.hint({ ...o, hinted: true })).toBeNull();
    expect(hook.hint({ ...o, remote: true })).toBeNull();
    expect(hook.hint({ ...o, mode: "quiet" })).toBeNull();
    expect(hook.hint({ ...o, projectId: null })).toBeNull();
  });
  test("blockCheck names the marker line of the value and version, with the script as the text source", () => {
    const t = hook.blockCheck(base);
    expect(t).toContain("Where threads run (devops local-first, v1)");
    expect(t).toMatch(/another value or an older version/);
    expect(t).toContain('node "/pr/scripts/thread-location.js" block --project chan_01T1TTTTTTTTTTTTTTTTTTTT');
    expect(t).toMatch(/nothing else checks it/);
  });
  test("blockCheck for cloud-first asks for its own block", () => {
    expect(hook.blockCheck({ ...base, value: "cloud-first" })).toContain("Where threads run (devops cloud-first, v1)");
  });
  test("the person copies nothing: hint and blockCheck send the coordinator the update request first", () => {
    const cmd = 'node "/pr/scripts/thread-location.js" request --project chan_01T1TTTTTTTTTTTTTTTTTTTT';
    const h = hook.hint({ mode: "on", projectId: "chan_01T1TTTTTTTTTTTTTTTTTTTT", hinted: false, remote: false, lang: "de", pluginRoot: "/pr" });
    const b = hook.blockCheck(base);
    for (const t of [h, b]) {
      expect(t).toContain(cmd);
      expect(t).toContain('send_message to "@parent"');
      expect(t).toMatch(/Only when no route reaches the coordinator/);
    }
    expect(h).toContain(hook.setupSentText("de"));
    expect(h.indexOf(cmd)).toBeLessThan(h.indexOf(hook.setupSentText("de")));
    expect(b).toContain(hook.SENT_TEXT.en);
    expect(b).toContain("`devops text (v");
    expect(hook.setupSentText("de")).not.toMatch(/Text zeigen/);
  });
  test("blockCheck: silent when checked, remote, off or no project", () => {
    expect(hook.blockCheck({ ...base, checked: true })).toBeNull();
    expect(hook.blockCheck({ ...base, remote: true })).toBeNull();
    expect(hook.blockCheck({ ...base, mode: "off" })).toBeNull();
    expect(hook.blockCheck({ ...base, projectId: "" })).toBeNull();
  });
  test("the block texts exist in de and en without dashes or semicolons", () => {
    for (const s of [hook.BLOCK_TEXT.en("devops ask, v1"), hook.BLOCK_TEXT.de("devops ask, v1")]) {
      expect(s).not.toMatch(/—|;/);
    }
    expect(hook.BLOCK_TEXT.de("x")).toMatch(/„Text zeigen“|Text zeigen/);
  });
});

describe("nameProject: a readable name for the Home pane", () => {
  const seen = createRequire(import.meta.url)("../lib/thread-seen.js");
  const mk = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "thread-name-")));

  test("the folder of the first local thread is recorded once; a later folder and a cloud container change nothing", () => {
    const home = mk();
    const folder = path.join(mk(), "verse-app");
    fs.mkdirSync(path.join(folder, ".git"), { recursive: true });
    const parent = mk(); // no git repository: a folder that holds several projects
    try {
      expect(hook.nameProject({ seen, projectId: "chan_01N1TTTTTTTTTTTTTTTTTTTT", remote: false, cwd: parent, home })).toBe("");
      expect(seen.projectName("chan_01N1TTTTTTTTTTTTTTTTTTTT", home)).toBe("");
      expect(hook.nameProject({ seen, projectId: "chan_01N1TTTTTTTTTTTTTTTTTTTT", remote: true, cwd: folder, home })).toBe("");
      expect(seen.projectName("chan_01N1TTTTTTTTTTTTTTTTTTTT", home)).toBe("");
      expect(hook.nameProject({ seen, projectId: "chan_01N1TTTTTTTTTTTTTTTTTTTT", remote: false, cwd: folder, home })).toBe("verse-app");
      expect(seen.projectName("chan_01N1TTTTTTTTTTTTTTTTTTTT", home)).toBe("verse-app");
      expect(hook.nameProject({ seen, projectId: "chan_01N1TTTTTTTTTTTTTTTTTTTT", remote: false, cwd: os.tmpdir(), home })).toBe("");
      expect(seen.projectName("chan_01N1TTTTTTTTTTTTTTTTTTTT", home)).toBe("verse-app");
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(path.dirname(folder), { recursive: true, force: true });
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });

  test("a name the user gave stays, and the other maps of the file survive", () => {
    const home = mk();
    try {
      seen.markProjectHinted("chan_01N2TTTTTTTTTTTTTTTTTTTT", { home });
      seen.markBlockChecked("chan_01N2TTTTTTTTTTTTTTTTTTTT", "local-first@v1", { home });
      expect(seen.setProjectName("chan_01N2TTTTTTTTTTTTTTTTTTTT", "  Verse\tCompanion  ", { home })).toBe(true);
      expect(hook.nameProject({ seen, projectId: "chan_01N2TTTTTTTTTTTTTTTTTTTT", remote: false, cwd: os.tmpdir(), home })).toBe("");
      expect(seen.projectName("chan_01N2TTTTTTTTTTTTTTTTTTTT", home)).toBe("Verse Companion");
      expect(seen.projectHinted("chan_01N2TTTTTTTTTTTTTTTTTTTT", home)).toBe(true);
      expect(seen.blockChecked("chan_01N2TTTTTTTTTTTTTTTTTTTT", home)).toBe("local-first@v1");
      expect(seen.setProjectName("chan_01N2TTTTTTTTTTTTTTTTTTTT", "   ", { home })).toBe(false);
      expect(seen.setProjectName("chan_01N2TTTTTTTTTTTTTTTTTTTT", "x".repeat(90), { home })).toBe(true);
      expect(seen.projectName("chan_01N2TTTTTTTTTTTTTTTTTTTT", home)).toHaveLength(seen.NAME_MAX);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("process", () => {
  test("a typed Desktop prompt prints nothing", () => {
    const r = run({ session_id: "thread-notices-desktop", prompt: "hello", cwd: process.cwd() });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("");
  });
});

test("the setup hint of a first prompt comes in the person's language, before any module stored it", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "thread-lang-"));
  try {
    fs.mkdirSync(path.join(dir, ".claude", "plugins"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".claude", "plugins", ".channels.json"), JSON.stringify({ dotclaude: "alpha" }));
    const env = { ...process.env, HOME: dir, USERPROFILE: dir, TMPDIR: dir, TEMP: dir, TMP: dir, DOTCLAUDE_OS_LOCALE: "de", CLAUDE_CODE_REMOTE: "" };
    const prompt = '<wake reason="mention">\n<project id="chan_01L1TTTTTTTTTTTTTTTTTTTT" type="project">\n<message trigger="true" from="human" trust="principal" id="cmsg_1">mach weiter</message>\n</project>\n</wake>';
    const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ session_id: "lang-1", cwd: dir, prompt }), encoding: "utf8", env });
    expect(r.stdout).toContain("Einrichtung für dieses Projekt");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
