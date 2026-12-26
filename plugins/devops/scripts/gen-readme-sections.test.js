import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(__dirname, "gen-readme-sections.mjs");
const REPO_ROOT = resolve(__dirname, "..", "..", "..");

describe("gen-readme-sections", () => {
  it("keeps README.md + architecture.html auto-markers in sync with the roster", () => {
    // --check exits non-zero (throws) when any marker is stale. Committed docs
    // must always be in sync — this is the regression guard the generator exists for.
    expect(() =>
      execFileSync(process.execPath, [SCRIPT, "--check", REPO_ROOT], { stdio: "pipe" }),
    ).not.toThrow();
    // 90s timeout, not the default 5s: the generator spawns a cold `node`
    // per README card example (all in parallel, ~10 s on a loaded Windows
    // machine, 35 s seen under a full parallel suite).
  }, 90000);

  it("a dollar sign in a hook's description reaches the README as written", () => {
    const root = mkdtempSync(join(tmpdir(), "gen-readme-"));
    const plugin = join(root, "plugins", "devops");
    try {
      for (const d of ["hooks/stop", "skills", "agents", "deep-knowledge"]) mkdirSync(join(plugin, d), { recursive: true });
      writeFileSync(join(plugin, "hooks", "hooks.json"), JSON.stringify({ hooks: { Stop: [{ hooks: [{ command: "node hooks/stop/stop.x.js" }] }] } }));
      writeFileSync(join(plugin, "hooks", "stop", "stop.x.js"), "/**\n * @description Warns above $1 and expands $& never.\n */\n");
      writeFileSync(join(root, "README.md"), "<!--devops:block:hook-lifecycle-->\nold\n<!--/devops:block:hook-lifecycle-->\nBy hand.\n");
      execFileSync(process.execPath, [SCRIPT, root], { stdio: "pipe" });
      const text = readFileSync(join(root, "README.md"), "utf8");
      expect(text).toContain("Warns above $1 and expands $& never.");
      expect(text.endsWith("<!--/devops:block:hook-lifecycle-->\nBy hand.\n")).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("never lists a channel-gated hook, skill or doc (feature-flags.md rule 3)", () => {
    const reg = JSON.parse(readFileSync(join(REPO_ROOT, "plugins", "devops", "features.json"), "utf8"));
    const names = Object.values(reg.features).flatMap((f) => [...(f.scripts || []), ...(f.skills || []), ...(f.docs || [])])
      .filter((p) => p.startsWith("hooks/") || p.startsWith("skills/") || p.startsWith("deep-knowledge/"))
      .filter((p) => !p.startsWith("hooks/lib/"))
      .map((p) => p.split("/").pop().replace(/\.(?:js|md)$/, ""));
    expect(names.length).toBeGreaterThan(0);
    for (const doc of ["README.md", join("plugins", "devops", "docs", "architecture.html")]) {
      const text = readFileSync(join(REPO_ROOT, doc), "utf8");
      for (const n of names) expect(text, `${doc} names gated ${n}`).not.toContain(n);
    }
  });
});
