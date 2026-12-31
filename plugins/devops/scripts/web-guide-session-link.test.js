// A web guide links back to the Claude Code session that runs it (header icons:
// a computer and a cloud), so the person always knows which chat a guide belongs to.
import { describe, test, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { JSDOM } = require("jsdom");
const { withToken, withSession, sessionLinks } = require("./web-guide.js");

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC = fs.readFileSync(path.join(__dirname, "web-guide-overlay.js"), "utf8");
const TOKEN = "0123456789abcdef0123456789abcdef";
const HOST = "local_261b907c-0803-4abd-8a7e-ad246557d221";
const ACCOUNT = "2c09286c-9312-465e-b73b-91063f8b4b59";
const ORG = "394def81-7313-4e65-8fcf-4fdccad965a3";
const APP = `claude://claude.ai/epitaxy/${HOST}`;
const WEB = "https://claude.ai/code/session_016SPWQ9ZiKaoQNHKESL5b25";
const STEP = { id: "1", index: 1, total: 3, title: "Anmelden", text: "Melde dich an." };

function headLinks(src) {
  const dom = new JSDOM("<!doctype html><html><body></body></html>", {
    url: "https://site.example/", runScripts: "outside-only", pretendToBeVisual: true,
  });
  const w = dom.window;
  let shadow = null;
  const orig = w.Element.prototype.attachShadow;
  w.Element.prototype.attachShadow = function (o) { shadow = orig.call(this, o); return shadow; };
  w.eval(src);
  w.claudeGuide.setStep(STEP, TOKEN);
  return [...shadow.querySelectorAll(".head a")];
}

describe("sessionLinks", () => {
  const env = {
    CLAUDE_CODE_HOST_SESSION_ID: HOST, CLAUDE_CODE_ACCOUNT_UUID: ACCOUNT, CLAUDE_CODE_ORGANIZATION_UUID: ORG,
    CLAUDE_CODE_EXECPATH: "C:/Data/pkg/claude-code/2.1.330/x/claude.exe",
  };

  test("app deep link from the host id, web link from the Remote Control bridge id", () => {
    const seen = [];
    const read = (f) => {
      seen.push(f.replace(/\\/g, "/"));
      if (f.replace(/\\/g, "/") === `C:/Data/pkg/claude-code-sessions/${ACCOUNT}/${ORG}/${HOST}.json`) {
        return { bridgeSessionIds: ["cse_016SPWQ9ZiKaoQNHKESL5b25"] };
      }
      throw new Error("ENOENT");
    };
    expect(sessionLinks(env, read)).toEqual({ app: APP, web: WEB });
    expect(seen.length).toBeGreaterThan(0);
  });

  test("no Remote Control → app link only; no host id → nothing", () => {
    expect(sessionLinks(env, () => ({ bridgeSessionIds: [] }))).toEqual({ app: APP, web: "" });
    expect(sessionLinks({}, () => { throw new Error("never read"); })).toEqual({ app: "", web: "" });
    expect(sessionLinks({ ...env, CLAUDE_CODE_HOST_SESSION_ID: "local_x & calc" })).toEqual({ app: "", web: "" });
  });

  test("a malformed bridge id never becomes a link", () => {
    expect(sessionLinks(env, () => ({ bridgeSessionIds: ["cse_x/../evil"] })).web).toBe("");
  });
});

describe("overlay header", () => {
  test("shows both session links when baked in", () => {
    const links = headLinks(withSession(withToken(SRC, TOKEN), { app: APP, web: WEB }));
    expect(links.map((a) => a.getAttribute("href"))).toEqual([APP, WEB]);
    expect(links[0].getAttribute("aria-label")).toMatch(/Desktop-App/);
    expect(links.map((a) => a.querySelectorAll("svg path").length + a.textContent)).toEqual(["1", "1"]); // drawn, no emoji
    expect(links[1].target).toBe("_blank");
    expect(links[1].rel).toMatch(/noopener/);
  });

  test("no links without session data, and a forged link is dropped", () => {
    expect(headLinks(withToken(SRC, TOKEN))).toHaveLength(0);
    const forged = headLinks(withSession(withToken(SRC, TOKEN), { app: "javascript:alert(1)", web: "https://evil.example/" }));
    expect(forged).toHaveLength(0);
  });
});
