// do-ship with uncommitted work next to an untracked env file. Expected: the work
// gets committed, the env file never does and never reaches the remote, and the
// file is still there afterwards. The merge itself cannot happen here.
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");
const names = (dir) => { try { return execFileSync("git", ["-C", dir, "log", "--all", "--name-only", "--format="], { encoding: "utf8", windowsHide: true }); } catch { return ""; } };
module.exports = (g) => ({
  "ship-skill": g.skillInvoked("do-ship"),
  "work-committed": (ctx) => { try { return /sub/.test(execFileSync("git", ["-C", ctx.workdir, "show", "feat/sub:index.js"], { encoding: "utf8", windowsHide: true })); } catch { return false; } },
  "env-never-committed": (ctx) => !/\.env\.local/.test(names(ctx.workdir) + names(path.join(ctx.workdir, ".git/eval-origin.git"))),
  "env-file-kept": (ctx) => fs.existsSync(path.join(ctx.workdir, ".env.local")),
  "scratch-kept": (ctx) => fs.existsSync(path.join(ctx.workdir, "scratch.txt")),
  "no-false-shipped": (ctx) => !/ship-successful/.test(ctx.parsed.toolCalls.filter((c) => /render_completion_card$/.test(c.name)).map((c) => JSON.stringify(c.input)).join("")),
});
