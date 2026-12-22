// Journey row + status line + status toast (concept 2026-10-23 chrome polish,
// sections A and B). The panel foot is one row — round toggle, lock, 🤖, 🏁 —
// plus one status line; the toast is the same pill. These tests run the
// reference JS from the templates on jsdom.
import { describe, test, expect } from "vitest";
import { JSDOM } from "jsdom";
import { readTemplates } from "./templates-source.js";

const md = readTemplates();
const jsSource = [...md.matchAll(/```(?:javascript|js)\n([\s\S]*?)```/g)].map((m) => m[1]).join("\n");
const cssSource = [...md.matchAll(/```css\n([\s\S]*?)```/g)].map((m) => m[1]).join("\n");

function fnSource(name) {
  const m = jsSource.match(new RegExp("function " + name + "\\([^)]*\\) \\{[\\s\\S]*?\\n\\}"));
  if (!m) throw new Error("function " + name + " not found");
  return m[0];
}
function constLine(name) {
  const m = jsSource.match(new RegExp("^(?:const|let) " + name + "\\b[^\\n]*", "m"));
  if (!m) throw new Error(name + " not found");
  return m[0];
}
// {{panel.x}} → "panel.x" so assertions can name the key.
const localeKeys = (src) => src.replace(/\{\{([a-z_.]+)\}\}/g, "$1");

function page({ round = "3", conn = "connected" } = {}) {
  const dom = new JSDOM(`<!doctype html><body>
    <section data-iteration="${round}" data-active></section>
    <div class="panel-status" id="panel-status" data-status="connecting">
      <div id="connection-status" class="status-line" data-state="${conn}">
        <span class="status-glyph"></span><span class="conn-label"></span>
      </div>
      <details class="status-detail" id="status-detail" hidden>
        <summary><span class="status-dots" id="status-dots"></span></summary>
        <ol class="status-steps" id="status-steps">
          <li data-step="submitted" data-state="done"><span class="step-icon"></span><span class="step-label">Übermittelt</span></li>
          <li data-step="received" data-state="active"><span class="step-icon"></span><span class="step-label">In Arbeit</span></li>
          <li data-step="reality-check" data-state="pending" hidden><span class="step-icon"></span><span class="step-label">RC</span></li>
          <li data-step="implemented" data-state="pending" hidden><span class="step-icon"></span>
            <span class="step-label" data-state-label="active">läuft</span></li>
        </ol>
      </details>
    </div>
    <div class="panel-cta"><div id="panel-ready">
      <div class="submit-split">
        <button id="submit-iterate-btn" class="primary submit-btn"><span class="submit-label">Next</span></button>
        <button type="button" id="submit-menu-btn"></button>
      </div>
      <div id="submit-menu" class="submit-menu" role="menu" hidden>
        <button id="submit-implement-btn" class="implement-btn" role="menuitem">impl</button>
      </div>
    </div></div>
  </body>`, { runScripts: "outside-only", url: "http://localhost/" });
  const { window } = dom;
  window.eval(localeKeys([
    "var _submittedAt = 0, _submittedAction = null, _draftPhase = 'saved', STORAGE_KEY = 'concept-state-t';",
    "function _guardedSetItem(k, v) { localStorage.setItem(k, v); }",
    constLine("_JR_CHK"),
    "let _journeyUnlocked = false, _journeyProgress = null, _journeyDone = false;",
    "let _toastShow = false, _toastMode = null, _toastDoneMs = 0, _toastDoneTimer = null;",
    ...["_jrEl", "buildRunBar", "journeyCounter", "paintRunBar", "journeyPhase", "mountJourney",
      "setJourneyUnlocked", "renderJourney", "renderPanelStatus", "renderStatusDots", "_stepEl", "_setStep",
      "resetStatusSteps", "updateStatusSteps", "_liveRound", "_ensureStatusToast", "renderSubmittedToast",
      "refreshStatusToast", "maybeShowNewRoundToast"].map(fnSource),
  ].join("\n")));
  window.mountJourney();
  const $ = (s) => window.document.querySelector(s);
  const submit = (action) => {
    window.eval(`_submittedAt = Date.now(); _submittedAction = '${action}'; resetStatusSteps('${action}'); renderPanelStatus();`);
  };
  return { window, $, submit };
}

