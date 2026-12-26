import { createRequire } from "node:module";
import { describe, test, expect } from "vitest";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import TITLE_SCHEME_MOD from "../lib/title-scheme.js";
const require = createRequire(import.meta.url);

// F5 end to end through the real Stop hook: a turn that ends WITHOUT a card
// while the session title is still the bare "⏳ " is blocked once with the
// exact rename to "👉 ➜ ⚡ …". A batch title (a batch turn without
// a card is intended), a waiting concept and a running ship stay untouched,
// and the follow-up stop always passes — never a loop.
const STOP_HOOK = path.join(__dirname, "stop.flow.guard.js");
const SESSION = "interrupted-title-e2e";

function project() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "interrupted-title-"));
  fs.mkdirSync(path.join(dir, ".claude"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".claude", "settings.json"),
    JSON.stringify({ enabledPlugins: { "devops@dotclaude": true } }));
  fs.mkdirSync(dir + "-tmp", { recursive: true });
  return dir;
}

function cleanup(dir) {
  for (const d of [dir, dir + "-tmp"]) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* best-effort temp cleanup */ } }
}

/** A short chat turn (no tools, no substantial prose) with `title` as the sidebar title. */
function transcript(dir, title) {
  const p = path.join(dir, "transcript.jsonl");
  const lines = [
    { type: "user", message: { role: "user", content: "kurze Frage" } },
    { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Ja." }] } },
  ];
  if (title !== null) lines.push({ type: "custom-title", customTitle: title, sessionId: SESSION });
  fs.writeFileSync(p, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  return p;
}

/** Agent launch text as the harness writes it (id swapped for the fixture's). */
const AGENT_ID = "a75d674f7108dd6c8";
const AGENT_LAUNCH_TEXT =
  "Async agent launched successfully.\nagentId: " + AGENT_ID +
  " (internal ID - do not mention to user.)\nThe agent is working in the background.";
const BASH_BG_TEXT =
  "Command running in background with ID: b68oycrr6. Output is being written to: " +
  "C:\\Temp\\tasks\\b68oycrr6.output. You will be notified when it completes.";

/**
 * #833: a card-less turn that answers a task notification. A background agent
 * was launched and its notification arrived (so it is closed); `result` is the
 * text the notification carries; `bash` keeps a backgrounded command open.
 */
function notificationTranscript(dir, title, { result = "Agent finished.", bash = false, bashCmd = "npm test" } = {}) {
  const p = path.join(dir, "transcript.jsonl");
  const use = (id, name, input) => ({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id, name, input }] } });
  const res = (id, text) => ({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: [{ type: "text", text }] }] } });
  const lines = [
    { type: "user", message: { role: "user", content: "ship it" } },
    use("toolu_1", "Agent", { subagent_type: "general-purpose", run_in_background: true, description: "Delegated ship", prompt: "x" }),
    res("toolu_1", AGENT_LAUNCH_TEXT),
  ];
  if (bash) {
    lines.push(use("toolu_2", "Bash", { command: bashCmd, description: "Run the suite", run_in_background: true }));
    lines.push(res("toolu_2", BASH_BG_TEXT));
  }
  const note = "<task-notification>\n<task-id>" + AGENT_ID + "</task-id>\n<status>completed</status>\n" +
    "<summary>Agent finished</summary>\n<result>" + result + "</result>\n</task-notification>";
  lines.push({ type: "queue-operation", operation: "enqueue", content: note });
  lines.push({ type: "user", message: { role: "user", content: note } });
  lines.push({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Fertig." }] } });
  lines.push({ type: "custom-title", customTitle: title, sessionId: SESSION });
  fs.writeFileSync(p, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  return p;
}

function setFlag(dir, name) {
  fs.writeFileSync(path.join(dir + "-tmp", `dotclaude-devops-${name}-${SESSION}`), new Date().toISOString());
}

function stop(dir, extra = {}) {
  const tmp = dir + "-tmp";
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [STOP_HOOK], {
      cwd: dir,
      env: { ...process.env, TMPDIR: tmp, TEMP: tmp, TMP: tmp },
    });
    let out = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (d) => { out += d; });
    child.on("error", reject);
    child.on("close", () => resolve(out));
    child.stdin.end(JSON.stringify({ session_id: SESSION, cwd: dir, stop_hook_active: false, ...extra }));
  });
}

