/**
 * The completion card's backlog hint: the cleanup hint's sibling for issues
 * that pile up. Reads ~/.claude/backlog-report.json (scripts/backlog-scan.js,
 * started by ss.orphan.nudge) and, when this repo's entry is due and at most
 * 72 h old, returns the card point and the prompt of its "Backlog abarbeiten"
 * button. No network, no git: the scan already decided (lib/backlog-metric.js).
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const MAX_AGE_MS = 72 * 3_600_000;

const norm = (p) => {
  const n = String(p || "").replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? n.toLowerCase() : n;
};

export function backlogReportPath() {
  return process.env.DEVOPS_BACKLOG_REPORT || join(homedir(), ".claude", "backlog-report.json");
}

/**
 * @param {string} cwd the card's repo or worktree
 * @param {"de"|"en"} lang
 * @param {{ report?: object|null, now?: number }} [o] report injectable for tests; read from disk otherwise
 * @returns {{ point: string, prompt: string } | null}
 */
export function backlogHint(cwd, lang = "de", o = {}) {
  let report = o.report;
  if (report === undefined) {
    try { report = JSON.parse(readFileSync(backlogReportPath(), "utf8")); } catch { report = null; }
  }
  const now = o.now || Date.now();
  if (!cwd || !report || !Array.isArray(report.repos)) return null;
  const here = norm(cwd);
  const e = report.repos
    .filter((r) => r && r.path && (here === norm(r.path) || here.startsWith(`${norm(r.path)}/`)))
    .sort((a, b) => norm(b.path).length - norm(a.path).length)[0];
  const t = Date.parse((e && e.at) || "");
  if (!e || e.due !== true || !Number.isFinite(t) || now - t > MAX_AGE_MS) return null;
  const avg = Math.round(Number(e.avg30) || 0);
  return lang === "en"
    ? { point: `Backlog: ${e.open} open issues, 30-day mean ${avg}`, prompt: "run the backlog" }
    : { point: `Backlog: ${e.open} offene Issues, Ø 30 Tage ${avg}`, prompt: "Backlog abarbeiten" };
}
