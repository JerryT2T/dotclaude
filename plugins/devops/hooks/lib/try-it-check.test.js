import { describe, test, expect } from "vitest";
import http from "node:http";
import { createRequire } from "node:module";

const t = createRequire(import.meta.url)("./try-it-check.js");

const listen = (handler) => new Promise((r) => { const s = http.createServer(handler); s.listen(0, "127.0.0.1", () => r(s)); });
async function closedPort() {
  const s = await listen(() => {});
  const { port } = s.address();
  await new Promise((r) => s.close(r));
  return port;
}

describe("try-it-check (#1287)", () => {
  test("finds the distinct local .fr-try hrefs only", () => {
    const html = `
      <a class="fr-try" href="http://localhost:4200/app?x=1&amp;y=2">▶</a>
      <a href="http://localhost:9/no-class">x</a>
      <a class="btn fr-try big" href='http://127.0.0.1:3000/'>▶</a>
      <a class="fr-try" href="https://example.com/live">▶</a>
      <a class="fr-try-auth" href="http://localhost:1/">note</a>
      <a class="fr-try" href="http://localhost:4200/app?x=1&amp;y=2">dup</a>`;
    expect(t.localTryItTargets(html)).toEqual(["http://localhost:4200/app?x=1&y=2", "http://127.0.0.1:3000/"]);
    expect(t.localTryItTargets("")).toEqual([]);
    expect(t.isLocalUrl("http://[::1]:8080/")).toBe(true);
    expect(t.isLocalUrl("file:///C:/x.html")).toBe(false);
  });

  test("any HTTP answer is alive (a 404 too); a closed port is dead — async and sync", async () => {
    const srv = await listen((_q, res) => { res.statusCode = 404; res.end(); });
    try {
      const up = `http://127.0.0.1:${srv.address().port}/x`;
      const down = `http://localhost:${await closedPort()}/x`;
      expect(await t.probeUrl(up, 1000)).toBe(true);
      expect(await t.probeUrl(down, 1000)).toBe(false);
      const html = `<a class="fr-try" href="${up}">a</a><a class="fr-try" href="${down}">b</a>`;
      expect(await t.deadTryItTargets(html)).toEqual([down]);
      expect(t.deadTryItTargetsSync(html, (u) => u === up)).toEqual([down]);
    } finally { srv.close(); }
  });

  test("probeUrlSync runs the probe in a child", async () => {
    const down = `http://localhost:${await closedPort()}/x`;
    expect(t.probeUrlSync(down, 800)).toBe(false);
  }, 15_000);
});
