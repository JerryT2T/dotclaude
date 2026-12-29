import { describe, test, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const c = require("./routine-check.js");
const { dueLines, dueCheck } = require("../hooks/session-start/ss.routines.check.js");

const DAY = 86_400_000;
const NOW = new Date(2026, 11, 29, 15, 0).getTime(); // a Tuesday, local time
const at = (month, day, hour = 12) => new Date(2026, month - 1, day, hour).getTime();
const used = (...days) => days.map((d) => ({ at: d }));

let dir;
beforeEach(() => { dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "routines-"))); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("due days of a cron expression", () => {
  test.each([
    ["0 10 * * 1", [at(12, 28, 10), at(12, 21, 10)]],
    ["30 12 * * *", [at(12, 29, 12) + 30 * 60_000, at(12, 28, 12) + 30 * 60_000]],
    ["0 9 * * 1-5", [at(12, 29, 9), at(12, 28, 9)]],
    ["0 18 20 5,11 *", [at(11, 20, 18), at(5, 20, 18)]],
    ["0 16 * * *", [at(12, 28, 16), at(12, 27, 16)]],
    ["*/15 8-10 * * 0,7", [at(12, 27, 8), at(12, 20, 8)]],
  ])("%s", (cron, want) => expect(c.dueDays(cron, NOW)).toEqual(want));
  test("not readable is null, never 'fine'", () => {
    for (const bad of ["", "@daily", "0 9 * *", "0 9 * * MON", "99 9 * * *"]) expect(c.dueDays(bad, NOW)).toBeNull();
  });
});

describe("desktop routines", () => {
  const weekly = { id: "w", displayName: "Weekly", enabled: true, cronExpression: "0 10 * * 1", cwd: "/work", createdAt: at(1, 5), lastRunAt: new Date(NOW).toISOString() };
  const find = (task, sessions, exists = () => true) => c.desktopFindings({ tasks: [{ ...weekly, ...task }], sessions, now: NOW, exists });
  const busy = used(at(12, 22), at(12, 28), at(12, 29));

  test("the folder is gone: named, although lastRunAt looks healthy", () => {
    expect(find({}, busy, () => false)).toEqual([{ kind: "folder", name: "Weekly", path: "/work" }]);
    expect(find({ enabled: false }, busy, () => false)).toEqual([]);
  });

  test("two due days without a session of its own", () => {
    expect(find({}, [...busy, { at: at(11, 16), task: "w" }])).toEqual([{ kind: "stale", name: "Weekly", last: at(11, 16) }]);
    expect(find({}, busy)).toEqual([{ kind: "stale", name: "Weekly", last: null }]);
    expect(find({}, [...busy, { at: at(12, 21, 11), task: "w" }])).toEqual([]); // only one missed
    expect(find({ createdAt: at(12, 23) }, busy)).toEqual([]); // too young
  });

  test("the computer was off, or the sessions could not be read: no claim", () => {
    expect(find({}, used(at(12, 28), at(12, 28, 18)))).toEqual([]);
    expect(find({}, null)).toEqual([]);
  });

  test("a temporary folder is a warning; a one-time task counts only while it is ahead", () => {
    const cwd = "C:\\Data\\scratch-workspaces\\a\\scratch-1";
    expect(find({ cwd, cronExpression: "0 18 20 5,11 *", createdAt: at(11, 27) }, busy)).toEqual([{ kind: "scratch", name: "Weekly" }]);
    expect(find({ cronExpression: undefined, fireAt: NOW - DAY }, busy, () => false)).toEqual([]);
    expect(find({ cronExpression: undefined, fireAt: NOW + DAY }, busy, () => false)).toHaveLength(1);
  });

  test("the app's files: runs come from the sessions, a broken list is 'unchecked'", () => {
    const account = "11111111-1111-1111-1111-111111111111";
    const app = path.join(dir, "Claude", "claude-code-sessions", account, account);
    fs.mkdirSync(app, { recursive: true });
    const env = { APPDATA: dir, HOME: dir, CLAUDE_CODE_ACCOUNT_UUID: account, CLAUDE_CODE_ORGANIZATION_UUID: account };
    fs.writeFileSync(path.join(app, "scheduled-tasks.json"), JSON.stringify({ scheduledTasks: [{ ...weekly, cwd: dir }] }));
    [at(12, 22), at(12, 28), at(12, 29)].forEach((createdAt, i) => fs.writeFileSync(path.join(app, `local_${i}.json`), JSON.stringify({ createdAt })));
    expect(c.checkDesktop({ env, now: NOW })).toMatchObject({ findings: [{ kind: "stale" }], unchecked: [] });
    fs.writeFileSync(path.join(app, "local_9.json"), JSON.stringify({ createdAt: at(12, 28, 18), scheduledTaskId: "w" }));
    expect(c.checkDesktop({ env, now: NOW })).toMatchObject({ findings: [], unchecked: [] });
    fs.writeFileSync(path.join(app, "scheduled-tasks.json"), "{broken");
    expect(c.checkDesktop({ env, now: NOW })).toMatchObject({ findings: [], unchecked: ["desktop"] });
    expect(c.checkDesktop({ env: {}, now: NOW })).toEqual({ findings: [], unchecked: [], sessions: null }); // no desktop app
  });
});

