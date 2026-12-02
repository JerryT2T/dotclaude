// #1288: a web hand-off in a Claude Projects thread reply (hearthbot
// post_message text) is caught before the turn ends.
import { describe, test, expect } from "vitest";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const STOP_HOOK = path.join(__dirname, "stop.guide.handoff.js");
const SESSION = "guide-handoff-thread-e2e";
const WAKE = '<wake reason="mention"><project id="chan_x" type="project"><thread ts="cmsg_a"><message trigger="true" from="human" trust="principal" id="cmsg_b">egress prüfen</message></thread></project></wake>';
// The verbatim trigger of the issue.
const SUPABASE = "Egress liegt bei 4,8 GB.\n\n**Was nun?**\n👉 In Supabase unter Org → Billing das Zyklusende prüfen. Liegt es nach dem 3. Dez., brauchst du Pro für diesen Monat";

function project() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "guide-handoff-thread-"));
  fs.mkdirSync(path.join(dir, ".claude"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".claude", "settings.json"),
    JSON.stringify({ enabledPlugins: { "devops@dotclaude": true } }));
  fs.mkdirSync(dir + "-tmp", { recursive: true });
  return dir;
}

function cleanup(dir) {
  for (const d of [dir, dir + "-tmp"]) { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} }
}

const tool = (name, input) => ({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "t" + Math.random(), name, input }] } });

function transcript(dir, ...entries) {
  const file = path.join(dir, "t.jsonl");
  const lines = [{ type: "user", message: { role: "user", content: [{ type: "text", text: WAKE }] } }, ...entries];
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  return file;
}

function stop(dir, transcriptPath) {
  const tmp = dir + "-tmp";
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [STOP_HOOK], { cwd: dir, env: { ...process.env, TMPDIR: tmp, TEMP: tmp, TMP: tmp } });
    let out = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (d) => { out += d; });
    child.on("error", reject);
    child.on("close", () => resolve(out));
    child.stdin.end(JSON.stringify({ session_id: SESSION, cwd: dir, stop_hook_active: false, transcript_path: transcriptPath }));
  });
}

describe("stop.guide.handoff in a Claude Projects thread (#1288)", () => {
  test("a 👉 dashboard step in post_message text blocks with the guide-or-blocker demand", async () => {
    const dir = project();
    try {
      const out = await stop(dir, transcript(dir, tool("mcp__hearthbot__post_message", { text: SUPABASE })));
      expect(out).toContain('"decision":"block"');
      expect(out).toContain("Supabase");
      expect(out).toContain("auto-guide");
      expect(out).toContain("Claude in Chrome");
    } finally { cleanup(dir); }
  });

  test("blocks also when a thread card widget follows the reply", async () => {
    const dir = project();
    try {
      const out = await stop(dir, transcript(dir,
        tool("mcp__hearthbot__post_message", { text: SUPABASE }),
        tool("mcp__hearthbot__post_widget", { widget: "show_widget", text: "✨✨✨ Egress geprüft ✨✨✨ · 🟩 done", input: { title: "completion_card_body", widget_code: "<div id=\"dc-card\"></div>" } })));
      expect(out).toContain('"decision":"block"');
    } finally { cleanup(dir); }
  });

  test("no hand-off in the reply → nothing", async () => {
    const dir = project();
    try {
      const out = await stop(dir, transcript(dir, tool("mcp__hearthbot__post_message", { text: "Egress liegt bei 4,8 GB.\n👉 „Umsetzen“ klicken" })));
      expect(out).toBe("");
    } finally { cleanup(dir); }
  });

  test("the turn already started auto-guide → nothing", async () => {
    const dir = project();
    try {
      const out = await stop(dir, transcript(dir,
        tool("mcp__hearthbot__post_message", { text: SUPABASE }),
        tool("Skill", { skill: "devops:auto-guide", args: "Supabase billing" })));
      expect(out).toBe("");
    } finally { cleanup(dir); }
  });
});
