import { describe, test, expect } from "vitest";
import { createRequire } from "node:module";

const { main } = createRequire(import.meta.url)("./pre.session.list.limit.js");

describe("pre.session.list.limit", () => {
  test("blocks list_sessions without a limit", () => {
    expect(main({ tool_input: {} }).block).toMatch(/limit/);
    expect(main({}).block).toMatch(/limit/);
    expect(main({ tool_input: { limit: 0 } }).block).toMatch(/limit/);
  });
  test("lets a bounded call through", () => {
    expect(main({ tool_input: { limit: 50 } })).toBeNull();
  });
});
