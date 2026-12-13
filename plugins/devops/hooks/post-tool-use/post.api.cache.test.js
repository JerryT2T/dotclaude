import { describe, test, expect } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { main, touchesApi } = require("./post.api.cache.js");

const edit = (file, text, extra = {}) => ({
  tool_name: "Edit",
  tool_input: { file_path: file, new_string: text },
  session_id: `test-pc-${Math.random().toString(36).slice(2)}`,
  ...extra,
});

describe("post.api.cache (#1350)", () => {
  test("API request code is detected", () => {
    expect(touchesApi(edit("server/brain/claude_brain.py", "resp = client.messages.create(model=m, tools=t)"))).toBe(true);
    expect(touchesApi(edit("src/api.ts", 'fetch("https://api.anthropic.com/v1/messages", opts)'))).toBe(true);
    expect(touchesApi({ tool_name: "Write", tool_input: { file_path: "a.js", content: "{ cache_control: { type: 'ephemeral' } }" } })).toBe(true);
  });

  test("prose, tests and unrelated code stay silent", () => {
    expect(touchesApi(edit("docs/api.md", "call messages.create( here"))).toBe(false);
    expect(touchesApi(edit("src/api.test.js", "client.messages.create("))).toBe(false);
    expect(touchesApi(edit("src/x.js", "const messages = []; messages.push(x)"))).toBe(false);
    expect(touchesApi({ tool_name: "Bash", tool_input: { command: "messages.create(" } })).toBe(false);
  });

  test("the reminder goes out once per context", () => {
    const hook = edit("src/brain.js", "await client.messages.create({ system, tools })");
    const first = main(hook);
    expect(first.context).toMatch(/^\[prompt-cache\]/);
    expect(first.context).toMatch(/\(model, prompt kind\)/);
    expect(first.context).toMatch(/cache_read_input_tokens > 0/);
    expect(main(hook)).toBeNull();
    // A subagent is its own context.
    expect(main({ ...hook, agent_id: "a1" })).not.toBeNull();
  });
});