describe("stop.flow.guard — F5 interrupted title", () => {
  test("a bare ⏳ title at a card-less turn end → one block with the exact Interrupted rename", async () => {
    const dir = project();
    try {
      const transcript_path = transcript(dir, "⏳ Refactor");
      const out = await stop(dir, { transcript_path });
      expect(out).toMatch(/"decision":"block"/);
      const reason = JSON.parse(out).reason;
      expect(reason).toContain('mcp__ccd_session_mgmt__set_session_title {session_id:"self", title:' + JSON.stringify("👉 ➜ ⚡ Refactor") + "}");
      expect(reason).toMatch(/no get_session/);
      expect(reason).toMatch(/no card/);
      expect(reason).not.toContain("render_completion_card");
      // The follow-up stop passes even though the transcript still says ⏳ — no loop.
      expect(await stop(dir, { transcript_path, stop_hook_active: true })).toBe("");
      // The marker is consumed: a later card-less turn on a bare ⏳ is renamed again.
      expect(await stop(dir, { transcript_path })).toMatch(/👉 ➜ ⚡ Refactor/);
    } finally {
      cleanup(dir);
    }
  });

  test("a card-less notification turn while another background agent still runs → never Interrupted", async () => {
    const dir = project();
    try {
      const p = notificationTranscript(dir, "⏳ Refactor");
      // A second agent, launched before and never notified: work continues.
      const lines = fs.readFileSync(p, "utf8").trim().split("\n").map((l) => JSON.parse(l));
      const second = "a1e64673538029e08";
      lines.splice(3, 0,
        { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_9", name: "Agent", input: { subagent_type: "devops:builder", run_in_background: true, description: "Overview", prompt: "x" } }] } },
        { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_9", content: [{ type: "text", text: AGENT_LAUNCH_TEXT.replace(AGENT_ID, second) }] }] } });
      fs.writeFileSync(p, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
      expect(await stop(dir, { transcript_path: p })).not.toContain("➜ ⚡");
    } finally {
      cleanup(dir);
    }
  });

  test("the concept's working prefix is never renamed to Interrupted", async () => {
    const dir = project();
    try {
      expect(await stop(dir, { transcript_path: transcript(dir, "⏳ ➜ 🧭 Refactor") })).not.toContain("➜ ⚡");
    } finally {
      cleanup(dir);
    }
  });

  test("the legacy worded hourglass is treated as bare work too", async () => {
    const dir = project();
    try {
      const out = await stop(dir, { transcript_path: transcript(dir, "⏳ Working – Refactor") });
      expect(out).toContain("👉 ➜ ⚡ Refactor");
    } finally {
      cleanup(dir);
    }
  });

  test("batch, a waiting concept, a running ship and every named state stay untouched", async () => {
    for (const title of [
      "👉 ➜ 📚 Ideen", "📥 Batch – Ideen",
      "👉 ➜ 🧭 Billing", "🧭 Concept – Billing", "⏳ ➜ 🧭 Billing",
      "⏳ ➜ 🚀 Login-Fix", "🚀 Shipping – Login-Fix",
      "🟩 ➜ 🚀 Login-Fix", "👉 ➜ ⚡ Refactor",
      "Plain title",
    ]) {
      const dir = project();
      try {
        expect(await stop(dir, { transcript_path: transcript(dir, title) }), title).toBe("");
      } finally {
        cleanup(dir);
      }
    }
  });

  // #1382: a card set `⏳ ➜ 🤖🤖🤖 <title>` for pending work; the work ended and a later turn
  // closed without a card — the stale pending head must not stay.
  test("#1382: a stale pending Team head at a card-less turn end is replaced, never kept", async () => {
    const dir = project();
    try {
      const out = await stop(dir, { transcript_path: transcript(dir, "⏳ ➜ 🤖🤖🤖 Refactor") });
      expect(out).toMatch(/"decision":"block"/);
      const reason = JSON.parse(out).reason;
      expect(reason).toContain("title:" + JSON.stringify("👉 ➜ ⚡ Refactor"));
      expect(reason).not.toContain("⏳ ➜");
    } finally {
      cleanup(dir);
    }
    // An earlier settled outcome (🟩 card) with a dead agent is no proof the pending work finished: ⚡, not 🟩.
    const dir2 = project();
    try {
      const p = transcript(dir2, "⏳ ➜ 🤖🤖🤖 Refactor");
      const lines = fs.readFileSync(p, "utf8").trim().split("\n");
      lines.splice(1, 0, JSON.stringify({ type: "custom-title", customTitle: "🟩 ➜ 🚀 Refactor", sessionId: SESSION }));
      fs.writeFileSync(p, lines.join("\n") + "\n");
      const reason2 = JSON.parse(await stop(dir2, { transcript_path: p })).reason;
      expect(reason2).toContain("title:" + JSON.stringify("👉 ➜ ⚡ Refactor"));
      expect(reason2).not.toContain("title:" + JSON.stringify("🟩 ➜ 🚀 Refactor"));
    } finally {
      cleanup(dir2);
    }
  });

  test("#1382: a Team head stays while background work of the session is still live", async () => {
    const dir = project();
    try {
      const p = notificationTranscript(dir, "⏳ ➜ 🤖🤖🤖 Refactor", { bash: true, bashCmd: "ng serve --port 4200" });
      expect(await stop(dir, { transcript_path: p })).not.toContain("⏳ ➜ 🤖🤖🤖 Refactor\"");
    } finally {
      cleanup(dir);
    }
  });

  test("no title in the transcript (terminal) or a rendered card → nothing", async () => {
    const dir = project();
    try {
      expect(await stop(dir, { transcript_path: transcript(dir, null) })).toBe("");
      setFlag(dir, "card-rendered");
      expect(await stop(dir, { transcript_path: transcript(dir, "⏳ Refactor") })).not.toContain("➜ ⚡");
    } finally {
      cleanup(dir);
    }
  });

  test("a silent tick never renames", async () => {
    const dir = project();
    try {
      setFlag(dir, "silent-turn");
      expect(await stop(dir, { transcript_path: transcript(dir, "⏳ Refactor") })).toBe("");
    } finally {
      cleanup(dir);
    }
  });

  // #1156: a released run's follow-up left `pending`; the title went to ⏳ Team.
  // Its last task's notification ends card-less → back to Released, not Interrupted.
  // `card`: the follow-up turn that left ⏳ closed with a card naming its pending task.
  const withEarlierTitle = (p, earlier, status = "completed", card = true) => {
    const lines = fs.readFileSync(p, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const render = { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_r", name: "mcp__plugin_devops_dotclaude__render_completion_card", input: {} }] } };
    // [prompt, launch, launch result, (render), …note]
    if (card) lines.splice(3, 0, render);
    lines.splice(0, 0, { type: "custom-title", customTitle: earlier, sessionId: SESSION },
      { type: "custom-title", customTitle: "👉 ➜ ❓ Refactor", sessionId: SESSION });
    const out = lines.map((l) => JSON.stringify(l)).join("\n").replace(/<status>completed<\/status>/g, `<status>${status}</status>`);
    fs.writeFileSync(p, out + "\n");
    return p;
  };

  test("#1156: a cleanly finished last task restores the session's settled title, never Interrupted", async () => {
    const dir = project();
    try {
      const p = withEarlierTitle(notificationTranscript(dir, "⏳ ➜ 🤖🤖🤖 Refactor"), "🟩 ➜ 🚀 Refactor");
      const out = await stop(dir, { transcript_path: p });
      expect(out).toMatch(/"decision":"block"/);
      const reason = JSON.parse(out).reason;
      expect(reason).toContain("title:" + JSON.stringify("🟩 ➜ 🚀 Refactor"));
      expect(reason).not.toContain("➜ ⚡");
    } finally {
      cleanup(dir);
    }
  });

  // Review 2026-11-19: a typed task that never got a card is unfinished work — its
  // background job finishing must not bring back the older Released title.
  test("#1156: without a card since the last typed prompt the title stays Interrupted", async () => {
    const dir = project();
    try {
      const p = withEarlierTitle(notificationTranscript(dir, "⏳ ➜ 🤖 Refactor"), "🟩 ➜ 🚀 Refactor", "completed", false);
      expect(await stop(dir, { transcript_path: p })).toContain("👉 ➜ ⚡ Refactor");
    } finally {
      cleanup(dir);
    }
  });

  test("#1156: a failed or killed last task keeps Interrupted", async () => {
    for (const status of ["failed", "killed"]) {
      const dir = project();
      try {
        const p = withEarlierTitle(notificationTranscript(dir, "⏳ ➜ 🤖🤖🤖 Refactor"), "🟩 ➜ 🚀 Refactor", status);
        expect(await stop(dir, { transcript_path: p }), status).toContain("👉 ➜ ⚡ Refactor");
      } finally {
        cleanup(dir);
      }
    }
  });

  test("#833: a Team ⏳ on a card-less notification turn takes the ship result's titlePrefix", async () => {
    const dir = project();
    try {
      const result = 'Done.\n```json\n{"status":"done","titlePrefix":"🟩 ➜ 🚀 "}\n```';
      const out = await stop(dir, { transcript_path: notificationTranscript(dir, "⏳ ➜ 🤖🤖🤖 Refactor", { result }) });
      expect(out).toMatch(/"decision":"block"/);
      expect(JSON.parse(out).reason).toContain("title:" + JSON.stringify("🟩 ➜ 🚀 Refactor"));
    } finally {
      cleanup(dir);
    }
  });

  test("#833: a Shipping ⏳ without a ship result in the transcript → Interrupted", async () => {
    const dir = project();
    try {
      const out = await stop(dir, { transcript_path: notificationTranscript(dir, "⏳ ➜ 🚀 Login-Fix") });
      expect(out).toMatch(/"decision":"block"/);
      expect(JSON.parse(out).reason).toContain("title:" + JSON.stringify("👉 ➜ ⚡ Login-Fix"));
    } finally {
      cleanup(dir);
    }
  });

  test("#833: a ⏳ title stays while a background command of the session is still open", async () => {
    const dir = project();
    try {
      const out = await stop(dir, { transcript_path: notificationTranscript(dir, "⏳ ➜ 🚀 Login-Fix", { bash: true }) });
      expect(out).not.toContain("set_session_title");
      expect(out).not.toContain("➜ ⚡");
    } finally {
      cleanup(dir);
    }
  });
  test("#964: only a dev server open in the background → the ⏳ title drops like an idle end", async () => {
    const dir = project();
    try {
      const out = await stop(dir, { transcript_path: notificationTranscript(dir, "⏳ ➜ 🤖🤖🤖 Refactor", { bash: true, bashCmd: "ng serve --port 4200" }) });
      expect(out).toMatch(/"decision":"block"/);
      expect(JSON.parse(out).reason).toContain("title:" + JSON.stringify("👉 ➜ ⚡ Refactor"));
    } finally {
      cleanup(dir);
    }
  });
});

// #1199: a turn that ends deliberately waiting on its own live work is neither
// interrupted nor owes a card; only a turn with no live work and no end state is.
describe("stop.flow.guard — waiting on own live work (#1199)", () => {
  /** "ship it" → edits → a backgrounded dev server + a Monitor on it → "Warte auf den Dev-Server." */
  function waitingTranscript(dir, { monitor = true, bash = true } = {}) {
    const p = path.join(dir, "transcript.jsonl");
    const use = (id, name, input) => ({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id, name, input }] } });
    const res = (id, text) => ({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: [{ type: "text", text }] }] } });
    const lines = [
      { type: "user", message: { role: "user", content: "ship it" } },
      use("toolu_e", "Edit", { file_path: path.join(dir, "a.js"), old_string: "a", new_string: "b" }),
      res("toolu_e", "ok"),
    ];
    if (bash) lines.push(use("toolu_b", "Bash", { command: "ng serve", description: "Start the dev server", run_in_background: true }), res("toolu_b", BASH_BG_TEXT));
    if (monitor) lines.push(use("toolu_m", "Monitor", { description: "wait for ng serve ready" }), res("toolu_m", "Monitor armed."));
    lines.push({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Warte auf den Dev-Server." }] } });
    lines.push({ type: "custom-title", customTitle: "⏳ ➜ 🚀 Starscape-Stage", sessionId: SESSION });
    lines.push({ type: "custom-title", customTitle: "⏳ Starscape-Stage", sessionId: SESSION });
    fs.writeFileSync(p, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    return p;
  }

  test("a live Monitor + backgrounded Bash at turn end → no Interrupted, no card demand", async () => {
    const dir = project();
    try {
      setFlag(dir, "work-happened");
      const out = await stop(dir, { transcript_path: waitingTranscript(dir) });
      expect(out).toBe("");
    } finally {
      cleanup(dir);
    }
  });

  test("a Monitor armed this turn alone also counts as waiting", async () => {
    const dir = project();
    try {
      setFlag(dir, "work-happened");
      expect(await stop(dir, { transcript_path: waitingTranscript(dir, { bash: false }) })).toBe("");
    } finally {
      cleanup(dir);
    }
  });

  test("no live work and no end state → the card is still owed / Interrupted still set", async () => {
    const dir = project();
    try {
      setFlag(dir, "work-happened");
      const out = await stop(dir, { transcript_path: waitingTranscript(dir, { bash: false, monitor: false }) });
      expect(out).toMatch(/"decision":"block"/);
      const plain = project();
      try {
        expect(await stop(plain, { transcript_path: transcript(plain, "⏳ Refactor") })).toContain("👉 ➜ ⚡ Refactor");
      } finally {
        cleanup(plain);
      }
    } finally {
      cleanup(dir);
    }
  });
});

// #1178: an autonomous do-run with open run-contract obligations never ends a turn idle.
describe("stop.flow.guard — autonomous run idle with open obligations (#1178)", () => {
  const RC = require("../lib/run-contract.js");
  function autonomousProject() {
    const dir = project();
    RC.arm(dir, { mode: "prompt", flow: "autonomous", ship: "auto", passes: ["harden"], sessionId: SESSION });
    RC.record(dir, { k: "skill", name: "auto-agents" });
    RC.record(dir, { k: "edit" });
    return dir;
  }
  /** The last background agent reported, the orchestrator ended with plain text. */
  function idleTranscript(dir, { agentOpen = false, wake = false } = {}) {
    const p = notificationTranscript(dir, "⏳ ➜ 🤖 Nachtlauf");
    const lines = fs.readFileSync(p, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const at = lines.length - 2; // before the closing assistant text + title
    if (agentOpen) {
      lines.splice(3, 0,
        { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_9", name: "Agent", input: { subagent_type: "devops:core", run_in_background: true, description: "x", prompt: "x" } }] } },
        { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_9", content: [{ type: "text", text: AGENT_LAUNCH_TEXT.replace(AGENT_ID, "a1e64673538029e08") }] }] } });
    }
    if (wake) lines.splice(at, 0, { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_w", name: "ScheduleWakeup", input: { delaySeconds: 1200 } }] } });
    fs.writeFileSync(p, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    return p;
  }

  test("open Harden, nothing running, nothing armed → block naming the next obligation", async () => {
    const dir = autonomousProject();
    try {
      const out = await stop(dir, { transcript_path: idleTranscript(dir) });
      expect(out).toMatch(/"decision":"block"/);
      const reason = JSON.parse(out).reason;
      expect(reason).toMatch(/AUTONOMOUS RUN STILL OPEN/);
      expect(reason).toMatch(/auto-harden/);
      // the follow-up stop passes — never a loop
      expect(await stop(dir, { transcript_path: idleTranscript(dir), stop_hook_active: true })).not.toMatch(/AUTONOMOUS/);
    } finally {
      cleanup(dir);
    }
  });

  test("a live background agent or an armed wake-up → not blocked for that", async () => {
    for (const opt of [{ agentOpen: true }, { wake: true }]) {
      const dir = autonomousProject();
      try {
        expect(await stop(dir, { transcript_path: idleTranscript(dir, opt) })).not.toMatch(/AUTONOMOUS RUN STILL OPEN/);
      } finally {
        cleanup(dir);
      }
    }
  });

  test("a wake-up armed in an earlier turn counts until it is due", async () => {
    for (const [ago, blocked] of [[60_000, false], [3_600_000, true]]) {
      const dir = autonomousProject();
      try {
        const p = idleTranscript(dir);
        const armed = { type: "assistant", timestamp: new Date(Date.now() - ago).toISOString(), message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_w", name: "ScheduleWakeup", input: { delaySeconds: 1200 } }] } };
        fs.writeFileSync(p, JSON.stringify(armed) + "\n" + fs.readFileSync(p, "utf8"));
        expect(/AUTONOMOUS RUN STILL OPEN/.test(await stop(dir, { transcript_path: p }))).toBe(blocked);
      } finally {
        cleanup(dir);
      }
    }
  });

  test("an interactive run is not blocked for that", async () => {
    const dir = project();
    try {
      RC.arm(dir, { mode: "prompt", flow: "interactive", ship: "auto", passes: ["harden"], sessionId: SESSION });
      RC.record(dir, { k: "skill", name: "auto-agents" });
      RC.record(dir, { k: "edit" });
      expect(await stop(dir, { transcript_path: idleTranscript(dir) })).not.toMatch(/AUTONOMOUS RUN STILL OPEN/);
    } finally {
      cleanup(dir);
    }
  });
});
