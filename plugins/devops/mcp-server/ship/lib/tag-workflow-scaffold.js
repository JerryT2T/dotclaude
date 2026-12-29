/**
 * @module ship/lib/tag-workflow-scaffold
 * @description The reply "Tag-Workflow einrichten" (#1232): write
 *   `.github/workflows/tag-on-version.yml` from the template with the repo's
 *   literal tag prefix (ring tags present: `alpha/`, else none) and its JSON
 *   version file. It only writes the file; do-ship lands it through a branch
 *   and a PR, never a push to main. An existing tag workflow is never replaced.
 *   A repo with ring tags also gets `promote-tag.yml` for beta and stable.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { notStartable, tagStartersIn } from "./tag-triggers.js";

export const WORKFLOW_PATH = ".github/workflows/tag-on-version.yml";
export const PROMOTE_PATH = ".github/workflows/promote-tag.yml";
const PROMOTE_TEMPLATE = fileURLToPath(new URL("../../../templates/promote-tag.yml", import.meta.url));
const TEMPLATE = fileURLToPath(new URL("../../../templates/tag-on-version.yml", import.meta.url));

// Same order as readVersion: the plugin manifest before package.json.
const VERSION_FILE_CANDIDATES = [".claude-plugin/plugin.json", "package.json"];
const SAFE_PATH = /^[A-Za-z0-9._/-]+$/;
const RING_TAG = /^alpha\/v\d+\.\d+\.\d+$/;

/** `alpha/` when any tag is a ring tag, else "" (bare `vX.Y.Z`). */
export function detectTagPrefix(tagNames) {
  return (tagNames || []).some((t) => RING_TAG.test(t)) ? "alpha/" : "";
}

/** First candidate JSON file with a top-level semver `version`, or null. */
export function findJsonVersionFile(cwd) {
  for (const rel of VERSION_FILE_CANDIDATES) {
    try {
      const v = JSON.parse(readFileSync(join(cwd, rel), "utf8")).version;
      if (typeof v === "string" && /^\d+\.\d+\.\d+$/.test(v)) return rel;
    } catch { /* absent or not JSON */ }
  }
  return null;
}

/** The existing tag workflow (any name containing tag-on-version), as a repo-relative path, or null. */
export function findExistingTagWorkflow(cwd) {
  try {
    const hit = readdirSync(join(cwd, ".github", "workflows")).find((f) => /tag-on-version/i.test(f) && /\.ya?ml$/i.test(f));
    return hit ? `.github/workflows/${hit}` : null;
  } catch {
    return null;
  }
}

const PINNED_CHECKOUT = /\buses:[ \t]*["']?(actions\/checkout@[0-9a-f]{40})\b["']?([ \t]*#[^\r\n]*)?/g;

/** The commit pin the repo's workflows use for actions/checkout (with its comment), or null when they pin none. */
export function checkoutPin(cwd) {
  const seen = new Map();
  try {
    const dir = join(cwd, ".github", "workflows");
    for (const f of readdirSync(dir).filter((n) => /\.ya?ml$/i.test(n))) {
      for (const [, ref, comment] of readFileSync(join(dir, f), "utf8").matchAll(PINNED_CHECKOUT)) {
        const hit = seen.get(ref) || { n: 0, text: ref };
        seen.set(ref, { n: hit.n + 1, text: hit.text === ref && comment ? `${ref} ${comment.trim()}` : hit.text });
      }
    }
  } catch { /* no workflows */ }
  return [...seen.values()].sort((a, b) => b.n - a.n)[0]?.text || null;
}

/** The template's `actions/checkout@v4` as the repo pins it (#1437); unchanged without a pin. */
function withRepoPin(text, cwd) {
  const pin = checkoutPin(cwd);
  return pin ? text.replace(/actions\/checkout@v\d+/g, () => pin) : text;
}

/** Local tags plus origin's. Null when origin exists but did not answer: the prefix would be a guess. */
export function listTags(cwd) {
  const run = (args) => {
    try { return execFileSync("git", args, { cwd, encoding: "utf8", timeout: 30000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }); } catch { return null; }
  };
  const lines = (out) => (out || "").split("\n").map((l) => l.trim());
  const local = lines(run(["tag", "--list"])).filter(Boolean);
  if (detectTagPrefix(local) || !run(["remote"])?.split("\n").some((r) => r.trim() === "origin")) return local;
  const remote = run(["ls-remote", "--tags", "origin"]);
  if (remote === null) return null;
  return [...local, ...lines(remote).map((l) => (l.split("\t")[1] || "").replace("refs/tags/", "").replace("^{}", "")).filter(Boolean)];
}

/** origin's default branch as this clone knows it, else `main`. */
export function defaultBranch(cwd) {
  try {
    const ref = execFileSync("git", ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], { cwd, encoding: "utf8", timeout: 10000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }).trim();
    const name = ref.replace("origin/", "");
    return SAFE_PATH.test(name) ? name : "main";
  } catch {
    return "main";
  }
}

