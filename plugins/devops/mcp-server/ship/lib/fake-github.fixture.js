/**
 * Tests only: a throwaway "GitHub" for the ship pipeline. Real git on a bare origin; `gh` is answered in this
 * process (no script on PATH, so it runs on Windows too). `fault()` makes a chosen git or gh call fail:
 *   kill: the call is done, then the ship process is gone (nothing after it runs) ·
 *   before: the call never reaches the server · after: the server did it, the answer is lost · answer: garbage.
 *
 *   vi.mock("node:child_process", async (orig) => (await import("../lib/fake-github.fixture.js")).mockChildProcess(await orig()));
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const S = { real: null, dir: null, prs: [], faults: [], log: [], dead: false };
export const state = S;

const failure = (msg, extra = {}) => Object.assign(new Error(`Command failed: ${msg}`), { status: 1, stderr: msg, stdout: "", ...extra });
export const timeoutError = (what) => failure(`spawnSync ${what} ETIMEDOUT`, { code: "ETIMEDOUT", status: null });

const run = (cwd, ...a) => S.real.execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }).trim();
export const git = run;
export const bare = () => path.join(S.dir, "origin.git");

/** Let the n-th matching call fail. `match` is tested against "git push origin …" / "gh pr merge 1 …". */
export function fault(match, { before, after, answer, times = 1, skip = 0, hook, kill } = {}) {
  S.faults.push({ match, before, after, answer, times, skip, hook, kill });
}

function faulted(line, real) {
  if (S.dead) throw failure("the ship process is gone");
  const f = S.faults.find((x) => x.times > 0 && x.match.test(line) && !(x.skip > 0 && x.skip--));
  S.log.push(line);
  if (!f) return real();
  f.times--;
  if (f.hook) f.hook();
  if (f.before) throw typeof f.before === "string" ? failure(f.before) : f.before;
  if (f.answer !== undefined) return f.answer;
  const out = real();
  if (f.kill) { S.dead = true; throw failure("the ship process is gone"); }
  if (f.after) throw typeof f.after === "string" ? failure(f.after) : f.after;
  return out;
}

/** Somebody merges PR `n` on GitHub: squash of the branch's present tip. */
export function serverMerge(n, message = null, mergeCommit = false) {
  const p = S.prs[n - 1];
  const tip = run(bare(), "rev-parse", `refs/heads/${p.head}`);
  const main = run(bare(), "rev-parse", `refs/heads/${p.base}`);
  const tree = run(bare(), "merge-tree", "--write-tree", main, tip).split("\n")[0];
  const sha = run(bare(), "commit-tree", tree, "-p", main, ...(mergeCommit ? ["-p", tip] : []), "-m", message || p.title);
  run(bare(), "update-ref", `refs/heads/${p.base}`, sha);
  Object.assign(p, { state: "MERGED", mergeSha: sha, headSha: tip });
  return sha;
}

/** GitHub's rebase merge: every commit replayed on the base with a new sha, also when nothing moved. */
function serverRebase(p) {
  const tip = run(bare(), "rev-parse", `refs/heads/${p.head}`);
  let sha = run(bare(), "rev-parse", `refs/heads/${p.base}`);
  for (const c of run(bare(), "rev-list", "--reverse", "--no-merges", `${sha}..${tip}`).split("\n")) {
    const tree = run(bare(), "merge-tree", "--write-tree", `--merge-base=${c}^`, sha, c).split("\n")[0];
    sha = run(bare(), "-c", "user.name=GitHub", "commit-tree", tree, "-p", sha, "-m", run(bare(), "log", "-1", "--format=%s", c));
  }
  run(bare(), "update-ref", `refs/heads/${p.base}`, sha);
  Object.assign(p, { state: "MERGED", mergeSha: sha, headSha: tip });
}

/** Another ship lands `file` on the base. */
export function serverCommit(file, text = "x\n", base = "main") {
  const b = bare();
  const blobFile = path.join(S.dir, "blob.tmp");
  fs.writeFileSync(blobFile, text);
  const blob = run(b, "hash-object", "-w", blobFile);
  const main = run(b, "rev-parse", `refs/heads/${base}`);
  const others = run(b, "ls-tree", main).split("\n").filter((l) => !l.endsWith(`\t${file}`)).join("\n");
  const tree = S.real.execFileSync("git", ["mktree"], { cwd: b, encoding: "utf8", windowsHide: true, input: `${others}\n100644 blob ${blob}\t${file}\n` }).trim();
  const sha = run(b, "commit-tree", tree, "-p", main, "-m", `other: ${file}`);
  run(b, "update-ref", `refs/heads/${base}`, sha);
  return sha;
}

