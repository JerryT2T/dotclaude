// #1502: a thread that was told to carry on does not end silently while its own work runs or its question is open.
import { beforeEach, describe, expect, test } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { main } = require("./pre.thread.silent.js");

const NOTE = '<relay from="coordinator" session="session_01TESTTESTTEST"><note>carry on</note></relay>';
const wake = (text) => `<wake reason="mention"><project id="chan_01T" type="project"><thread ts="cmsg_A"><message trigger="true" from="human" trust="principal" author="Dana" id="cmsg_C">${text}</message></thread></project></wake>`;
const DONE = "<task-notification>\n<task-id>b1</task-id>\n<status>completed</status>\n</task-notification>";
const user = (content) => ({ type: "user", message: { role: "user", content } });
let n = 0;
const use = (name, input = {}, result = "ok") => {
  const id = `t${++n}`;
  return [
    { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id, name, input }] } },
    { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: result }] } },
  ];
};
const START = () => use("Bash", { command: "npm run render", description: "Render the video", run_in_background: true }, "Command running in background with ID: b1. Output is being written to: x");
const post = (text) => use("mcp__hearthbot__post_message", { text });
let sid;
beforeEach(() => { sid = `silent-${Math.random().toString(36).slice(2)}`; });
const end = (...entries) => main({ session_id: sid, tool_name: "mcp__hearthbot__no_reply_needed", tool_input: {} }, { threadMode: "on", transcript: entries.flat().map((e) => JSON.stringify(e)).join("\n") });

describe("pre.thread.silent", () => {
  test("a background start after a carry-on note: the silent end is refused once, then passes", () => {
    const t = [user(NOTE), START()];
    expect(end(...t).block).toMatch(/still runs \(.*Render the video.*\).*ONE line/s);
    expect(end(...t)).toBeNull();
  });

  test("the same for the person's own carry-on, and for work of an earlier turn", () => {
    expect(end(user(wake("start it")), START(), post("Started."), user(wake("carry on")), use("Read"))).not.toBeNull();
  });

  test("an unanswered question counts, one the person wrote after does not", () => {
    const q = [user(wake("hi")), post("Done.\n\nShall I delete the old folder?"), user(NOTE), use("Read")];
    expect(end(...q).block).toMatch(/question to the person is still unanswered/);
    expect(end(user(wake("hi")), post("Shall I?"), user(wake("yes")), post("Done."), user(NOTE), use("Read"))).toBeNull();
    expect(end(user(wake("hi")), post("Shall I?"), user(wake("yes")), use("Read"))).toBeNull();
  });

  test("a turn that posted, nothing open, and a machine turn pass at once", () => {
    expect(end(user(NOTE), START(), post("The render runs for about 5 minutes, I report back."))).toBeNull();
    expect(end(user(NOTE), use("Read"))).toBeNull();
    expect(end(user(NOTE), START(), post("Runs."), user(DONE.replace("b1", "b9")), use("Read"))).toBeNull();
    expect(end(user(NOTE), START(), user(DONE), user(NOTE), use("Read"))).toBeNull();
  });

  test("outside a thread and for a subagent nothing happens", () => {
    const hook = { session_id: sid, tool_name: "mcp__hearthbot__no_reply_needed", tool_input: {} };
    const transcript = [user(NOTE), START()].flat().map((e) => JSON.stringify(e)).join("\n");
    expect(main(hook, { threadMode: "off", transcript })).toBeNull();
    expect(main({ ...hook, agent_id: "a" }, { threadMode: "on", transcript })).toBeNull();
  });
});