describe("devops jobs of the operating system", () => {
  const job = { name: "home-backup", kind: "daily", result: 0, last: at(12, 29), record: null };
  const find = (j, sessions = null) => c.osFindings({ jobs: [{ ...job, ...j }], sessions, now: NOW });

  test("an error is taken from the launcher's record, conhost always says 0", () => {
    expect(find({ record: { code: 1 } })).toEqual([{ kind: "job-error", name: "home-backup", code: 1 }]);
    expect(find({ result: 2147942402 })).toHaveLength(1);
    expect(find({ record: { code: 0 }, result: 267009 })).toEqual([]);
    expect(find({ result: 267009 })).toEqual([]);
  });

  test("older than two periods, unless the computer was off", () => {
    expect(find({ last: at(12, 24) })).toEqual([{ kind: "job-stale", name: "home-backup", last: at(12, 24) }]);
    expect(find({ last: at(12, 24) }, used(at(12, 28), at(12, 28, 20)))).toEqual([]);
    expect(find({ last: at(12, 24), kind: "weekly" })).toEqual([]);
  });

  test("Windows and crontab are read; a scheduler that does not answer is null", () => {
    const rows = [
      { name: "home-backup", triggers: ["MSFT_TaskDailyTrigger", "MSFT_TaskLogonTrigger"], result: 0, last: "2026-12-29T11:30:00.0000000Z" },
      { name: "wip-watch", triggers: ["MSFT_TaskWeeklyTrigger"], result: 267011, last: "1999-11-29T23:00:00.0000000Z" },
      { name: "burn-resume-x", triggers: ["MSFT_TaskTimeTrigger"], result: 1, last: "2026-12-01T11:30:00.0000000Z" },
    ];
    const read = (platform, r) => c.readJobs({ home: dir, platform, run: () => ({ status: 0, stdout: "", stderr: "", ...r }) });
    expect(read("win32", { stdout: JSON.stringify(rows) }).map((j) => [j.name, j.kind, j.last > 0])).toEqual([["home-backup", "daily", true], ["wip-watch", "weekly", false]]);
    expect(read("win32", { stdout: "[]" })).toEqual([]);
    expect(read("win32", { status: 1 })).toBeNull();
    const cron = "30 12 * * * 'node' 'x' >/dev/null 2>&1 # devops:home-backup\n0 10 * * 0 'node' 'y' >/dev/null 2>&1 # devops:wip-watch\n*/5 * * * * z # devops:burn\n1 1 * * * other\n";
    expect(read("linux", { stdout: cron }).map((j) => [j.name, j.kind])).toEqual([["home-backup", "daily"], ["wip-watch", "weekly"]]);
    expect(read("linux", { status: 1, stderr: "no crontab for u" })).toEqual([]);
    expect(read("linux", { status: 1, stderr: "timeout" })).toBeNull();
  });
});

