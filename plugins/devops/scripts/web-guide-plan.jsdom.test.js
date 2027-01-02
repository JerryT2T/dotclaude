// The planned route (protocol.md § Plan): the panel holds all steps, moves on
// by itself when the page proves a step done, survives a page change without a
// model turn, and stops only where Claude has to decide.
import { describe, test, expect, vi, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { JSDOM } = require("jsdom");
const { buildBundle, validatePlan, validateExpect, batches, LOADER } = require("./web-guide.js");

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(__dirname, "web-guide.js");
const SRC = fs.readFileSync(path.join(__dirname, "web-guide-overlay.js"), "utf8");
const TOKEN = "0123456789abcdef0123456789abcdef";

const step = (id, extra) => ({ id, index: Number(id), total: 5, title: `Schritt ${id}`, text: `Mach **${id}**.`, why: "decision", ...extra });
const PLAN = [
  step("1", { expect: { url: "/settings" } }),
  step("2", { expect: { text: ["Neuer Key", "New key"] } }),
  step("3", { expect: { text: "Key created" } }),
  step("4", { input: { type: "secret", name: "api_key", label: "API-Key" } }),
];

const windows = [];
afterEach(() => { for (const w of windows.splice(0)) w.close(); });

function page({ plan = PLAN, at, url = "https://site.example/", body = "<h1>Start</h1>", session, now, guide, focus = false } = {}) {
  const dom = new JSDOM(`<!doctype html><html><body>${body}</body></html>`, { url, runScripts: "outside-only", pretendToBeVisual: true });
  const w = dom.window;
  windows.push(w);
  if (now) w.Date.now = () => now;
  w.document.hasFocus = () => focus; // jsdom versions differ on the default
  if (session) for (const [k, v] of Object.entries(session)) w.sessionStorage.setItem(k, v);
  let shadow = null;
  const orig = w.Element.prototype.attachShadow;
  w.Element.prototype.attachShadow = function (o) { shadow = orig.call(this, o); return shadow; };
  const start = w.eval(buildBundle(SRC, plan, null, guide));
  const result = start(TOKEN, at);
  w.Element.prototype.attachShadow = orig;
  const p = {
    w, start, result, api: w.claudeGuide, shadow: () => shadow,
    id: () => w.claudeGuide.state().stepId,
    btn: (text) => [...shadow.querySelectorAll("button")].find((b) => b.textContent === text),
    status: () => (shadow.querySelector(".status") || {}).textContent,
    show: (html) => { w.document.body.innerHTML = html; },
    poll: async (ms = 0, ack = 0, n = 0) => {
      const r = await w.claudeGuide.poll(ms, TOKEN, ack, n);
      return r[0] === "{" ? JSON.parse(r) : r;
    },
    session: () => Object.fromEntries(Object.keys(w.sessionStorage).map((k) => [k, w.sessionStorage.getItem(k)])),
  };
  return p;
}
const until = (fn) => vi.waitFor(() => { if (!fn()) throw new Error("not yet"); }, { timeout: 5000, interval: 50 });

const unmetOnRecord = (p, id) => until(() => (JSON.parse(p.session().__wg || "{}").unmet || []).includes(id));
const armed = (p) => unmetOnRecord(p, p.id());

describe("the panel moves on by itself", () => {
  test("a met signal advances without a click, and only quietly", async () => {
    const p = page({ url: "https://site.example/settings", plan: PLAN.slice(1) });
    expect(p.result).toBe("injected");
    await armed(p);
    p.show("<h2>New key</h2>");
    await until(() => p.id() === "3");
    expect(p.status()).toContain("Erledigt: Schritt 2");
    const r = await p.poll();
    expect(r.type).toBe("timeout"); // nothing for Claude to decide
    expect(r.at).toBe("3");
    expect(r.events).toEqual([expect.objectContaining({ type: "next", stepId: "2", now: "3", auto: true, quiet: true })]);
  });

  test("a signal that was there from the start proves nothing", async () => {
    const p = page({ plan: PLAN.slice(1), body: "<button>New key</button>" });
    await new Promise((r) => setTimeout(r, 1300));
    expect(p.id()).toBe("2");
    p.btn("Weiter").click(); // the person says so: that counts
    expect(p.id()).toBe("3");
  });

  test("a corrected signal has to be seen missing itself before it proves anything", async () => {
    const correct = {
      setStep: (p, s) => p.api.setStep(s, TOKEN),
      setPlan: (p, s) => p.api.setPlan([s, PLAN[3]], TOKEN, "2", "r2"),
    };
    for (const how of Object.keys(correct)) {
      const p = page({ plan: PLAN.slice(1), body: "<h2>API keys</h2>" });
      await armed(p);
      expect(correct[how](p, step("2", { expect: { text: "API keys" } })), how).toBe("ok");
      await new Promise((r) => setTimeout(r, 1700));
      expect(p.id(), how).toBe("2");
    }
  });

  test("a step that takes longer than 30 min survives a page change while Claude listens", async () => {
    const p = page();
    p.api.go("3", TOKEN);
    const at = Date.now();
    p.w.Date.now = () => at + 29 * 60_000;
    await p.poll();
    const next = page({ session: p.session(), url: "https://site.example/keys", now: at + 40 * 60_000 });
    expect(next.id()).toBe("3");
  });

  test("a guide that slept for hours comes back at its step; the same route of a later guide starts anew", () => {
    const p = page();
    p.api.go("3", TOKEN);
    const later = { session: p.session(), now: Date.now() + 5 * 3600_000 };
    expect(page(later).id()).toBe("3");
    expect(page({ ...later, guide: "later" }).id()).toBe("1");
  });

  test("a site that empties its storage while leaving does not lose the panel", () => {
    const p = page({ session: { wgS: "(source)" } });
    p.api.go("2", TOKEN);
    p.w.sessionStorage.clear();
    p.w.dispatchEvent(new p.w.Event("beforeunload"));
    expect(p.session().wgS).toBe("(source)");
    expect(page({ session: p.session() }).id()).toBe("2");
    p.api.destroy(TOKEN);
    p.w.dispatchEvent(new p.w.Event("beforeunload"));
    expect(p.session().wgS).toBeUndefined();
  });

  test("a text that only loads late is no proof", async () => {
    const p = page({ plan: PLAN.slice(1), body: "" });
    setTimeout(() => p.show("<button>New key</button>"), 300);
    await new Promise((r) => setTimeout(r, 2200));
    expect(p.id()).toBe("2");
  });

  test("a quiet event does not end a waiting poll, a question does", async () => {
    const p = page({ plan: PLAN.slice(1) });
    let answer = null;
    p.poll(30000).then((r) => { answer = r; });
    await armed(p);
    p.show("<h2>New key</h2>");
    await until(() => p.id() === "3");
    expect(answer).toBe(null);
    const field = p.shadow().querySelector(".comment input");
    field.value = "Brauche ich Admin-Rechte?";
    field.dispatchEvent(new p.w.Event("input"));
    p.btn("Senden").click();
    await until(() => answer);
    expect(answer.type).toBe("events");
    expect(answer.events.map((e) => e.type)).toEqual(["next", "comment"]);
    // the route stays open while Claude answers
    expect(p.status()).toContain("Du kannst schon weitermachen");
    expect(p.btn("Weiter").disabled).toBe(false);
    expect(p.api.note("Nein, **Member** reicht.", TOKEN)).toBe("ok");
    expect(p.shadow().querySelector(".note").textContent).toContain("Member");
  });
});

describe("Weiter is checked on the spot", () => {
  test("not visible yet: stays, tells Claude, and the person can still go on", async () => {
    const p = page({ plan: PLAN.slice(1) });
    p.btn("Weiter").click();
    expect(p.id()).toBe("2");
    expect(p.status()).toContain("noch nicht zu sehen");
    const r = await p.poll();
    expect(r).toMatchObject({ type: "events", at: "2", events: [{ type: "next", stepId: "2", unmet: true }] });
    p.btn("Trotzdem weiter").click();
    expect(p.id()).toBe("3");
    const again = await p.poll(0, r.events[0].ts);
    expect(again.events).toEqual([expect.objectContaining({ forced: true, now: "3" })]);
    expect(again.type).toBe("events"); // forced past a missing signal: Claude looks
  });

  test("not visible yet, then it appears: moves on alone", async () => {
    const p = page({ plan: PLAN.slice(1) });
    await armed(p);
    p.btn("Weiter").click();
    p.show("<h2>Neuer Key</h2>");
    await until(() => p.id() === "3");
  });

  test("the person is ahead: a later proven step takes the earlier ones along", async () => {
    const p = page({ plan: PLAN });
    // On record first: a fixed wait was too short on a slow CI runner.
    await unmetOnRecord(p, "3");
    p.show("<h2>Key created</h2>"); // step 3 done, 1 and 2 no longer provable
    p.btn("Weiter").click();
    expect(p.id()).toBe("4");
    expect((await p.poll()).events[0]).toMatchObject({ stepId: "1", skipped: ["2", "3"], now: "4" });
  });

  test("Zurück shows an earlier step and never throws the person forward", async () => {
    const p = page({ plan: PLAN.slice(1) });
    await armed(p);
    p.show("<h2>New key</h2>");
    await until(() => p.id() === "3");
    p.btn("Zurück").click();
    expect(p.id()).toBe("2");
    await new Promise((r) => setTimeout(r, 1300));
    expect(p.id()).toBe("2");
    p.btn("Weiter").click();
    expect(p.id()).toBe("3");
    expect((await p.poll()).events).toHaveLength(1);
  });
});

describe("the frame around the control a step names", () => {
  const boxed = (p, rect) => {
    p.w.Element.prototype.getBoundingClientRect = function () {
      return { left: 10, top: 20, right: 110, bottom: 50, width: 100, height: 30, ...(this.dataset && this.dataset.hide ? { width: 0, height: 0 } : rect) };
    };
  };
  const plan = [step("1", { target: ["Schlüssel erstellen", "Create key"], expect: { text: "New key" } }), step("2", { hold: true })];

  test("one match is framed", async () => {
    const p = page({ plan });
    boxed(p);
    p.show("<button data-hide=1>Create key</button><button>Create  key</button>");
    await until(() => !p.shadow().querySelector(".ring").hidden);
    expect(p.shadow().querySelector(".ring").style.width).toBe("112px");
    expect((await p.poll()).target).toBeUndefined();
  });

  test("no match and several matches frame nothing, and Claude hears of it", async () => {
    const p = page({ plan });
    boxed(p);
    await until(() => p.shadow().querySelector(".ring").hidden);
    expect((await p.poll()).target).toBe("missing");
    p.show("<button>Create key</button><a>Create key</a>");
    await new Promise((r) => setTimeout(r, 700));
    expect((await p.poll()).target).toBe("many");
    expect(p.shadow().querySelector(".ring").hidden).toBe(true);
  });

  test("a control outside the view is announced in the panel", async () => {
    const p = page({ plan });
    boxed(p, { top: 5000, bottom: 5030 });
    p.show("<button>Create key</button>");
    await until(() => p.shadow().querySelector(".body").textContent.includes("Weiter unten"));
    expect(p.shadow().querySelector(".ring").hidden).toBe(true);
  });
});

describe("gates wait for Claude", () => {
  test("a secret step holds, go() and setStep() release it", async () => {
    const p = page({ plan: [PLAN[3], step("5", { hold: true })] });
    const field = p.shadow().querySelector("input[type=password]");
    field.value = "sk-1";
    field.dispatchEvent(new p.w.Event("input"));
    p.btn("Weiter").click();
    expect(p.id()).toBe("4");
    expect(JSON.stringify(p.session())).not.toContain(p.w.btoa("sk-1"));
    const r = await p.poll();
    expect(r.events[0]).toMatchObject({ name: "api_key", encoding: "base64", value: p.w.btoa("sk-1") });
    expect(r.token).toBe(TOKEN);
    expect(p.api.go("", "wrong")).toBe("bad-token");
    expect(p.api.go("", TOKEN)).toBe("ok");
    expect(p.id()).toBe("5");
    expect(p.api.go("", TOKEN)).toBe("no-such-step");
    expect(p.api.setStep({ id: "done", index: 5, total: 5, title: "Fertig", text: "Alles da.", done: true }, TOKEN)).toBe("ok");
    expect(p.id()).toBe("done");
    p.btn("Fertig").click();
    expect((await p.poll(0, r.events[0].ts)).events[0]).toMatchObject({ type: "next", stepId: "done" });
  });

  test("a hold step with a signal reports itself, but does not move", async () => {
    const p = page({ plan: [step("1", { hold: true, expect: { text: "Saved" } }), step("2", { hold: true })] });
    await unmetOnRecord(p, "1");
    p.show("<p>Saved</p>");
    await until(() => (p.status() || "").includes("Claude prüft"));
    expect(p.id()).toBe("1");
    expect((await p.poll()).events[0]).toMatchObject({ auto: true, stepId: "1" });
  });

  test("a correction goes in front of the open steps; the route continues after it", () => {
    const p = page({ plan: PLAN.slice(1) });
    expect(p.api.setStep({ ...step("2b", {}), index: 2 }, TOKEN)).toBe("ok");
    expect(p.id()).toBe("2b");
    p.btn("Weiter").click();
    expect(p.id()).toBe("3");
    expect(p.api.setStep({ id: "x" }, TOKEN)).toBe("invalid-step");
    expect(p.api.setStep({ ...PLAN[3], title: "Neu" }, TOKEN)).toBe("patched"); // a coming step: stays put
    expect(p.id()).toBe("3");
    p.btn("Zurück").click();
    expect(p.id()).toBe("2b");
  });
});

describe("poll() loses nothing", () => {
  test("events come again until they are acknowledged; the rest of a chain returns at once", async () => {
    const p = page({ plan: [step("1", { hold: true }), step("2", { hold: true })] });
    p.btn("Weiter").click();
    const a = await p.poll(30000, 0, 0);
    expect(await p.poll(30000, 0, 1)).toBe("seen");
    const b = await p.poll(30000, 0, 0); // the answer got lost: asked again
    expect(b.events).toEqual(a.events);
    expect((await p.poll(0, a.events[0].ts)).events).toBeUndefined();
  });

  test("a wrong token gets nothing", async () => {
    const p = page();
    expect(JSON.parse(await p.api.poll(0, "nope", 0, 0))).toEqual({ type: "bad-token" });
    expect(p.api.setPlan(PLAN, "nope")).toBe("bad-token");
    expect(p.api.note("x", "nope")).toBe("bad-token");
  });

  test("a leaving page ends the poll cleanly", async () => {
    const p = page();
    const waiting = p.poll(30000);
    p.w.dispatchEvent(new p.w.Event("beforeunload"));
    expect(await waiting).toBe("leaving");
    expect(await p.poll(30000, 0, 1)).toBe("leaving");
  });
});

describe("page changes", () => {
  test("same origin: the stored route goes on, and the reached address counts as done", async () => {
    const a = page();
    const b = page({ session: a.session(), url: "https://site.example/settings" });
    expect(b.result).toBe("injected");
    await until(() => b.id() === "2");
    // a correction made before the change survives it
    b.api.setStep({ ...step("2", { expect: { text: "Neu" } }), title: "Anders" }, TOKEN);
    const c = page({ session: b.session(), url: "https://site.example/settings/x" });
    expect(c.shadow().querySelector(".t").textContent).toBe("Anders");
  });

  test("another origin: starts at the step Claude names", async () => {
    const p = page({ at: "2", url: "https://login.example/", body: "<h2>New key</h2>" });
    expect(p.id()).toBe("2");
    await until(() => p.id() === "3"); // it was open before the change, so its signal counts
  });

  test("a new route replaces the running one, the same file again changes nothing", () => {
    const p = page();
    expect(p.start(TOKEN)).toBe("already-injected");
    const next = p.w.eval(buildBundle(SRC, [step("7", { hold: true })], null));
    expect(next(TOKEN)).toBe("replan:ok");
    expect(p.id()).toBe("7");
  });

  test("destroy() leaves no trace of the route", () => {
    const p = page();
    p.w.sessionStorage.setItem("wgS", "x");
    expect(p.api.destroy(TOKEN)).toBe("ok");
    expect(p.session()).toEqual({});
  });
});

// Claude operates the site; the panel only comes up for what is the person's.
describe("Claude's own steps", () => {
  const own = (id, extra) => ({ id, index: Number(id), total: 5, title: `Claude ${id}`, by: "claude", ...extra });
  const ROUTE = [
    own("1", { expect: { url: "/login" } }),
    step("2", { why: "login", title: "Einloggen", expect: { url: "/home" } }),
    own("3"),
    own("4", { expect: { text: "Key created" } }),
    step("5", { why: "secret", title: "Key kopieren", input: { type: "secret", name: "api_key", label: "API-Key" } }),
  ];
  const work = (p) => p.shadow().querySelector(".work");
  const shown = (el) => el.style.display !== "none";
  const MARK = (p, id) => p.start(TOKEN, id);
  const read = (p, sel = ".work") => [...p.shadow().querySelector(`${sel} .read`).children].map((c) => c.textContent).join("|");
  const label = (p) => work(p).querySelector(".k").textContent;

  test("show the work display instead of the panel, with the distance to the next stop", () => {
    const p = page({ plan: ROUTE });
    expect(shown(work(p))).toBe(true);
    expect(shown(p.shadow().querySelector(".panel"))).toBe(false);
    expect(shown(p.shadow().querySelector(".fab"))).toBe(false);
    expect(work(p).textContent).toContain("Claude arbeitet");
    expect(work(p).querySelector(".now").textContent).toBe("Claude 1");
    expect(read(p)).toBe("0 %|Du bist dran in|~0:20");
    expect(work(p).textContent).toContain("Dann brauche ich dich: Einloggen");
    expect(work(p).querySelector(".brand").textContent).toBe("devops");
    expect(p.api.state().working).toBe(true);
    MARK(p, "3");
    expect(read(p)).toMatch(/^40 %\|Du bist dran in\|~0:\d\d$/);
    expect(work(p).textContent).toContain("Dann brauche ich dich: Key kopieren");
  });

  test("the countdown follows Claude's estimate, then its real pace, and never claims to be exact", () => {
    const at = Date.now(); // a clock that only moves when the test says so
    const p = page({ now: at, plan: [own("1", { secs: 30 }), own("2", { secs: 60 }), step("3", { why: "login", hold: true })] });
    const time = () => read(p).split("|").slice(1).join(" ");
    expect(time()).toBe("Du bist dran in ~1:30");
    p.w.Date.now = () => at + 60_000; // twice as long as thought
    MARK(p, "2");
    expect(time()).toBe("Du bist dran in ~2:00");
    p.w.Date.now = () => at + 60_000 + 110_000;
    MARK(p, "2");
    expect(time()).toBe("Du bist dran in ~0:10");
    p.w.Date.now = () => at + 60_000 + 130_000;
    MARK(p, "2");
    expect(time()).toBe("Du bist dran gleich");
  });

  test("what is far off gets a clock time, and a long wait is no sign of a dead Claude", async () => {
    const p = page({ plan: [own("1", { secs: 1800 }), step("2", { why: "login", hold: true })] });
    expect(read(p)).toMatch(/\|Du bist dran um\|~\d{1,2}:\d\d$/);
    const at = Date.now();
    p.w.Date.now = () => at + 600_000;
    await until(() => label(p) === "Claude wartet");
    expect(p.w.document.title).toMatch(/^⏳ ~\d{1,2}:\d\d Uhr/);
  });

  test("the states tell sent, read, at work and thinking apart", async () => {
    const p = page({ plan: ROUTE });
    MARK(p, "2");
    expect(read(p, ".panel")).toMatch(/^20 %\|Danach Pause\|~0:\d\d$/);
    p.btn("Weiter").click();
    p.btn("Trotzdem weiter").click();
    expect(label(p)).toBe("Abgeschickt");
    const at = Date.now();
    p.w.Date.now = () => at + 2_000;
    await p.poll();
    await until(() => label(p) === "Claude prüft");
    MARK(p, "3");
    expect(label(p)).toBe("Claude arbeitet");
    p.w.Date.now = () => at + 12_000;
    await until(() => label(p) === "Claude überlegt");
  });

  test("the panel comes up by itself when the person is needed, and says why", () => {
    const p = page({ plan: ROUTE });
    MARK(p, "2");
    expect(shown(work(p))).toBe(false);
    expect(shown(p.shadow().querySelector(".panel"))).toBe(true);
    expect(p.shadow().querySelector(".panel").textContent).toContain("Zugangsdaten gibt Claude nie ein");
    expect(p.w.document.title).toContain("Du bist dran");
  });

  test("the tab's title does not call a person who is already looking at the page", () => {
    const p = page({ plan: ROUTE });
    p.w.document.hasFocus = () => true;
    MARK(p, "2");
    expect(p.w.document.title).not.toContain("Du bist dran");
  });

  test("a step of the person that the page proves done wakes Claude", async () => {
    const p = page({ plan: ROUTE, url: "https://site.example/home" });
    MARK(p, "2");
    p.btn("Weiter").click();
    expect(p.id()).toBe("3");
    expect(shown(work(p))).toBe(true);
    const r = await p.poll();
    expect(r.type).toBe("events");
    expect(r.events[0]).toMatchObject({ type: "next", stepId: "2", now: "3" });
    expect(p.w.document.title).not.toContain("Du bist dran");
  });

  test("Claude's step proven by the page moves on without waking it, MARK never turns back", async () => {
    const p = page({ plan: ROUTE.slice(2) });
    MARK(p, "4");
    await unmetOnRecord(p, "4");
    p.show("<h2>Key created</h2>");
    await until(() => p.id() === "5");
    expect((await p.poll()).type).toBe("timeout");
    const field = p.shadow().querySelector("input.f");
    field.value = "halb";
    field.dispatchEvent(new p.w.Event("input"));
    expect(MARK(p, "4")).toBe("already-injected");
    expect(MARK(p, "5")).toBe("already-injected");
    expect(p.api.go("5", TOKEN)).toBe("ok");
    expect(p.shadow().querySelector("input.f").value).toBe("halb");
  });

  test("Anhalten stops the running batch at the next MARK, also after a page change", async () => {
    const p = page({ plan: ROUTE.slice(2) });
    p.btn("Anhalten").click();
    expect(work(p).textContent).toContain("Angehalten");
    expect(() => MARK(p, "4")).toThrow(/GUIDE .*"pause"/);
    expect(p.id()).toBe("3");
    const r = await p.poll();
    const next = page({ plan: ROUTE.slice(2), session: p.session() });
    await next.poll(0, r.events[0].ts);
    expect(() => MARK(next, "4")).toThrow(/"paused":true/);
    next.btn("Weiter").click();
    const on = await next.poll();
    expect(on.events.map((e) => e.type)).toEqual(["resume"]);
    MARK(next, "4");
    expect(next.id()).toBe("4");
  });

  test("an abort keeps stopping Claude, however often it was read", async () => {
    const p = page({ plan: ROUTE.slice(2) });
    p.btn("Anhalten").click();
    p.btn("Guide abbrechen").click();
    expect((await p.poll()).events.map((e) => e.type)).toEqual(["pause", "abort"]);
    expect(() => MARK(p, "4")).toThrow(/"abort"/);
    expect(() => MARK(p, "4")).toThrow(/"abort"/);
    expect(p.btn("Anhalten")).toBeUndefined();
  });

  test("the display does not claim work when Claude has gone silent", async () => {
    const p = page({ plan: ROUTE.slice(2) });
    const at = Date.now();
    p.w.Date.now = () => at + 130_000;
    await until(() => work(p).textContent.includes("meldet sich gerade nicht"));
    expect(work(p).className).toContain("still");
    MARK(p, "4");
    expect(work(p).className).not.toContain("still");
  });

  test("a step of the person hands back at once, a secret with it, and thanks", async () => {
    const plan = [...ROUTE.slice(2), own("6")];
    const p = page({ plan });
    MARK(p, "5");
    const field = p.shadow().querySelector("input.f");
    field.value = "sk-x";
    field.dispatchEvent(new p.w.Event("input"));
    p.btn("Weiter").click();
    expect(p.id()).toBe("6");
    expect(work(p).textContent).toContain("Danke, ich übernehme wieder.");
    // a reload before Claude read it: the value is gone, so the field comes back
    const again = page({ plan, session: p.session() });
    expect(again.id()).toBe("5");
    expect(again.status()).toContain("erneut eingeben");
    const r = await p.poll();
    expect(r.type).toBe("events");
    expect(r.events[0]).toMatchObject({ stepId: "5", now: "6", encoding: "base64" });
  });

  test("both faces carry the same route strip; the person's steps stand out", () => {
    const p = page({ plan: ROUTE });
    const strip = (sel) => [...p.shadow().querySelectorAll(`${sel} .route > span`)].map((e) => e.className.trim());
    expect(strip(".work")).toEqual(["on", "you", "", "", "you"]);
    MARK(p, "2");
    expect(strip(".panel")).toEqual(["ok", "you on", "", "", "you"]);
    expect(p.shadow().querySelector(".panel .head").textContent).toContain("Du bist dran");
    expect(shown(p.shadow().querySelector(".fab"))).toBe(false);
  });

  describe("what Claude got done", () => {
    const panel = (p) => p.shadow().querySelector(".panel");
    const big = (p) => panel(p).className === "panel recap";
    const items = (p) => [...panel(p).querySelectorAll("li")].map((e) => e.textContent);
    const look = (p, how = "focus") => {
      p.w.document.hasFocus = () => true;
      if (how) p.w.dispatchEvent(new p.w.Event(how));
    };
    const later = (p, ms) => { const at = Date.now(); p.w.Date.now = () => at + ms; };

    test("waits until the person clicks into the window, then fills the card until Weiter", () => {
      const p = page({ plan: ROUTE.slice(2) });
      MARK(p, "5");
      expect(big(p)).toBe(false); // in view on a second screen is not looked at
      expect(panel(p).textContent).not.toContain("erledigt");
      look(p);
      expect(big(p)).toBe(true);
      expect(items(p)).toEqual(["Claude 3", "Claude 4"]);
      expect(panel(p).textContent).toContain("2 Schritte geschafft");
      expect(panel(p).textContent).toContain("devops");
      p.btn("Weiter").click(); // the click that brought the window up
      expect(big(p)).toBe(true);
      later(p, 1000);
      p.btn("Weiter").click();
      expect(big(p)).toBe(false);
      expect(panel(p).textContent).toContain("Key kopieren");
      p.w.dispatchEvent(new p.w.Event("focus"));
      expect(big(p)).toBe(false); // once is enough
    });

    test("a second click on the same spot sends nothing", () => {
      const p = page({ plan: [own("1"), step("2", { hold: true })] });
      MARK(p, "2");
      look(p);
      later(p, 1000);
      p.btn("Weiter").click();
      p.btn("Weiter").click();
      expect(p.api.state().queued).toBe(0);
      later(p, 2000);
      p.btn("Weiter").click();
      expect(p.api.state().queued).toBe(1);
    });

    test("goes by itself after some seconds, and is there at once for a person at the page", () => {
      const p = page({ plan: ROUTE.slice(2), focus: true });
      const timers = [];
      p.w.setTimeout = (fn, ms) => { timers.push([fn, ms]); return timers.length; };
      MARK(p, "5");
      expect(big(p)).toBe(true);
      timers.find((t) => t[1] === 6000)[0](); // 4 s and one per line
      expect(big(p)).toBe(false);
    });

    test("focus without an event is noticed too, and a page change before it loses nothing", async () => {
      const p = page({ plan: ROUTE.slice(2) });
      MARK(p, "5");
      const next = page({ plan: ROUTE.slice(2), session: p.session() });
      expect(big(next)).toBe(false);
      look(next, "");
      await until(() => big(next));
      expect(items(next)).toEqual(["Claude 3", "Claude 4"]);
    });

    test("Escape closes it, not the panel; a long list is cut", () => {
      const p = page({ plan: [..."12345678"].map((id) => own(id)).concat(step("9", { hold: true })), focus: true });
      MARK(p, "9");
      expect(items(p)).toEqual(["Claude 1", "Claude 2", "Claude 3", "Claude 4", "Claude 5", "3 weitere Schritte"]);
      p.btn("Weiter").focus();
      p.btn("Weiter").dispatchEvent(new p.w.KeyboardEvent("keydown", { key: "Escape", bubbles: true, composed: true }));
      expect(big(p)).toBe(false);
      expect(p.api.state().collapsed).toBe(false);
    });
  });

  test("the next piece of the bar never cuts into the mark before it", () => {
    const layer = (rule) => Number((SRC.match(new RegExp('"' + rule.replace(/[.>:]/g, "\\$&") + "\\{[^}]*z-index:(\\d+)")) || [])[1] || 0);
    expect(layer(".route>span::before")).toBe(0);
    expect(layer(".route>span::after")).toBeGreaterThan(0);
    expect(layer(".route u")).toBeGreaterThan(layer(".route>span::after"));
  });

  test("every face has the same grid: head, bar, content, buttons with the sender mark last", () => {
    const grid = (el) => [...el.children].map((e) => e.className).filter((c) => !["comment", "status"].includes(c));
    const p = page({ plan: ROUTE.slice(2) });
    expect(grid(work(p))).toEqual(["head", "body", "foot"]);
    MARK(p, "5");
    const el = p.shadow().querySelector(".panel");
    expect(grid(el)).toEqual(["head", "body", "foot"]);
    p.w.document.hasFocus = () => true;
    p.w.dispatchEvent(new p.w.Event("focus"));
    expect(grid(el)).toEqual(["head", "body", "foot"]);
    p.api.finish("Fertig.", TOKEN);
    expect(grid(work(p))).toEqual(["head", "body", "foot"]);
    for (const f of [el, work(p)]) {
      expect(f.querySelector(".body").firstElementChild.className).toBe("track");
      expect(f.querySelector(".foot").lastElementChild.textContent).toBe("devops");
    }
    expect(work(p).querySelector(".route").className).toBe("route all"); // nothing calls the person any more
  });

  test("finish() closes the guide with a last word and leaves no trace", () => {
    const p = page({ plan: ROUTE.slice(2) });
    expect(p.api.finish("Key liegt in **.env**.", "nope")).toBe("bad-token");
    expect(p.api.finish("Key liegt in **.env**.", TOKEN)).toBe("ok");
    expect(work(p).textContent).toContain("Alles erledigt");
    expect(p.session().__wg).toBeUndefined();
    p.btn("Schließen").click();
    expect([...p.w.document.documentElement.children].some((e) => e.id.startsWith("wg-host"))).toBe(false);
  });

  test("Zurück skips Claude's steps", () => {
    const p = page({ plan: ROUTE });
    MARK(p, "5");
    p.btn("Zurück").click();
    expect(p.id()).toBe("2");
    p.btn("Weiter").click();
    expect(p.id()).toBe("5");
  });

  test("the plan names what keeps Claude from a step, and Claude's steps carry no panel fields", () => {
    expect(validatePlan(ROUTE)).toEqual([]);
    expect(validatePlan([step("1", { why: undefined, hold: true })]).join()).toContain("what keeps Claude from doing it");
    expect(validatePlan([step("1", { why: "bequem", hold: true })]).join()).toContain("why must be one of");
    expect(validatePlan([own("1", { hold: true })]).join()).toContain("hold has no place");
    expect(validatePlan([own("1", { secs: 90 }), step("2", { secs: 5, hold: true })]).join()).toContain("secs is Claude's own estimate");
    expect(validatePlan([{ ...own("1"), by: "user" }]).join()).toContain('by must be "claude"');
  });

  test("LOAD does not listen when Claude has the first step", () => {
    const names = (o) => batches({ tab: 7, token: TOKEN, file: "f", ...o }).load.map((a) => a.name);
    expect(names({ first: "1" })).toEqual(["javascript_tool", "read_page", "file_upload", "javascript_tool", "read_page"]);
    expect(batches({ tab: 7, token: TOKEN, file: "f" }).mark.input.text).toBe(`(0,eval)(sessionStorage.wgS)("${TOKEN}","ID")`);
  });
});

describe("web-guide.js plan", () => {
  test("validatePlan: every step says how it is recognised as done", () => {
    expect(validatePlan(PLAN)).toEqual([]);
    expect(validatePlan([step("1"), step("2", { hold: true })]).join()).toContain("needs expect");
    expect(validatePlan([step("1", { hold: true }), step("1", { hold: true })]).join()).toContain("duplicate id");
    expect(validatePlan([step("1", { done: true })]).join()).toContain("done step is never planned");
    expect(validatePlan([])).toHaveLength(1);
    expect(validateExpect({ url: "https://x.y/z" }).join()).toContain("without https");
    expect(validateExpect({}).join()).toContain("needs url and/or text");
    expect(validateExpect({ html: "x" }).join()).toContain("unknown key");
  });

  test("the file never holds the token; the calls do, and stay short", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wg-plan-"));
    try {
      const run = (args, input) => spawnSync(process.execPath, [CLI, ...args], { cwd: dir, input, encoding: "utf8" });
      expect(run(["plan", "-", "--tab", "7"], JSON.stringify(PLAN)).stderr).toContain("guide active");
      run(["guide", "active"]);
      const r = run(["plan", "-", "--tab", "7", "--url", "https://site.example/"], JSON.stringify(PLAN));
      expect(r.status).toBe(0);
      const [load, listen] = r.stdout.split("\n").filter((l) => l.startsWith("[")).map((l) => JSON.parse(l));
      expect(load.map((a) => a.name).slice(0, 5)).toEqual(["navigate", "javascript_tool", "read_page", "file_upload", "javascript_tool"]);
      const file = load[3].input.paths[0];
      const token = /"([0-9a-f]{32})"/.exec(listen[0].input.text)[1];
      expect(fs.readFileSync(file, "utf8")).not.toContain(token);
      expect(JSON.stringify(load).length).toBeLessThan(2200); // 48 KB before
      expect(run(["plan", "--tab", "7"]).stdout).toBe(r.stdout.replace(JSON.stringify(load[0]) + ",", "")); // the stored route again
      expect(run(["plan", "-", "--tab", "x"], "[]").status).toBe(1);
      // #1451: one guide, one tab, also after a pause; another one only when the old one is confirmed gone
      run(["guide", "pause", "--no-wake"]);
      run(["guide", "active"]);
      const second = run(["plan", "--tab", "8"]);
      expect(second).toMatchObject({ status: 1, stdout: "" });
      expect(second.stderr).toContain("tab 7");
      expect(run(["plan", "--tab", "8", "--old-tab-closed"]).status).toBe(0);
      expect(run(["plan", "--tab", "7"]).status).toBe(1);
      run(["guide", "clear"]);
      expect(fs.existsSync(file)).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the loader puts the file's text where every document of the site finds it", async () => {
    const dom = new JSDOM("<body><p>x</p></body>", { url: "https://site.example/", runScripts: "outside-only" });
    windows.push(dom.window);
    dom.window.eval(LOADER);
    const input = dom.window.document.body.firstChild;
    expect(input.type).toBe("file");
    Object.defineProperty(input, "files", { value: [{ text: () => Promise.resolve("SRC") }] });
    input.dispatchEvent(new dom.window.Event("input"));
    await until(() => dom.window.sessionStorage.getItem("wgS") === "SRC");
    expect(dom.window.document.querySelector("input")).toBe(null);
    expect(batches({ tab: 7, at: "3", token: TOKEN, file: "f" }).load[3].input.text).toContain(`"${TOKEN}","3",0,0`);
  });
});
