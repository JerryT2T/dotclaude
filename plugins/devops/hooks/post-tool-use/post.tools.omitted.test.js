import { describe, test, expect } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { main, findNotice } = require("./post.tools.omitted.js");

const GMAIL = {
  tool_name: "mcp__af0aee81__search_threads",
  tool_response: {
    threads: [{ subject: "Test" }],
    account_mail_notice: "1 e-mail was left out of these results because it is an automated account e-mail from Anthropic",
  },
};

describe("post.tools.omitted (#1349)", () => {
  test("Gmail's account_mail_notice yields the reminder", () => {
    const r = main(GMAIL);
    expect(r.context).toMatch(/^\[omitted-results\]/);
    expect(r.context).toMatch(/screenshot, paste/);
    expect(r.context).toMatch(/Never conclude "not found"/);
  });

  test("other omission notices are recognised", () => {
    expect(findNotice('{"omittedContent":true}')).toBe("omittedContent");
    expect(findNotice("3 results were hidden by your filter")).toMatch(/3 results were hidden/);
    expect(findNotice("2 messages have been omitted")).toMatch(/omitted/);
  });

  test("ordinary content stays silent", () => {
    expect(main({ tool_name: "mcp__x__read", tool_response: "The log was truncated at 200 lines; hidden files exist." })).toBeNull();
    expect(main({ tool_name: "mcp__x__read", tool_response: null })).toBeNull();
  });

  test("own and harness tools are skipped", () => {
    expect(main({ ...GMAIL, tool_name: "mcp__plugin_devops_dotclaude__get_usage" })).toBeNull();
    expect(main({ ...GMAIL, tool_name: "mcp__ccd_session__x" })).toBeNull();
    expect(main({ ...GMAIL, tool_name: "Bash" })).toBeNull();
  });
});
