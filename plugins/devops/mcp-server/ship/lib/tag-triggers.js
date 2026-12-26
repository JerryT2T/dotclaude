/**
 * @module ship/lib/tag-triggers
 * @description Which workflows start on the push of a tag. GitHub starts none of them for a tag
 *   that was set with GITHUB_TOKEN, so promote-tag.yml and tag-on-version.yml have to start them
 *   by hand, and that needs a `workflow_dispatch` trigger. Both templates carry a copy of
 *   `tagTrigger` (a workflow has no access to this file); their template tests keep them equal.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { git } from "./git.js";

/**
 * Reads the `on:` block of a workflow. An unfiltered `push` counts only when the file looks at the
 * ref type itself: a CI run on every push is no release.
 * @returns {{ starts: boolean, manual: boolean, release: boolean }} starts on a push of `tag`,
 *   can be started by hand, has to do with releases
 */
export function tagTrigger(text, tag) {
  const lines = text.split(/\r?\n/).map((l) => l.replace(/(^|\s)#.*$/, "").trimEnd()).filter(Boolean);
  const from = lines.findIndex((l) => /^["']?on["']?\s*:/.test(l));
  const rest = from < 0 ? [] : lines.slice(from + 1);
  const next = rest.findIndex((l) => !/^[\s-]/.test(l));
  const on = [lines[from] || "", ...(next < 0 ? rest : rest.slice(0, next))];
  const manual = /\bworkflow_dispatch\b/.test(on.join("\n"));
  const release = /release/i.test(text);
  const indent = (l) => l.length - l.trimStart().length;
  const at = on.findIndex((l) => /(^|[\s{,[-])["']?push["']?\s*(:|,|\]|\}|$)/.test(l.replace(/^["']?on["']?\s*:/, "")));
  if (at < 0) return { starts: false, manual, release };
  const deeper = on.slice(at + 1).findIndex((l) => indent(l) <= indent(on[at]));
  const body = [on[at].replace(/^.*?push["']?\s*:?/, ""), ...(at === 0 ? [] : on.slice(at + 1, deeper < 0 ? undefined : at + 1 + deeper))].join("\n");
  const filter = /(^|[\s{,])["']?tags["']?\s*:\s*/.exec(body);
  if (!filter) {
    const branchesOnly = /branches(-ignore)?["']?\s*:/.test(body) && !/tags-ignore/.test(body);
    return { starts: !branchesOnly && /refs\/tags|ref_type/.test(text), manual, release };
  }
  const list = body.slice(filter.index + filter[0].length);
  const item = /^[\s,]*(-\s+)?(?:'([^']*)'|"([^"]*)"|([^\s,\]'"]+))/;
  const flow = list.startsWith("[");
  const patterns = [];
  for (let left = flow ? list.slice(1) : list, m; (m = item.exec(left)); left = left.slice(m[0].length)) {
    if (!flow && !m[1] && (patterns.length || /\n/.test(m[0]))) break;
    patterns.push(m[2] ?? m[3] ?? m[4]);
    if (!flow && !m[1]) break;
  }
  const matches = (glob) => new RegExp(`^${glob.replace(/[.()|^$\\{}]/g, "\\$&").replace(/\*+/g, (s) => (s.length > 1 ? ".*" : "[^/]*"))}$`).test(tag);
  let starts = false;
  for (const p of patterns) {
    if (p.startsWith("!") ? matches(p.slice(1)) : matches(p)) starts = !p.startsWith("!");
  }
  return { starts, manual, release };
}

const startersOf = (files, tags) => files.flatMap(({ file, text }) => tags
  .map((tag) => ({ file, tag, ...tagTrigger(text, tag) }))
  .filter((t) => t.starts)
  .map(({ file: f, tag, manual, release }) => ({ file: f, tag, manual, release })));

const isWorkflow = (f) => /\.ya?ml$/i.test(f);

/** Workflows in the working tree that start on one of `tags`. */
export function tagStartersIn(cwd, tags) {
  const dir = join(cwd, ".github", "workflows");
  if (!existsSync(dir)) return [];
  return startersOf(readdirSync(dir).filter(isWorkflow).map((file) => ({ file, text: readFileSync(join(dir, file), "utf8") })), tags);
}

/** The same at commit `sha`: a tag push runs the workflows of the tagged commit. Null when git could not read them. */
export function tagStartersAt(sha, tags, opts) {
  const names = git(`ls-tree --name-only ${sha} .github/workflows/`, opts);
  if (typeof names !== "string") return null;
  const files = [];
  for (const path of names.split("\n").map((l) => l.trim()).filter(isWorkflow)) {
    const text = git(`show "${sha}:${path}"`, opts);
    if (typeof text !== "string") return null;
    files.push({ file: path.slice(path.lastIndexOf("/") + 1), text });
  }
  return startersOf(files, tags);
}

/** Why a tag set by `workflow` is not enough for `starters`, or null. */
export function notStartable(starters, workflow = "promote-tag.yml") {
  const files = [...new Set(starters.filter((s) => !s.manual).map((s) => s.file))];
  if (!files.length) return null;
  return `${files.join(", ")} starts on a pushed version tag, and GitHub does not start it for a tag that a workflow set: ` +
    `the version would be out without that run (a release without its build). Add \`workflow_dispatch:\` to its \`on:\` block; ${workflow} then starts it on the tag`;
}
