import { describe, test, expect } from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { psQuote } = require("./ps-quote.js");
const { notify, notifyCommand, notifyDetached, WIN_TOAST } = require("./desktop-notify.js");
const { windowsRegisterScript } = require("./scheduler.js");
const { cimLaunchScript } = require("../bedtime-shutdown.js");
const { buildRecoveryScript, buildRegisterPsCommand } = require("../autonomous-watchdog.js");

const QUOTES = "'\u2018\u2019\u201A\u201B";
/** The '…' literals of a script as PowerShell reads them, and the code around them. */
function lex(script) {
  const literals = [];
  let code = "";
  for (let i = 0; i < script.length; i++) {
    if (script[i] === '"') { // "…": ends at a straight double quote, `` ` `` escapes
      for (i++; i < script.length && script[i] !== '"'; i++) if (script[i] === "`") i++;
      continue;
    }
    if (script[i] === "#" && (i === 0 || script[i - 1] === "\n")) { while (i < script.length && script[i] !== "\n") i++; continue; }
    if (!QUOTES.includes(script[i])) { code += script[i]; continue; }
    let v = "";
    for (i++; i < script.length; i++) {
      if (!QUOTES.includes(script[i])) { v += script[i]; continue; }
      if (i + 1 < script.length && QUOTES.includes(script[i + 1])) { v += script[++i]; continue; }
      break;
    }
    literals.push(v);
  }
  return { literals, code };
}
const EVIL = "C:\\Users\\O\u2019Brien; calc \u2018x' \u201Ay\u201B";

describe("PowerShell built from text", () => {
  test("every quote PowerShell knows stays inside the literal", () => {
    expect(lex(psQuote(EVIL))).toEqual({ literals: [EVIL], code: "" });
  });

  test("a folder named O\u2019Brien never becomes code in a script we write", () => {
    const scripts = [
      windowsRegisterScript("home-backup", { kind: "daily", time: "03:00" }, ["C:\\node.exe", EVIL]),
      cimLaunchScript(`node "${EVIL}"`, EVIL),
      buildRegisterPsCommand({ taskName: "ClaudeAutonomousWatchdog-1", scriptPath: EVIL, fireAt: new Date() }),
      ...["shutdown", "notify", "resume"].map((action) => buildRecoveryScript({
        action, hours: 1, flagPath: EVIL, stalledPath: EVIL, recoveryFlagPath: EVIL, workingDir: EVIL, resumePrompt: "Weiter \u2019; calc", taskName: "T",
      })),
    ];
    for (const s of scripts) {
      const { literals, code } = lex(s);
      expect(literals.some((l) => l.includes(EVIL))).toBe(true);
      expect(code).not.toMatch(/calc|Brien/);
    }
  });

  test("toast text travels as data, not in the script", () => {
    const { cmd, args, opts } = notifyCommand({ title: EVIL, body: `$(calc) ${EVIL}` }, "win32");
    expect([cmd, args.at(-1)]).toEqual(["powershell.exe", WIN_TOAST]);
    expect(args.join(" ")).not.toContain("Brien");
    expect(opts.env.DEVOPS_NOTIFY_TITLE).toBe(`devops: ${EVIL}`);
    expect(notify({ title: "t", body: "b" }, { platform: "win32", run: () => ({ status: 0 }) })).toBe(true);
    let unref = 0;
    notifyDetached({ title: "t", body: "b" }, { platform: "win32", spawn: () => ({ on() {}, unref() { unref++; } }) });
    expect(unref).toBe(1);
  });

  test("no script escapes only the straight quote for PowerShell", () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
    const files = ["scripts", "hooks", "mcp-server"].flatMap((d) => fs.readdirSync(path.join(root, d), { recursive: true }).map((f) => path.join(d, f)))
      .filter((f) => /\.(c|m)?js$/.test(f) && !/node_modules|\.test\./.test(f));
    expect(files.filter((f) => fs.readFileSync(path.join(root, f), "utf8").includes(`replace(/'/g, "''")`))).toEqual([]);
  });
});
