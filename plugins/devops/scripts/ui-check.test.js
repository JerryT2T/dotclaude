import { describe, test, expect, beforeAll, afterAll } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "ui-check.js");
let dir, server, base;
beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "ui-check-"));
  fs.writeFileSync(path.join(dir, "good.html"), "<title>Good</title><h1>Hallo</h1><button onclick=\"this.textContent='Fertig'\">Los</button>");
  server = http.createServer((q, r) => {
    if (q.url === "/slow") { r.setHeader("content-type", "text/html"); r.end("<p>x</p><button onclick=\"fetch('/api')\">Speichern</button>"); return; }
    if (q.url === "/api") { setTimeout(() => { r.writeHead(500); r.end(); }, 900); return; }
    if (q.url !== "/") { r.writeHead(500); r.end(); return; }
    r.setHeader("content-type", "text/html");
    r.end("<title>Bad</title><p>x</p><script>fetch('/api').then(() => { throw new Error('kaputt'); }); console.error('rot')</script>");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}/`;
});
afterAll(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });

const run = (...args) => new Promise((resolve) => {
  const c = spawn(process.execPath, [SCRIPT, ...args, "--out", dir], { windowsHide: true });
  let out = "";
  c.stdout.on("data", (d) => { out += d; });
  c.on("close", (code) => resolve({ code, ...JSON.parse(out) }));
});

test("without a page it did not run, and says so with its own exit code", () => {
  const r = spawnSync(process.execPath, [SCRIPT, path.join(os.tmpdir(), "no-such-page.html")], { encoding: "utf8", windowsHide: true });
  expect(r.status).toBe(2);
  expect(JSON.parse(r.stdout)).toMatchObject({ ran: false, ok: false });
});

// Chromium is part of the cloud container; elsewhere the script answers exit 2 and the browser tools do the job.
const chromium = fs.existsSync("/opt/pw-browsers");
describe.skipIf(!chromium)("in the container's Chromium", { timeout: 60_000 }, () => {
  test("a working page: picture, clicked, no problems, headless wording", async () => {
    const r = await run(path.join(dir, "good.html"), "--click", "button", "--expect", "Fertig", "--name", "good");
    expect(r).toMatchObject({ code: 0, ran: true, ok: true, checked: "headless", title: "Good", problems: [] });
    expect(fs.statSync(r.picture).size).toBeGreaterThan(1000);
    expect(r.say.de).toMatch(/^headless geprüft/);
  });

  test("a page that draws nothing is empty, a page of fields is not", async () => {
    const html = {
      hidden: "<body style='display:none'><h1>Hallo</h1></body>",
      sprite: "<svg style='display:none'><symbol id='a'></symbol></svg><div id='root'></div>",
      fields: "<input placeholder='Name'>",
    };
    for (const [n, h] of Object.entries(html)) fs.writeFileSync(path.join(dir, `${n}.html`), h);
    for (const n of ["hidden", "sprite"]) expect((await run(path.join(dir, `${n}.html`))).problems, n).toEqual(["the page is empty"]);
    expect((await run(path.join(dir, "fields.html"))).problems).toEqual([]);
  });

  test("a request a click starts is waited for", async () => {
    const r = await run(`${base}slow`, "--click", "button");
    expect(r.problems.join("\n")).toContain("HTTP 500");
  });

  test("a broken page names the failed request, the exception and the console error", async () => {
    const r = await run(base, "--expect", "fehlt");
    expect(r.code).toBe(1);
    const all = r.problems.join("\n");
    for (const part of ["HTTP 500", "exception: kaputt", "console: rot", "text not on the page: fehlt"]) expect(all).toContain(part);
  });
});