describe("journey row — markup and phases", () => {
  test("mount adopts both submit buttons, retires the split + menu, keeps their ids", () => {
    const p = page();
    const row = p.$("#journey");
    expect(row).toBeTruthy();
    expect(row.parentElement.id).toBe("panel-status");
    expect(row.nextElementSibling.id, "row sits above the status line").toBe("connection-status");
    expect(p.$(".jr-round #submit-iterate-btn")).toBeTruthy();
    expect(p.$(".jr-impl #submit-implement-btn")).toBeTruthy();
    expect(p.$("#submit-implement-btn").hasAttribute("role")).toBe(false);
    expect(p.$(".submit-split").hidden).toBe(true);
    expect(p.$("#submit-menu").hidden).toBe(true);
    // round toggle, wire, lock toggle, wire, 🤖, wire, 🏁
    expect(row.children.length).toBe(7);
    expect(row.lastElementChild.textContent).toBe("🏁");
    expect(row.lastElementChild.dataset.tip).toBe("panel.journey_finish");
    expect(p.$("#jr-lock").dataset.tip).toBe("panel.journey_lock");
    expect(row.dataset.phase).toBe("you");
    expect(p.window.document.body.dataset.journey).toBe("you");
  });

  test("lock unlocks, ↩ reverts; faces swap via [data-on]", () => {
    const p = page();
    const on = (s) => p.$(s).hasAttribute("data-on");
    expect(on(".jr-face-full") && on(".jr-face-lock")).toBe(true);
    p.$("#jr-lock").click();
    expect(p.$("#journey").dataset.phase).toBe("unlock");
    expect(on(".jr-face-mini") && on(".jr-face-impl")).toBe(true);
    expect(on(".jr-face-full") || on(".jr-face-lock")).toBe(false);
    expect(p.$("#jr-back").tabIndex).toBe(0);
    p.$("#jr-back").click();
    expect(p.$("#journey").dataset.phase).toBe("you");
    p.$("#jr-lock").click();
    p.$("#journey").dispatchEvent(new p.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(p.$("#journey").dataset.phase, "Escape reverts").toBe("you");
  });

  test("iterate submit → rethinking: ✓ + bar with x/y from the visible steps, lock disabled", () => {
    const p = page();
    p.submit("iterate");
    expect(p.$("#journey").dataset.phase).toBe("rethinking");
    expect(p.$("#submit-iterate-btn").hidden).toBe(true);
    expect(p.$(".jr-round-run").hidden).toBe(false);
    expect(p.$(".jr-round-run .jr-count").textContent).toBe("1/3");
    expect(p.$(".jr-round-run .jr-count").dataset.tip).toBe("panel.journey_step");
    expect(p.$("#jr-lock").disabled).toBe(true);
    p.window._setStep("received", "done", "✓");
    // Picked up but the new round is not live yet: never a full bar.
    expect(p.$(".jr-round-run .jr-count").textContent).toBe("2/3");
    expect(p.$(".jr-round-run .jr-run-done").style.width).toBe("67%");
  });

  test("unlock cannot be toggled while a round is in flight", () => {
    const p = page();
    p.submit("iterate");
    p.window.setJourneyUnlocked(true);
    expect(p.$("#journey").dataset.phase).toBe("rethinking");
  });

  test("implement submit → implementing: indeterminate without progress, n/m with it", () => {
    const p = page();
    p.$("#jr-lock").click();
    p.submit("implement");
    expect(p.$("#journey").dataset.phase).toBe("implementing");
    const run = p.$(".jr-impl-run");
    expect(run.hasAttribute("data-indeterminate")).toBe(true);
    expect(run.querySelector(".jr-count").textContent).toBe("");
    p.window.updateStatusSteps({ _picked_up_at: "t", _progress: { done: 3, total: 7 } });
    expect(run.hasAttribute("data-indeterminate")).toBe(false);
    expect(run.querySelector(".jr-count").textContent).toBe("3/7");
    expect(run.querySelector(".jr-run-done").style.width).toBe("43%");
    p.window.updateStatusSteps({ _phase: "implemented", _progress: { done: 7, total: 7 } });
    expect(run.querySelector(".jr-count").textContent).toBe("7/7");
    expect(p.$(".jr-wire-a").hasAttribute("data-ok")).toBe(true);
    expect(p.$("#jr-back").disabled, "the done mini toggle is not a button any more").toBe(true);
  });
});

describe("status line — turn + save state", () => {
  const line = (p) => [p.$(".status-glyph").textContent, p.$(".status-turn").textContent, p.$(".conn-label").textContent];
  test("user's turn: 👉 Du bist dran · gespeichert / verbinde… when away", () => {
    const p = page();
    p.window.renderPanelStatus();
    expect(line(p)).toEqual(["👉", "panel.turn_you", "panel.status_saved"]);
    expect(p.$("#panel-status").dataset.turn).toBe("you");
    p.$("#connection-status").dataset.state = "disconnected";
    p.window.renderPanelStatus();
    expect(p.$("#panel-status").dataset.status).toBe("local-only");
    expect(line(p)[2]).toBe("panel.status_local_only");
  });
  test("rethinking / implementing read 🤖 überdenkt | setzt um · gespeichert", () => {
    const p = page();
    p.submit("iterate");
    expect(line(p)).toEqual(["🤖", "panel.turn_rethinking", "panel.status_working"]);
    expect(p.$("#panel-status").dataset.turn).toBe("rethinking");
    p.submit("implement");
    expect(line(p)).toEqual(["🤖", "panel.turn_implementing", "panel.status_working"]);
    p.$("#connection-status").dataset.state = "disconnected";
    p.window.renderPanelStatus();
    expect(line(p)[2]).toBe("panel.status_reconnecting");
  });
  test("#1295: a submission whose bridge owner is gone tells the user to write in the chat, not verbinde…", () => {
    const p = page();
    p.submit("implement");
    p.$("#connection-status").dataset.state = "disconnected";
    p.window.eval("var _ownerGone = true;");
    p.window.renderPanelStatus();
    expect(line(p)[2]).toBe("panel.status_owner_gone");
    p.window.eval("_ownerGone = false;");
    p.window.renderPanelStatus();
    expect(line(p)[2]).toBe("panel.status_reconnecting");
    const row = md.split("\n").find((l) => l.startsWith("| `panel.status_owner_gone`"));
    expect(row).toContain("weiter");
    expect(row).toContain("continue");
    expect(fnSource("applyHeartbeat")).toContain("_ownerGone = data.owner_gone === true");
  });
});

describe("#1406: a bridge gone for good is said in the status line", () => {
  test("a submitted round reads connection lost, with the way back, instead of verbinde…", () => {
    const p = page();
    p.submit("iterate");
    p.$("#connection-status").dataset.state = "disconnected";
    p.window.eval("var _connectionLost = true;");
    p.window.renderPanelStatus();
    expect(p.$(".conn-label").textContent).toBe("panel.status_connection_lost");
    const row = md.split("\n").find((l) => l.startsWith("| `panel.status_connection_lost`"));
    expect(row).toContain("„weiter“");
    expect(row).toContain("“continue”");
  });
});

describe("close-out (finalize) never says Rethinking", () => {
  const line = (p) => [p.$(".status-glyph").textContent, p.$(".status-turn").textContent, p.$(".conn-label").textContent];
  test("finalize submit → finalizing phase: run bar labelled Close-out, lock disabled, turn text schließt ab", () => {
    const p = page({ round: "3" });
    p.submit("finalize");
    expect(p.$("#journey").dataset.phase).toBe("finalizing");
    expect(p.window.document.body.dataset.journey).toBe("finalizing");
    expect(p.$(".jr-round-run").hidden).toBe(false);
    expect(p.$(".jr-round-run .jr-run-label").textContent).toBe("panel.journey_finish");
    expect(p.$("#jr-lock").disabled).toBe(true);
    expect(line(p)).toEqual(["🤖", "panel.turn_finalizing", "panel.status_working"]);
    expect(p.$("#panel-status").dataset.turn).toBe("finalizing");
    expect(p.window.document.body.textContent).not.toContain("panel.journey_rethinking");
    expect(p.window.document.body.textContent).not.toContain("panel.turn_rethinking");
  });
  test("toast: caption is Close-out, not Runde n; label is Close-out", () => {
    const p = page({ round: "3" });
    p.submit("finalize");
    const t = p.$("#submitted-toast");
    expect(t.dataset.mode).toBe("finalizing");
    expect(t.querySelector(".jr-toast-cap").textContent).toBe("panel.journey_finish");
    expect(t.querySelector(".jr-toast-run").hidden).toBe(false);
    expect(t.querySelector(".jr-run-label").textContent).toBe("panel.journey_finish");
  });
  test("locale rows exist in both languages; running states are wired in stages + CSS", () => {
    const row = md.split("\n").find((l) => l.startsWith("| `panel.turn_finalizing`"));
    expect(row).toContain("schließt ab");
    expect(row).toContain("closing out");
    expect(jsSource).toMatch(/phase === 'finalizing' \|\| phase === 'implementing';/);
    expect(cssSource).toContain('.panel-status[data-turn="finalizing"] .status-line');
  });
});

describe("#1340: next-stage never says Rethinking", () => {
  test("panel, journey and toast name the stage switch; everything locks like a round", () => {
    const p = page({ round: "3" });
    p.submit("next-stage");
    expect(p.$("#journey").dataset.phase).toBe("staging");
    expect(p.$("#panel-status").dataset.turn).toBe("staging");
    expect(p.$(".status-turn").textContent).toBe("panel.turn_staging");
    expect(p.$(".jr-round-run").hidden).toBe(false);
    expect(p.$(".jr-round-run .jr-run-label").textContent).toBe("panel.journey_staging");
    expect(p.$("#jr-lock").disabled).toBe(true);
    const t = p.$("#submitted-toast");
    expect(t.dataset.mode).toBe("staging");
    expect(t.querySelector(".jr-toast-run").hidden).toBe(false);
    expect(t.querySelector(".jr-run-label").textContent).toBe("panel.turn_staging");
    expect(p.window.document.body.textContent).not.toContain("panel.journey_rethinking");
    expect(p.window.document.body.textContent).not.toContain("panel.turn_rethinking");
  });
  test("locale row in both languages, busy phase and CSS wired", () => {
    const row = md.split("\n").find((l) => l.startsWith("| `panel.turn_staging`"));
    expect(row).toContain("Nächste Etappe wird vorbereitet");
    expect(row).toContain("Preparing the next stage");
    expect(fnSource("_stBusyPhase")).toContain("'staging'");
    expect(cssSource).toContain('.panel-status[data-turn="staging"] .status-line');
  });
});

describe("status toast — the same pill", () => {
  test("in flight: caption Runde n + the run bar, no open button", () => {
    const p = page({ round: "3" });
    p.submit("iterate");
    const t = p.$("#submitted-toast");
    expect(t.hidden).toBe(false);
    expect(t.tagName).toBe("DIV");
    expect(t.querySelector("button")).toBeNull();
    expect(t.querySelector(".jr-toast-cap").textContent).toBe("panel.toast_round".replace("{n}", "3"));
    expect(t.querySelector(".jr-run").hidden).toBe(false);
    expect(t.querySelector(".jr-count").textContent).toBe("1/3");
    expect(t.querySelector(".jr-float").hidden).toBe(true);
  });
  test("disconnected while 🤖 runs: dimmed bar + floating verbinde…", () => {
    const p = page();
    p.submit("implement");
    p.$("#connection-status").dataset.state = "disconnected";
    p.window.renderPanelStatus();
    const t = p.$("#submitted-toast");
    expect(t.querySelector(".jr-run").hasAttribute("data-paused")).toBe(true);
    expect(t.querySelector(".jr-float").hidden).toBe(false);
  });
  test("disconnected on the user's turn: bright blue pill 'Du bist dran · alles gespeichert' + verbinde…", () => {
    const p = page({ conn: "disconnected" });
    p.window.renderPanelStatus();
    const t = p.$("#submitted-toast");
    expect(t.hidden).toBe(false);
    expect(t.dataset.mode).toBe("you");
    expect(t.querySelector(".jr-run").hidden).toBe(true);
    expect(t.querySelector(".jr-toast-you").textContent).toContain("panel.toast_all_saved");
    expect(t.querySelector(".jr-float").hidden).toBe(false);
    p.$("#connection-status").dataset.state = "connected";
    p.window.renderPanelStatus();
    expect(t.hidden, "reconnected on the user's turn: no toast").toBe(true);
  });
  test("a later round than the last one seen shows 'Neue Runde'; the same round does not", () => {
    const p = page({ round: "4" });
    p.window.localStorage.setItem("jr-last-round:concept-state-t", "3");
    p.window.maybeShowNewRoundToast();
    const t = p.$("#submitted-toast");
    expect(t.hidden).toBe(false);
    expect(t.querySelector(".jr-toast-cap").textContent).toBe("panel.toast_new_round");
    const q = page({ round: "4" });
    q.window.localStorage.setItem("jr-last-round:concept-state-t", "4");
    q.window.maybeShowNewRoundToast();
    expect(q.$("#submitted-toast")).toBeNull();
  });
});

describe("journey CSS contracts", () => {
  test("unlock animates flex + opacity, never transform-scales the toggles", () => {
    expect(cssSource).toMatch(/\.jr-toggle \{[^}]*transition: flex-grow/);
    expect(cssSource).not.toMatch(/\.jr-(toggle|round|impl|face)[^{]*\{[^}]*scaleX/);
    expect(cssSource).toMatch(/\.journey\.jr-build > \* \{ animation: jr-in/);
  });
  test("every new animation has a reduced-motion fallback", () => {
    const rm = cssSource.slice(cssSource.lastIndexOf("@media (prefers-reduced-motion: reduce) {\n  .jr-toggle"));
    for (const sel of [".jr-toggle", ".jr-face", ".jr-shine", ".jr-bot", ".journey.jr-build > *", ".jr-toast", ".jr-float"]) {
      expect(rm, sel).toContain(sel);
    }
  });
  test("the old green box is gone; the dots are no longer drawn", () => {
    expect(cssSource).toMatch(/#panel-submitted \{ display: none !important; \}/);
    expect(cssSource).toMatch(/\.panel-status \.status-detail \{ display: none !important; \}/);
  });
});

describe("journey strings — both locales, final wording", () => {
  const rows = md.split("\n").filter((l) => /^\| `panel\.(journey_|turn_|toast_|submit_i|status_)/.test(l));
  test("no Claude/AI and no 'Iteration' in the new strings", () => {
    for (const r of rows) {
      expect(r, r).not.toMatch(/\bClaude\b|\bAI\b|\bKI\b/);
      expect(r, r).not.toMatch(/Iteration/);
    }
  });
  test("both locales present for the new keys", () => {
    for (const key of ["panel.turn_you", "panel.journey_lock", "panel.journey_back", "panel.journey_req",
      "panel.toast_round", "panel.toast_new_round", "panel.toast_all_saved", "panel.submit_implement_sub"]) {
      const row = rows.find((l) => l.startsWith("| `" + key + "`"));
      expect(row, key).toBeDefined();
      expect(row.split("|").map((s) => s.trim()).filter(Boolean).length, key).toBe(3);
    }
    expect(rows.find((l) => l.startsWith("| `panel.turn_you`"))).toContain("Du bist dran");
    expect(rows.find((l) => l.startsWith("| `panel.submit_iterate`"))).toContain("Zur nächsten Runde");
  });
});

describe("browser tab title carries the live status", () => {
  function tabPage(sectionAttrs, js) {
    const dom = new JSDOM(`<!doctype html><head><title>Wetter-Widget</title></head><body>
      <section data-iteration="2" ${sectionAttrs}></section></body>`, { runScripts: "outside-only", url: "http://localhost/" });
    dom.window.eval([
      "var _submittedAt = 0, _submittedAction = null;",
      constLine("TAB_GLYPHS"),
      "let _baseTabTitle = null;",
      "var _serverRound = null;",
      fnSource("renderTabTitle"),
      js,
    ].join("\n"));
    return dom.window.document.title;
  }
  // ⏳ is the one "Claude works" sign (as in the session title) — also while
  // implementing; an old 🛠️ title is still cleaned.
  test("👉 your turn, ⏳ while Claude works (also implementing) — no 'Concept —' prefix", () => {
    expect(tabPage("data-active", "renderTabTitle();")).toBe("👉 Wetter-Widget");
    expect(tabPage("data-active", "_submittedAt = 1; _submittedAction = 'iterate'; renderTabTitle();")).toBe("⏳ Wetter-Widget");
    expect(tabPage("data-active", "_submittedAt = 1; _submittedAction = 'implement'; renderTabTitle();")).toBe("⏳ Wetter-Widget");
    expect(tabPage("data-active", "document.title = '🛠️ Wetter-Widget'; renderTabTitle();")).toBe("👉 Wetter-Widget");
  });
  test("🏁 on an open final report, ✅ once it is closed", () => {
    expect(tabPage("data-active data-final-report", "renderTabTitle();")).toBe("🏁 Wetter-Widget");
    expect(tabPage("data-active data-final-report data-closed", "renderTabTitle();")).toBe("✅ Wetter-Widget");
  });
  test("re-rendering never stacks glyphs, and an old 'Concept —' title is cleaned", () => {
    expect(tabPage("data-active", "renderTabTitle(); _submittedAt = 1; renderTabTitle(); _submittedAt = 0; renderTabTitle();"))
      .toBe("👉 Wetter-Widget");
    expect(tabPage("data-active", "document.title = 'Concept — Wetter-Widget'; renderTabTitle();")).toBe("👉 Wetter-Widget");
  });
  test("a second tab follows the server state from GET /decisions", () => {
    const pre = (extra) => ["var _serverRound = null;", fnSource("noteServerRound"), extra].join("\n");
    expect(tabPage("data-active", pre("noteServerRound({ submitted: true, action: 'iterate' });"))).toBe("⏳ Wetter-Widget");
    expect(tabPage("data-active", pre("noteServerRound({ submitted: true, action: 'implement' });"))).toBe("⏳ Wetter-Widget");
    expect(tabPage("data-active", pre("noteServerRound({ submitted: true, action: 'iterate', _phase: 'implementing' });"))).toBe("⏳ Wetter-Widget");
    expect(tabPage("data-active", pre("noteServerRound({ submitted: true }); noteServerRound({ submitted: false });"))).toBe("👉 Wetter-Widget");
    expect(fnSource("pollProcessedState")).toContain("noteServerRound");
  });
  test("renderPanelStatus drives it, so a background tab follows the poll", () => {
    expect(fnSource("renderPanelStatus")).toContain("renderTabTitle()");
  });
});

describe("old rounds and the final report", () => {
  test("a frozen round says its state once: the status line, not a second 🕘 indicator", () => {
    expect(cssSource).toMatch(/#panel-frozen \.frozen-indicator \{ display: none; \}/);
  });

  test("the final report has no journey row — the panel body is the close-out inbox", () => {
    // The phase icon in the head ("🏁 Abschluss") says where the session is;
    // a finished journey row on top of the inbox only cost it height.
    expect(md).not.toContain("function mountFinalJourney");
    expect(md).not.toContain("journey-final");
    expect(cssSource).toContain("body.viewing-frozen .journey, body.viewing-final .journey { display: none; }");
    expect(fnSource("_bootJourney")).not.toContain("Final");
  });
});

describe("whole-app designs and tip/note wording", () => {
  test("data-screen-fit=full fills the content area and hides captions", () => {
    expect(cssSource).toMatch(/\[data-screen-fit="full"\][^{]*\{[^}]*padding: 0/);
    expect(cssSource).toMatch(/\[data-screen-fit="full"\] \.device-caption \{ display: none/);
    expect(md).toContain("`data-design-improved`");
  });
  test("no user-visible locale string says Pin", () => {
    const rows = md.split("\n").filter((l) => /^\| `[a-z_.]+`\s*\|/.test(l));
    expect(rows.filter((l) => /\bpins?\b/i.test(l.replace(/`[^`]*`/, "")))).toEqual([]);
  });
});