/**
 * Write the workflow. Never overwrites; refuses with a reason instead.
 * @param {{ cwd?: string, tags?: string[] }} [o]  `tags` skips the git lookup (tests).
 * @returns {{ ok: true, path: string, prefix: string, versionFile: string, branch: string } | { ok: false, reason: string, existing?: string }}
 */
export function scaffoldTagWorkflow(o = {}) {
  const cwd = o.cwd || process.cwd();
  const existing = findExistingTagWorkflow(cwd);
  if (existing) return { ok: false, reason: `${existing} already exists; it is left unchanged`, existing };
  const versionFile = findJsonVersionFile(cwd);
  if (!versionFile || !SAFE_PATH.test(versionFile)) {
    return { ok: false, reason: "no JSON version file with a top-level x.y.z version (.claude-plugin/plugin.json or package.json); the tag workflow reads only that" };
  }
  const tags = o.tags || listTags(cwd);
  if (!tags) return { ok: false, reason: "origin did not answer, so its tags and the tag prefix are unknown; try again" };
  const prefix = detectTagPrefix(tags);
  const stuck = notStartable(tagStartersIn(cwd, [`${prefix}v1.2.3`]), "tag-on-version.yml");
  if (stuck) return { ok: false, reason: `${stuck}, then set it up again` };
  const source = readFileSync(TEMPLATE, "utf8").replaceAll("\r\n", "\n");
  const withPrefix = source.replace(/^( {2}TAG_PREFIX: )""$/m, `$1"${prefix}"`);
  const out = withPrefix.replace(/^( {2}VERSION_FILE: )"[^"\n]*"$/m, `$1"${versionFile}"`);
  if (!out.includes(`  TAG_PREFIX: "${prefix}"\n`) || !out.includes(`  VERSION_FILE: "${versionFile}"\n`)) return { ok: false, reason: "the template no longer has the TAG_PREFIX / VERSION_FILE lines the scaffold fills" };
  const branch = o.branch || defaultBranch(cwd);
  const text = out.replace("branches: [main]", `branches: [${branch}]`).replace("'refs/heads/main'", `'refs/heads/${branch}'`);
  const pinned = withRepoPin(text, cwd);
  const target = join(cwd, WORKFLOW_PATH);
  mkdirSync(join(cwd, ".github", "workflows"), { recursive: true });
  if (existsSync(target)) return { ok: false, reason: `${WORKFLOW_PATH} already exists; it is left unchanged`, existing: WORKFLOW_PATH };
  writeFileSync(target, pinned, { flag: "wx" });
  return { ok: true, path: WORKFLOW_PATH, prefix, versionFile, branch };
}

/**
 * Write promote-tag.yml, the beta/stable half. Only for a repo with ring tags;
 * never overwrites, and refuses while a workflow of the repo that builds on a pushed version tag
 * cannot be started by hand: the promotion would publish the version without that build.
 * The template needs no filling: it reads the default branch at run time.
 * @param {{ cwd?: string, tags?: string[] }} [o]
 * @returns {{ ok: true, path: string } | { ok: false, reason: string, existing?: string }}
 */
export function scaffoldPromoteWorkflow(o = {}) {
  const cwd = o.cwd || process.cwd();
  const target = join(cwd, PROMOTE_PATH);
  if (existsSync(target)) return { ok: false, reason: `${PROMOTE_PATH} already exists; it is left unchanged`, existing: PROMOTE_PATH };
  const tags = o.tags || listTags(cwd);
  if (!tags) return { ok: false, reason: "origin did not answer, so its tags are unknown; try again" };
  if (!detectTagPrefix(tags)) return { ok: false, reason: "no alpha/vX.Y.Z tags: the repo has no channels to promote between" };
  const stuck = notStartable(tagStartersIn(cwd, ["beta/v1.2.3", "stable/v1.2.3", "v1.2.3"]));
  if (stuck) return { ok: false, reason: `${stuck}, then set it up again` };
  mkdirSync(join(cwd, ".github", "workflows"), { recursive: true });
  writeFileSync(target, withRepoPin(readFileSync(PROMOTE_TEMPLATE, "utf8").replaceAll("\r\n", "\n"), cwd), { flag: "wx" });
  return { ok: true, path: PROMOTE_PATH };
}

/** True when a push was refused because the token may not write workflow files. */
export function isWorkflowScopeRefusal(err) {
  const text = String((err && (err.stderr || err.message)) || err || "");
  // An OAuth token lacks the `workflow` scope, a GitHub App (the cloud session) the `workflows` permission.
  return /without\s+[`'"]?workflows?[`'"]?\s+(?:scope|permission)/i.test(text);
}

/** Hand-off for a refused workflow push: names the scope and the exact commands. */
export function workflowScopeHandoff({ branch = "<branch>" } = {}) {
  const commands = ["gh auth refresh -h github.com -s workflow", `git push -u origin ${branch}`];
  return {
    scope: "workflow",
    text: `GitHub refused the push of ${WORKFLOW_PATH}: the token has no \`workflow\` scope. Add the scope with \`gh auth refresh -h github.com -s workflow\` (or push from a clone whose login has it), then push the branch again.`,
    commands,
  };
}
