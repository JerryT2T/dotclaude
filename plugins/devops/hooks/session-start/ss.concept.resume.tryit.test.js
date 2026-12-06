import { describe, test, expect } from "vitest";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { buildTryItCheck } from "./ss.concept.resume.js";

// #1287: the resume relaunches the bridge, but a try-it dev server of the
// previous session is gone too; the button then led to a browser error page.

const REPORT = (href) => `<!doctype html><html><body>
  <section data-iteration="3" data-final-report data-active>
    <div class="fr-results"><a class="fr-try" href="${href}">▶ Selbst ausprobieren</a></div>
  </section></body></html>`;

describe("ss.concept.resume — try-it check (#1287)", () => {
  test("a dead local target is named with the restart-or-replace instruction; a live one or none says nothing", async () => {
    const line = await buildTryItCheck(REPORT("http://localhost:4200/app"), { probe: async () => false });
    expect(line).toContain("TRY-IT CHECK");
    expect(line).toContain("http://localhost:4200/app");
    expect(line).toMatch(/dev server on exactly that origin/);
    expect(line).toMatch(/\.fr-try-auth note/);
    expect(line).toMatch(/POST \/reload/);
    expect(await buildTryItCheck(REPORT("http://localhost:4200/app"), { probe: async () => true })).toBe("");
    expect(await buildTryItCheck(REPORT("https://example.com/live"), { probe: async () => false })).toBe("");
    expect(await buildTryItCheck("")).toBe("");
  });

  test("the resume path of a concept whose live round is such a report instructs the check before the page is opened", () => {
    const HOOK = path.resolve(import.meta.dirname, "ss.concept.resume.js");
    const PLUGIN_ROOT = path.resolve(import.meta.dirname, "..", "..");
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "concept-tryit-"));
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "concept-tryit-home-"));
    try {
      fs.mkdirSync(path.join(home, ".claude"));
      fs.writeFileSync(path.join(home, ".claude", "settings.json"), JSON.stringify({ enabledPlugins: { "devops@dotclaude": true } }));
      fs.mkdirSync(path.join(cwd, ".claude"));
      fs.mkdirSync(path.join(cwd, "docs", "concepts"), { recursive: true });
      const html = "docs/concepts/2026-12-01-try.html";
      fs.writeFileSync(path.join(cwd, html), REPORT("http://127.0.0.1:1/app"));
      fs.writeFileSync(path.join(cwd, ".claude", "concept-active.json"), JSON.stringify({
        port: 1, html_path: html, slug: "try", started_at: new Date().toISOString(),
      }));
      const r = spawnSync(process.execPath, [HOOK], {
        cwd,
        input: JSON.stringify({ session_id: `vitest-tryit-${process.pid}`, source: "startup" }),
        env: { ...process.env, CLAUDE_PLUGIN_ROOT: PLUGIN_ROOT, HOME: home, USERPROFILE: home },
        encoding: "utf8",
        timeout: 20_000,
      });
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("TRY-IT CHECK (#1287)");
      expect(r.stdout).toContain("http://127.0.0.1:1/app");
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
      fs.rmSync(home, { recursive: true, force: true });
    }
  }, 30_000);
});