function gh(a, input) {
  const opt = (n) => { const i = a.indexOf(n); return i === -1 ? null : a[i + 1]; };
  const tipOf = (p) => { try { return run(bare(), "rev-parse", "--verify", `refs/heads/${p.head}`); } catch { return p.headSha; } };
  const pr = (n) => { const p = S.prs[Number(n) - 1]; if (!p) throw failure("GraphQL: Could not resolve to a PullRequest"); return p; };
  const url = (p) => `https://github.com/o/r/pull/${p.number}`;
  if (a[0] === "pr" && a[1] === "list") {
    const st = (opt("--state") || "open").toUpperCase();
    const hits = S.prs.filter((p) => p.head === opt("--head") && (!opt("--base") || p.base === opt("--base")) && (st === "ALL" || p.state === st)).reverse();
    return JSON.stringify(hits.map((p) => ({ number: p.number, url: url(p), mergeable: "MERGEABLE", isDraft: p.draft, headRefOid: p.state === "MERGED" ? p.headSha : tipOf(p), mergeCommit: p.mergeSha ? { oid: p.mergeSha } : null })));
  }
  if (a[0] === "pr" && a[1] === "create") {
    if (S.prs.some((p) => p.state === "OPEN" && p.head === opt("--head") && p.base === opt("--base"))) throw failure(`a pull request for branch "${opt("--head")}" into branch "${opt("--base")}" already exists`);
    const p = { number: S.prs.length + 1, title: opt("--title"), body: input, base: opt("--base"), head: opt("--head"), draft: a.includes("--draft"), state: "OPEN" };
    S.prs.push(p);
    return `${url(p)}\n`;
  }
  if (a[0] === "pr" && a[1] === "ready") { pr(a[2]).draft = false; return ""; }
  if (a[0] === "pr" && a[1] === "edit") return "";
  if (a[0] === "pr" && a[1] === "checks") throw failure("no checks reported on the branch");
  if (a[0] === "pr" && a[1] === "view") {
    const p = pr(a[2]);
    const what = opt("--json");
    if (what === "state") return p.state;
    if (what === "headRefOid") return p.headSha || tipOf(p);
    if (what === "mergeCommit") return p.mergeSha || "";
    return JSON.stringify({ commits: [] });
  }
  if (a[0] === "pr" && a[1] === "merge") {
    const p = pr(a[2]);
    if (p.state !== "OPEN") throw failure(`Pull request #${p.number} is ${p.state.toLowerCase()}`);
    const pin = opt("--match-head-commit");
    if (pin && pin !== tipOf(p)) throw failure("GraphQL: Head branch was modified. Review and try the merge again.");
    if (a.includes("--rebase")) serverRebase(p);
    else serverMerge(p.number, null, a.includes("--merge"));
    return "";
  }
  if (a[0] === "api" && a[2] === "DELETE") { run(bare(), "update-ref", "-d", `refs/heads/${decodeURIComponent(a[3].split("/git/refs/heads/")[1])}`); return ""; }
  throw failure(`gh: Not Found (HTTP 404) ${a.join(" ")}`);
}

export function mockChildProcess(real) {
  S.real = real;
  return {
    ...real,
    execFileSync(cmd, args = [], opts = {}) {
      if (cmd === "gh") return faulted(`gh ${args.join(" ")}`, () => gh(args, opts.input));
      if (cmd === "git") return faulted(`git ${args.join(" ")}`, () => real.execFileSync(cmd, args, opts));
      return real.execFileSync(cmd, args, opts);
    },
  };
}

/** A bare origin plus one clone on `branch` with one work commit. */
export function setup({ branch = "feat/x", name = "work", files = null, autocrlf = process.env.SHIP_TEST_AUTOCRLF === "1" } = {}) {
  S.dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "ship-faults-"));
  Object.assign(S, { prs: [], faults: [], log: [], dead: false });
  const seed = path.join(S.dir, "seed");
  fs.mkdirSync(seed);
  run(seed, "init", "-q", "-b", "main"); run(seed, "config", "core.autocrlf", "false");
  const base = files || { "package.json": '{\n  "name": "a",\n  "version": "1.0.0"\n}\n', "CHANGELOG.md": "# Changelog\n\n## [1.0.0] — 2026-01-01\n\n- first\n" };
  for (const [f, text] of Object.entries({ ".gitignore": ".claude/\n", ...base })) fs.writeFileSync(path.join(seed, f), text);
  run(seed, "add", "-A"); run(seed, "commit", "-qm", "init");
  run(S.dir, "clone", "-q", "--bare", seed, bare());
  const cwd = path.join(S.dir, name);
  // Set for the clone already: the runner may have autocrlf on, and files checked out as CRLF read as edited later.
  run(S.dir, "clone", "-q", "-c", `core.autocrlf=${autocrlf}`, bare(), cwd);
  for (const [k, v] of [["user.name", "t"], ["user.email", "t@t"], ["merge.conflictstyle", "zdiff3"]]) run(cwd, "config", k, v);
  run(cwd, "checkout", "-qb", branch);
  commit(cwd, "work.js", "// work\n", "feat: work");
  return cwd;
}

export function commit(cwd, file, text, message) {
  fs.writeFileSync(path.join(cwd, file), text);
  run(cwd, "add", "-A");
  run(cwd, "commit", "-qm", message);
}

export function teardown() {
  if (S.dir) fs.rmSync(S.dir, { recursive: true, force: true, maxRetries: 5 });
  S.dir = null;
}