describe("scheduled GitHub workflows of the repo", () => {
  const run = (id, conclusion, day, more = {}) => ({ workflow_id: id, name: `wf${id}`, status: "completed", conclusion, created_at: `2026-12-${day}T03:00:00Z`, ...more });
  const gh = (runs) => (cmd, args) => {
    if (cmd === "git") return { status: 0, stdout: "https://github.com/o/r.git\n", stderr: "" };
    if (!runs) return { status: 4, stdout: "", stderr: "not logged in" };
    return { status: 0, stderr: "", stdout: JSON.stringify(args[1].includes("/workflows?") ? { workflows: [{ id: 1, state: "active" }, { id: 2, state: "active" }, { id: 3, state: "disabled_manually" }] } : { workflow_runs: runs }) };
  };
  const repo = (yaml) => { fs.mkdirSync(path.join(dir, ".github", "workflows"), { recursive: true }); fs.writeFileSync(path.join(dir, ".github", "workflows", "a.yml"), yaml); };

  test("only the last completed run of an active workflow counts", () => {
    repo("on:\n  schedule:\n    - cron: '0 3 * * *'\n");
    const runs = [run(1, "success", 27), run(1, "failure", 28), run(1, null, 29, { status: "in_progress" }), run(2, "success", 28), run(2, "failure", 27), run(3, "failure", 28)];
    expect(c.checkRepo(dir, { run: gh(runs) })).toEqual({ findings: [{ kind: "workflow", name: "wf1", last: Date.UTC(2026, 11, 28, 3) }], unchecked: [] });
    expect(c.checkRepo(dir, { run: gh(null) })).toEqual({ findings: [], unchecked: ["github"] });
  });

  test("no schedule in the repo: nothing is asked", () => {
    repo("on: push\n");
    expect(c.checkRepo(dir, { run: () => { throw new Error("asked"); } })).toEqual({ findings: [], unchecked: [] });
  });
});

describe("ss.routines.check", () => {
  const put = (key, data) => { fs.mkdirSync(c.cacheDir(dir), { recursive: true }); fs.writeFileSync(c.cacheFile(dir, key), JSON.stringify({ at: NOW - DAY / 2, findings: [], unchecked: [], ...data })); };
  const lines = (now = NOW, lang = "de") => dueLines({ home: dir, keys: ["machine"], now, lang });

  test("silent when fine; a finding once a day, in the person's language, names on one line", () => {
    put("machine", {});
    expect(lines()).toEqual([]);
    put("machine", { findings: [{ kind: "folder", name: "A\nB", path: path.join(dir, "gone") }, { kind: "job-error", name: "wip-watch", code: 3 }] });
    expect(lines()).toEqual([`⚠ Routine „A B“ startet nicht: Der Ordner ${path.join(dir, "gone")} fehlt.`, "⚠ Geplanter Job „wip-watch“: Der letzte Lauf endete mit einem Fehler (Code 3)."]);
    expect(lines()).toEqual([]);
    expect(lines(NOW + DAY, "en")[0]).toBe(`⚠ Routine "A B" does not start: the folder ${path.join(dir, "gone")} is missing.`);
  });

  test("a folder that is back is not reported; an old result is not shown", () => {
    put("machine", { findings: [{ kind: "folder", name: "A", path: dir }] });
    expect(lines()).toEqual([]);
    put("machine", { at: NOW - 3 * DAY, findings: [{ kind: "job-error", name: "x", code: 1 }] });
    expect(lines()).toEqual([]);
  });

  test("an unreadable source is named, once a week", () => {
    put("machine", { unchecked: ["desktop", "jobs"] });
    expect(lines()).toEqual(["ℹ Nicht geprüft, weil nicht lesbar: Routinen der Desktop-App, geplante Jobs des Betriebssystems."]);
    put("machine", { at: NOW + DAY, unchecked: ["jobs"] });
    expect(lines(NOW + DAY)).toEqual([]);
  });

  test("the check starts when it is due, once for parallel sessions, also to bring old jobs up to date", () => {
    const now = Date.now();
    const due = (more = {}) => dueCheck({ home: dir, now, refreshDue: () => false, ...more });
    expect(due({ root: dir })).toEqual(["--machine", "--repo", dir]);
    expect(due({ root: dir })).toBeNull();
    put("machine", { at: now });
    expect(due({ now: now + 2 * 3_600_000 })).toBeNull();
    expect(due({ now: now + 2 * 3_600_000, refreshDue: () => true })).toEqual(["--machine"]);
  });

  test("a linked worktree shares the check of its repo", () => {
    const main = path.join(dir, "repo");
    const tree = path.join(dir, "tree");
    fs.mkdirSync(path.join(main, ".git", "worktrees", "t"), { recursive: true });
    fs.mkdirSync(tree);
    fs.writeFileSync(path.join(tree, ".git"), `gitdir: ${path.join(main, ".git", "worktrees", "t")}\n`);
    expect(c.repoKey(tree)).toBe(c.repoKey(main));
    expect(c.repoKey(tree)).not.toBe(c.repoKey(dir));
  });
});
