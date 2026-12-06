/**
 * @module ship/lib/cloud-rules
 * @description ship_preflight's check for the managed `.claude/rules/devops.md`
 *   (scripts/cloud-rules.js). Report only: preflight never writes, stages or
 *   commits the file on the branch it checks (#1321). A rules commit inside a
 *   feature branch landed in unrelated PRs, and stacked PRs each carried a copy.
 *
 *   When the ship has something to land (tracked edits waiting, or the branch
 *   is ahead of its base) and the file is missing or out of date, the check
 *   names it (`missing` / `outdated`) and carries a warning with the way to land
 *   it on its own: `node scripts/cloud-rules.js write` in a separate commit or
 *   PR. Nothing is reported for a blocked ship, untracked files, no git, the
 *   path ignored by the repo, or switch `cloud.rulesFile` off.
 *
 *   A current file yields no output. Never throws, never touches the tree.
 */

import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { gitArgs } from "./git.js";

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(here, "..", "..", "..");
const cloudRules = require(path.join(PLUGIN_ROOT, "scripts", "cloud-rules.js"));
const devopsConfig = require(path.join(PLUGIN_ROOT, "hooks", "lib", "devops-config.js"));

function switchedOff(cwd) {
  try { return devopsConfig.load(cwd).values.cloud.rulesFile === false; } catch { return false; }
}

function pathIgnored(cwd, rel) {
  try { gitArgs(["check-ignore", "-q", "--", rel], { cwd }); return true; } catch { return false; }
}

/**
 * @param {{cwd:string, state:{dirty:boolean, modified:string[], untracked:string[], error?:string},
 *   ahead:number|null, blocked:boolean, mode?:string}} p
 *   blocked: a hard gate other than the dirty tree already failed
 * @returns {object|null} a preflight check, or null when there is nothing to report
 */
export function cloudRulesStep({ cwd, state, ahead, blocked, mode = "git" }) {
  try {
    if (mode !== "git" && mode !== "git-no-remote") return null;
    if (blocked || state.error || state.untracked.length) return null;
    if (switchedOff(cwd)) return null;
    const status = cloudRules.check(cwd);
    if (status.ok || !status.file) return null;
    const rel = cloudRules.REL_PATH;
    // a ship with nothing to land (clean tree, not ahead) is not the moment
    if (!state.dirty && !(ahead > 0)) return null;
    if (pathIgnored(cwd, rel)) return null;
    const missing = status.issues.includes("missing");
    return {
      name: "cloud-rules", ok: true, file: rel, missing, outdated: !missing,
      committed: false, staged: false,
      warning: `${rel} is ${missing ? "missing" : "out of date"} - not added to this branch. ` +
        `Land it on its own: \`node "${path.join(PLUGIN_ROOT, "scripts", "cloud-rules.js").replace(/\\/g, "/")}" write\` ` +
        `in a separate commit or PR ` +
        `(devops-config cloud.rulesFile=false turns this off).`,
    };
  } catch (e) {
    return { name: "cloud-rules", ok: true, skipped: true, warning: `cloud rules file not checked: ${String((e && e.stderr) || (e && e.message) || e).trim().split("\n")[0].slice(0, 200)}` };
  }
}
