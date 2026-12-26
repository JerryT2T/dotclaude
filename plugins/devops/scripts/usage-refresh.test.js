const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { run, parseMaxAge } = require("./usage-refresh.js");

test("usage-refresh: --max-age-min defaults to 2 and rejects junk", () => {
  expect(parseMaxAge([])).toBe(2);
  expect(parseMaxAge(["--max-age-min", "10"])).toBe(10);
  expect(parseMaxAge(["--max-age-min", "x"])).toBe(2);
  expect(parseMaxAge(["--max-age-min", "-1"])).toBe(2);
});

test("usage-refresh: a snapshot with weekly null runs through", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "usage-refresh-"));
  fs.mkdirSync(path.join(home, ".claude"));
  fs.writeFileSync(path.join(home, ".claude", "usage-live.json"),
    JSON.stringify({ timestamp: new Date().toISOString(), session: { pct: 5, resetInMinutes: 100 }, weekly: null }));
  expect(run([], { home, env: {} })).toEqual({ started: false, ageMinutes: 0 });
  fs.rmSync(home, { recursive: true, force: true });
});
