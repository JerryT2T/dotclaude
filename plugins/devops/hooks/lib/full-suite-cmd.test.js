import { describe, test, expect } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { trailingFullSuite, containsFullSuite, unwrapFiltered } = require("./full-suite-cmd.js");
const { rewrite } = require("../pre-tool-use/pre.bash.output-filter.js");

const ROOT = "C:/Users/x/plugin root";

describe("a full-suite run stays one when the output filter wraps it", () => {
  test("what the filter hook writes is recognised as the run it wraps", () => {
    for (const cmd of ["npm test", "npx vitest run", "npm run test"]) {
      const wrapped = rewrite(cmd, ROOT);
      expect(wrapped, cmd).toContain("run-filtered.js");
      expect(unwrapFiltered(wrapped)).toBe(cmd);
      expect(trailingFullSuite(wrapped)).toEqual(trailingFullSuite(cmd));
      expect(trailingFullSuite(wrapped)).toEqual({ segment: cmd, cdTo: null });
      expect(containsFullSuite(wrapped)).toBe(true);
    }
  });

  test("a leading cd stays outside the wrapper and is still read", () => {
    const wrapped = rewrite("cd sub && npm test", ROOT);
    expect(trailingFullSuite(wrapped)).toEqual({ segment: "npm test", cdTo: "sub" });
  });

  test("a wrapped filtered run is still not a full suite", () => {
    const wrapped = rewrite("npx vitest run plugins/a.test.js", ROOT);
    expect(trailingFullSuite(wrapped)).toBeNull();
    expect(containsFullSuite(wrapped)).toBe(false);
  });

  test("unquoted and single-quoted runner paths unwrap too, other commands are untouched", () => {
    expect(unwrapFiltered("node /p/scripts/run-filtered.js -- npm test")).toBe("npm test");
    expect(unwrapFiltered("node '/p q/scripts/run-filtered.js' -- npm test")).toBe("npm test");
    expect(unwrapFiltered("node build.js -- npm test")).toBe("node build.js -- npm test");
  });
});

describe("trailingFullSuite: what a pass may be recorded for", () => {
  test("the directory the suite ran in, quoted, nested or pushed", () => {
    for (const [cmd, cdTo] of [
      ['cd "C:/Meine Projekte/app" && npm test', "C:/Meine Projekte/app"],
      ["cd '/a b' && git pull && npm test", "/a b"],
      ["cd a && cd b && npm test", "a/b"],
      ["cd a && cd /b && npm test", "/b"],
      ["pushd x && npm test", "x"],
    ]) expect(trailingFullSuite(cmd), cmd).toEqual({ segment: "npm test", cdTo });
  });

  test("a directory change it cannot read is no record", () => {
    for (const cmd of ["cd - && npm test", "cd && npm test", "cd a && popd && npm test", 'cd "$A"/b && npm test'])
      expect(trailingFullSuite(cmd), cmd).toBeNull();
  });

  test("a run of part of the suite, or of another one, is not the full suite", () => {
    for (const flags of ["-t foo", "--testNamePattern=foo", "--shard=1/8", "--shard 1/8", "--dir src", "--project a", "--exclude=x", "--root ../x", "--config e2e.config.js"])
      expect(trailingFullSuite(`npx vitest run ${flags}`), flags).toBeNull();
    expect(trailingFullSuite("npx vitest run --reporter=dot --maxWorkers 2")).not.toBeNull();
    // the guards still see a sharded run as the heavy run it is
    expect(containsFullSuite("npx vitest run --shard=1/8")).toBe(true);
  });

  test("only flags known to be harmless leave a run whole", () => {
    for (const cmd of ["npx vitest run --test-name-pattern=foo", "npx vitest run --clearCache", "npx vitest run --run=false", "npx vitest run --some-new-flag",
      "npm test -- -t foo", "npm test -- --shard=1/2", "npm test --prefix ../x", "npm test --if-present", "npm test -w pkg", "FILTER=a npm test",
      "npx jest", "npx jest --shard=1/2", "node --test --test-name-pattern=a", "pytest -k foo"])
      expect(trailingFullSuite(cmd), cmd).toBeNull();
    for (const cmd of ["npm test", "npm t --silent", "npm run test -- --reporter=dot", "CI=1 npx vitest run --reporter dot --no-color", "vitest run --pool=forks --max-workers=2 --silent=passed-only"])
      expect(trailingFullSuite(cmd), cmd).toEqual({ segment: cmd, cdTo: null });
  });

  test("a redirect keeps the exit code, a pipe or a background run does not", () => {
    for (const cmd of ["npm test 2>&1", "npm test > /tmp/a.log 2>&1", "npm test &> a.log", "npm test 2>/dev/null"])
      expect(trailingFullSuite(cmd), cmd).toEqual({ segment: "npm test", cdTo: null });
    for (const cmd of ["npm test 2>&1 | tail -5", "set -o pipefail && npm test | tail", "npm test 2>&1 &", "npm test || true", "npm test; echo $?"])
      expect(trailingFullSuite(cmd), cmd).toBeNull();
  });
});
