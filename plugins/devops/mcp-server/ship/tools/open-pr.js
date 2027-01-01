/**
 * @tool ship_open_pr
 * @description The sanctioned "branch + PR, review later" path (#1320): push the
 *   current feature branch and open (or update) its pull request for review.
 *   Never merges, never bumps, never tags, never releases — that stays the ship
 *   pipeline. The ship-guard blocks a manual `gh pr create`; this tool is the
 *   path its block message names for runs that must only open a PR.
 */

import { z } from "zod";
import { execFileSync } from "node:child_process";
import { gitArgs, gitTry, currentBranch, detectDefaultBranch, NETWORK_TIMEOUT } from "../lib/git.js";
import { DEFAULT_UNKNOWN } from "../lib/default-branch.js";
import { createPR, findExistingPR, markPRReady } from "../lib/github.js";
import { createRequire } from "node:module";

const { ghCommand } = createRequire(import.meta.url)("../../../scripts/lib/gh.js");

export const schema = z.object({
  cwd: z.string().describe("Working directory of the target repo (required — must be passed by the caller)"),
  base: z.string().optional().describe("Base branch the PR targets. Default: the repo's default branch"),
  title: z.string().min(1).max(256).describe("PR title"),
  body: z.string().default("").describe("PR body (markdown)"),
  ready: z.boolean().default(true).describe("true: ready for review (an existing draft is marked ready). false: open as a draft"),
  assignees: z.array(z.string()).default([]).describe("GitHub logins to assign (best effort)"),
  reviewers: z.array(z.string()).default([]).describe("GitHub logins to request a review from (best effort)"),
});

const short = (e) => String((e && (e.stderr || e.message)) || e).trim().split("\n")[0].slice(0, 300);

/**
 * @param {z.infer<typeof schema>} params
 * @param {{ git?: object, github?: object, ghEdit?: Function }} [deps] test seams
 * @returns {Promise<object>} { ok, branch, base, pr: { number, url, existing, draft }, pushed, warnings[] }
 */
export async function handler(params, deps = {}) {
  const p = schema.parse(params);
  const opts = { cwd: p.cwd };
  const G = { gitArgs, gitTry, currentBranch, detectDefaultBranch, ...(deps.git || {}) };
  const H = { createPR, findExistingPR, markPRReady, ...(deps.github || {}) };
  const warnings = [];

  const branch = G.currentBranch(opts);
  if (!branch || branch === "HEAD") return { ok: false, error: "detached HEAD — check out the feature branch first" };
  if (!G.gitTry(["remote", "get-url", "origin"], opts)) return { ok: false, error: "no origin remote" };
  const base = p.base || G.detectDefaultBranch(opts);
  if (!base) return { ok: false, error: DEFAULT_UNKNOWN };
  if (branch === base || branch === "main" || branch === "master") {
    return { ok: false, error: `refusing to open a PR from ${branch}: work on a feature branch (the PR targets ${base})` };
  }

  try {
    G.gitArgs(["push", "-u", "origin", branch], { ...opts, timeout: NETWORK_TIMEOUT });
  } catch (e) {
    return { ok: false, branch, base, pushed: false, error: `push rejected: ${short(e)}` };
  }

  let pr;
  try {
    const existing = H.findExistingPR({ base, head: branch }, opts);
    if (existing) {
      pr = { number: existing.number, url: existing.url, existing: true, draft: existing.isDraft === true };
      if (p.ready) {
        const r = H.markPRReady(existing.number, { title: p.title, body: p.body || undefined }, opts);
        if (!r.ok) warnings.push(`PR #${existing.number} not marked ready: ${r.error}`);
        else pr.draft = false;
        if (r.editError) warnings.push(`title/body not updated: ${r.editError}`);
      }
    } else {
      const made = H.createPR({ title: p.title, body: p.body, base, head: branch, draft: !p.ready }, opts);
      pr = { number: made.number, url: made.url, existing: false, draft: !p.ready };
    }
  } catch (e) {
    return { ok: false, branch, base, pushed: true, error: `PR not opened: ${short(e)}` };
  }

  const people = [];
  for (const a of p.assignees) people.push("--add-assignee", a);
  for (const r of p.reviewers) people.push("--add-reviewer", r);
  if (people.length && pr.number) {
    const edit = deps.ghEdit || ((args) => execFileSync(...ghCommand(args), { cwd: p.cwd, windowsHide: true, encoding: "utf8", timeout: 60_000, stdio: ["ignore", "pipe", "pipe"] }));
    try { edit(["pr", "edit", String(pr.number), ...people]); }
    catch (e) { warnings.push(`assignees/reviewers not set: ${short(e)}`); }
  }

  return { ok: true, branch, base, pushed: true, pr, merged: false, tagged: false, warnings };
}
