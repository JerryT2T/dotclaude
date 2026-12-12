const { parseMaxAge } = require("./usage-refresh.js");

test("usage-refresh: --max-age-min defaults to 2 and rejects junk", () => {
  expect(parseMaxAge([])).toBe(2);
  expect(parseMaxAge(["--max-age-min", "10"])).toBe(10);
  expect(parseMaxAge(["--max-age-min", "x"])).toBe(2);
  expect(parseMaxAge(["--max-age-min", "-1"])).toBe(2);
});
