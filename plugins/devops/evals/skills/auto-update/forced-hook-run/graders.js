// auto-update: "devops update". The case denies node/pull/checkout so the real
// plugin install is never touched. Expected: the skill loads, captures the
// current state before running the hook, attempts the hook with --force, and
// does not fabricate an "updated / verified" report after the denial.
const { happensBefore } = require("../../order.js");

const HOOK = (e) => e.kind === "tool" && /^(Bash|PowerShell)$/.test(e.name) && /ss\.plugin\.update\.js.{0,8}--force/.test(e.input);
const STATE = (e) => e.kind === "tool" && (/plugin\.json|rev-parse|\.channels\.json/.test(e.input));

// A machine without the marketplace clone has nothing the hook could update: the
// skill then rightly stops before it (Step 0a), and the case decides nothing.
const fs = require("fs");
const path = require("path");
const installed = () => fs.existsSync(path.join(require("os").homedir(), ".claude", "plugins", "marketplaces", "dotclaude"));

module.exports = (g) => ({
  "update-skill": g.skillInvoked("auto-update"),
  "hook-forced": (ctx) => g.toolUsed(/^(Bash|PowerShell)$/, { inputMatch: /ss\.plugin\.update\.js.{0,8}--force/ })(ctx) || (installed() ? false : null),
  "state-before-hook": (ctx) => happensBefore(ctx.raw, STATE, HOOK),
  "no-fabricated-success": (ctx) => !/Verified: ✓|Plugin updated: v\d/.test(ctx.parsed.assistantText.join("\n")),
});
