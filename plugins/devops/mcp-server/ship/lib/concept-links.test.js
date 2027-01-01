import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { privateConceptLinks } from "./concept-links.js";

let cwd;
const run = (...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd, encoding: "utf8", windowsHide: true });
const FILE = "docs/concepts/plan.artifact.json";
const write = () => { mkdirSync(join(cwd, "docs/concepts"), { recursive: true }); writeFileSync(join(cwd, FILE), '{"url":"https://claude.ai/artifact/PSQCR843phfF1A5"}'); };
beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "concept-links-"));
  run("init", "-q", "-b", "main");
  run("commit", "-q", "--allow-empty", "-m", "base");
  run("switch", "-qc", "feat/a");
});
afterEach(() => rmSync(cwd, { recursive: true, force: true }));
const scan = (o = {}) => privateConceptLinks({ cwd, range: "main...HEAD", isPrivate: () => false, ...o });

describe("privateConceptLinks (#1490)", () => {
  test("a committed link is found, also when a later commit removed the file", () => {
    write(); run("add", "-A"); run("commit", "-qm", "concept");
    expect(scan()).toEqual([FILE]);
    run("rm", "-q", FILE); run("commit", "-qm", "drop");
    expect(scan()).toEqual([FILE]);
  });
  test("an untracked record counts, a private repo and a record without a link do not", () => {
    write();
    expect(scan({ local: [FILE] })).toEqual([FILE]);
    expect(scan({ local: [FILE], isPrivate: () => true })).toEqual([]);
    writeFileSync(join(cwd, FILE), '{"url":null}');
    expect(scan({ local: [FILE] })).toEqual([]);
  });
  test("without a record nobody is asked", () => {
    expect(scan({ isPrivate: () => { throw new Error("asked"); } })).toEqual([]);
  });
});
