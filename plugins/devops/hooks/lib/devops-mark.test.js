import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { mark, ICON, NAMED, TAG } = require("./devops-mark.js");
const { blockVerdict } = require("./block-prompt.js");
const { notifyCommand } = require("../../scripts/lib/desktop-notify.js");

describe("devops-mark", () => {
  it("puts the name behind the leading icon, in the first line only", () => {
    expect(mark("Claude-Konfig-Backup: heute 10:49 gesichert")).toBe("devops: Claude-Konfig-Backup: heute 10:49 gesichert");
    expect(mark("⚠ Hier: 3 Branches\nℹ 2 Issues")).toBe("⚠ devops: Hier: 3 Branches\nℹ 2 Issues");
    expect(mark("🖼️ Bild")).toBe("🖼️ devops: Bild");
    expect(mark("✓ **Ship verify**")).toBe("✓ devops: **Ship verify**");
  });

  it("never doubles the name, and does not mistake it inside a text for the sender", () => {
    for (const t of ["⚠ devops: lokal 1", "devops-Mod hat nicht geladen", "⚡ **devops: Plugin aktualisiert**", "devops v0.4.0"]) {
      expect(mark(t)).toBe(t);
      expect(mark(mark(t))).toBe(t);
    }
    expect(mark("[devops] autosaved x")).toBe("devops: autosaved x");
    expect(mark("3 Branches in P:/x/devops")).toBe("devops: 3 Branches in P:/x/devops");
    expect(mark("2 Notizen")).toBe("devops: 2 Notizen");
  });

  it("leaves an empty text empty", () => {
    expect(mark("")).toBe("");
    expect(mark(undefined)).toBe("");
  });

  it("marks every block panel and every desktop toast", () => {
    expect(JSON.parse(blockVerdict("💾 NOTIZ #3 GESPEICHERT\n   „x“")).reason).toBe("💾 devops: NOTIZ #3 GESPEICHERT\n   „x“");
    const env = (m) => notifyCommand(m, "win32").opts.env.DEVOPS_NOTIFY_TITLE;
    expect(env({ title: "Home-Backup", body: "fehlgeschlagen" })).toBe("devops: Home-Backup");
    expect(env({ title: "Claude Plugin Updated", body: "devops v1.0.0 — restart" })).toBe("Claude Plugin Updated");
    expect(env({ title: "x".repeat(200), body: "" }).length).toBeLessThanOrEqual(80);
  });

  it("the name is spelled devops wherever a person reads about the plugin", () => {
    for (const f of ["../../.claude-plugin/plugin.json", "../../../../.claude-plugin/marketplace.json", "../../../../README.md", "../../docs/architecture.html", "../mods/format.ts", "../mods/home.tsx", "../mods/index.tsx"]) {
      expect(readFileSync(fileURLToPath(new URL(f, import.meta.url)), "utf8"), f).not.toMatch(/\bDev[oO]ps\b/);
    }
  });

  it("the mods carry the same rule", () => {
    const src = readFileSync(fileURLToPath(new URL("../mods/format.ts", import.meta.url)), "utf8");
    expect(src).toContain(`/${ICON.source}/${ICON.flags}.exec(text)`);
    expect(src).toContain(`/${NAMED.source}/${NAMED.flags}.test(rest)`);
    expect(src).toContain(`.replace(/${TAG.source}/${TAG.flags}, 'devops: ')`);
  });
});
