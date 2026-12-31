/**
 * Desktop card widget — the ONE body widget for the completion card (§ 4 of
 * `deep-knowledge/completion-card-design.md`).
 *
 * The card is markdown Claude relays verbatim, and no client turns a markdown
 * link into "send this prompt into the CURRENT session": `claude://` and
 * `claude-cli://` deep links always open a NEW session and never auto-send,
 * the terminal hands a custom scheme to the OS. The one mechanism that does
 * reach the running session is the Desktop app's inline widget
 * (`mcp__visualize__show_widget`), whose global `sendPrompt(text)` puts a
 * prompt into this session's chat as if the user typed it.
 *
 * Since the "one page, three lines, one decision" redesign the widget draws
 * the WHOLE body — both blocks of § 2 (the "what happened" panel and the
 * "what to decide" box) — not just a button row: the evidence tooltips, the
 * budget bars with their usage marker and sweep, the quiet PR link, and the
 * two verb buttons all live here. The markdown body (rendered by
 * `index.js#renderCardBody`) stays the source of truth for every OTHER
 * client and the transcript; the widget is a Desktop-only enhancement of the
 * same data, never a second source of facts.
 *
 * `test-minimal` never calls this module — see `cardWidgetInstruction`.
 *
 * The markup and the button/tooltip script live in `card-widget.client.js`
 * (one renderer for the live template path and the offline inline HTML);
 * this module resolves the card into its data and builds the instruction.
 *
 * @version 0.12.0
 */

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

/** The env var the Desktop app sets on every process it spawns (hooks, MCP servers). */
export const DESKTOP_ENTRYPOINT = "claude-desktop";

/** Desktop app session? — the widget tool only exists there. */
export function isDesktopSession(env = process.env) {
  return String(env.CLAUDE_CODE_ENTRYPOINT || "") === DESKTOP_ENTRYPOINT;
}

/**
 * Button verbs per decision key (§ 3 table, "Buttons" column). Every prompt is
 * self-sufficient: the Code-tab host puts it into the composer and the user
 * presses Enter (see `cardWidgetScript`), so an action must read as a
 * complete, sensible instruction on its own.
 *
 * No prompt may start with "/": the host refuses a prefill whose text starts
 * with a slash — a leading space does not help (live 2026-09-23) — while plain
 * text lands. Skills are reached by their trigger words instead: "ship" hits
 * prompt.ship.detect, "promote beta <version>" / "promote stable <version>" do-ship's promotion-only run (prompt.ship.detect parses channel + version), "Debug …" auto-fix.
 *
 * `icon` is a Tabler outline icon name (the widget font); `primary` marks the
 * one accent button per row (the card's main verb). Each also carries a
 * `tooltip` — shown on hover, explaining what the click triggers (§ 2.6).
 * `conclude` marks the button that turns into the prepared answer to the
 * card's open points when it has any (see `CONCLUDE` / `conclusionPrompt`).
 * `onlyOpen` drops that button when there is nothing to conclude (#784, #927):
 * a content button with only a generic "ask me what" prompt is a dead click,
 * so Ändern / Nachbessern show up only with concrete open points. Pure action
 * buttons (Ship, Promote, Umsetzen …) keep their standard prompt.
 */
export const BUTTONS = {
  de: {
    ready: [
      { label: "Ship", icon: "rocket", prompt: "ship", primary: true, tooltip: "Startet die Ship-Pipeline mit dem aktuellen Stand." },
      { label: "Ändern", icon: "edit", prompt: "Ich möchte noch etwas ändern, bevor wir shippen — frag mich, was.", tooltip: "Hält den Ship an und fragt zuerst, was noch anders sein soll.", conclude: true, onlyOpen: true },
    ],
    // A red row's Fix ends in the row's other path — ship (2026-10-25: "then
    // render the card again" sent the user one more click to the same goal).
    "ready-red": [
      { label: "Fix", icon: "tool", prompt: "Behebe zuerst die roten Befunde der letzten Card (rote Tests bzw. unerfüllte Anforderungen), dann ship.", primary: true, tooltip: "Ich behebe die roten Befunde zuerst, dann wird geshippt." },
      { label: "Trotzdem shippen", icon: "rocket", prompt: "Ship trotzdem — mit skipChecks, die roten Befunde landen als Issue.", tooltip: "Ship mit skipChecks — die roten Befunde landen als Issue." },
    ],
    "ship-blocked": [
      { label: "Fix", icon: "tool", prompt: "Debug den Blocker der letzten Card, behebe ihn, dann erneut ship.", primary: true, tooltip: "Behebt den Blocker, dann erneut shippen." },
      { label: "Skip", icon: "player-skip-forward", prompt: "Blocker bewusst überspringen: Ship erneut mit skipChecks (Hot-fix-Bypass) durchführen.", tooltip: "Überspringt den Blocker bewusst (Hot-fix-Bypass)." },
    ],
    "ship-successful": [
      { label: "Promote beta", icon: "arrow-up", prompt: "promote beta", primary: true, tooltip: "Promotet den aktuellen Build von alpha nach beta." },
      { label: "Promote stable", icon: "arrow-bar-to-up", prompt: "promote stable", tooltip: "Promotet den aktuellen Build direkt nach stable — beta zieht auf dieselbe Version mit." },
    ],
    // A plain merge has nothing to promote; it only carries the conclude
    // button when the card has open points (see buttonsFor).
    "ship-successful-plain": [],
    "ship-successful-kept": [
      { label: "Weiter", icon: "arrow-right", prompt: "Ich mache auf diesem Branch weiter — was ist der nächste Schritt?", primary: true, tooltip: "Setzt die Arbeit auf dem offen gehaltenen Branch fort." },
    ],
    "ship-successful-deploy": [
      { label: "Deploy", icon: "cloud-upload", prompt: "Deploye jetzt die ausstehenden Out-of-band-Artefakte aus dem Deploy-Gate der letzten Card.", primary: true, tooltip: "Deployt die ausstehenden Migrationen/Functions." },
    ],
    "released-beta": [
      { label: "Promote stable", icon: "arrow-up", prompt: "promote stable", primary: true, tooltip: "Promotet von beta nach stable." },
    ],
    test: [
      { label: "Ship", icon: "rocket", prompt: "ship", primary: true, tooltip: "Test war ok — jetzt shippen." },
      { label: "Nachbessern", icon: "bug", prompt: "Beim Testen ist mir etwas aufgefallen, das noch nicht passt — frag mich, was.", tooltip: "Hält den Ship an und fragt, was beim Testen auffiel.", conclude: true, onlyOpen: true },
    ],
    analysis: [
      { label: "Umsetzen", icon: "player-play", prompt: "Setz die Analyse jetzt um.", primary: true, tooltip: "Beginnt die Umsetzung der Analyse." },
    ],
    aborted: [
      { label: "Nochmal", icon: "refresh", prompt: "Versuch es nochmal mit einem anderen Ansatz — nenn mir zuerst kurz die Alternativen.", primary: true, tooltip: "Nennt zuerst die Alternativen, dann ein neuer Versuch." },
    ],
    "vv-unverified": [
      { label: "Tests laufen lassen", icon: "player-play", prompt: "Führ jetzt npm test (bzw. die passenden Checks) aus, bevor wir shippen.", primary: true, tooltip: "Holt die fehlende Verifikation nach, bevor geshippt wird." },
      { label: "Trotzdem shippen", icon: "rocket", prompt: "Ship trotzdem ungeprüft — mit skipChecks falls nötig.", tooltip: "Ship ohne Verifikation — bewusstes Risiko." },
    ],
    // Waiting needs no button: the test run's notification brings the result.
    "vv-running": [
      { label: "Jetzt shippen", icon: "rocket", prompt: "Ship jetzt, ohne das Ergebnis des laufenden Testlaufs abzuwarten — mit skipChecks falls nötig.", tooltip: "Ship, bevor der Testlauf endet — bewusstes Risiko." },
    ],
  },
  en: {
    ready: [
      { label: "Ship", icon: "rocket", prompt: "ship", primary: true, tooltip: "Starts the ship pipeline with the current state." },
      { label: "Change", icon: "edit", prompt: "I want to change something before we ship — ask me what.", tooltip: "Pauses the ship and asks what should change first.", conclude: true, onlyOpen: true },
    ],
    "ready-red": [
      { label: "Fix", icon: "tool", prompt: "Fix the red findings of the last card first (red tests or unmet requirements), then ship.", primary: true, tooltip: "I fix the red findings first, then ship." },
      { label: "Ship anyway", icon: "rocket", prompt: "Ship anyway — with skipChecks; the red findings land as an issue.", tooltip: "Ship with skipChecks — the red findings land as an issue." },
    ],
    "ship-blocked": [
      { label: "Fix", icon: "tool", prompt: "Debug the blocker from the last card, fix it, then ship again.", primary: true, tooltip: "Fixes the blocker, then ship again." },
      { label: "Skip", icon: "player-skip-forward", prompt: "Deliberately skip the blocker: run the ship again with skipChecks (hot-fix bypass).", tooltip: "Deliberately skips the blocker (hot-fix bypass)." },
    ],
    "ship-successful": [
      { label: "Promote beta", icon: "arrow-up", prompt: "promote beta", primary: true, tooltip: "Promotes the current build from alpha to beta." },
      { label: "Promote stable", icon: "arrow-bar-to-up", prompt: "promote stable", tooltip: "Promotes the current build straight to stable — beta follows to the same version." },
    ],
    "ship-successful-plain": [],
    "ship-successful-kept": [
      { label: "Continue", icon: "arrow-right", prompt: "I'll continue on this branch — what's the next step?", primary: true, tooltip: "Continues the work on the branch kept open." },
    ],
    "ship-successful-deploy": [
      { label: "Deploy", icon: "cloud-upload", prompt: "Deploy the pending out-of-band artifacts from the last card's deploy gate now.", primary: true, tooltip: "Deploys the pending migrations/functions." },
    ],
    "released-beta": [
      { label: "Promote stable", icon: "arrow-up", prompt: "promote stable", primary: true, tooltip: "Promotes from beta to stable." },
    ],
    test: [
      { label: "Ship", icon: "rocket", prompt: "ship", primary: true, tooltip: "Test was fine — ship now." },
      { label: "Rework", icon: "bug", prompt: "While testing I noticed something that is not right yet — ask me what.", tooltip: "Pauses the ship and asks what was found while testing.", conclude: true, onlyOpen: true },
    ],
    analysis: [
      { label: "Implement", icon: "player-play", prompt: "Implement the analysis now.", primary: true, tooltip: "Starts implementing the analysis." },
    ],
    aborted: [
      { label: "Retry", icon: "refresh", prompt: "Try again with a different approach — name the alternatives briefly first.", primary: true, tooltip: "Names the alternatives first, then a new attempt." },
    ],
    "vv-unverified": [
      { label: "Run tests", icon: "player-play", prompt: "Run npm test (or the matching checks) now, before we ship.", primary: true, tooltip: "Catches up on the missing verification before shipping." },
      { label: "Ship anyway", icon: "rocket", prompt: "Ship anyway, unverified — with skipChecks if needed.", tooltip: "Ships without verification — a deliberate risk." },
    ],
    // Waiting needs no button: the test run's notification brings the result.
    "vv-running": [
      { label: "Ship now", icon: "rocket", prompt: "Ship now without waiting for the running test's result — with skipChecks if needed.", tooltip: "Ships before the test run ends — a deliberate risk." },
    ],
  },
};

/**
 * The `conclude` button once the card has open points: instead of "ask me
 * what", it puts the prepared answer to those points into the composer —
 * assuming the user wants every one of them tackled — so Enter is all that is
 * left. `intro` heads a list of two or more answers. Worded for both sides of
 * a ship: the ready and test cards ask before it, ship-successful after it.
 */
export const CONCLUDE = {
  de: { label: "Nachbessern", icon: "bug", tooltip: "Legt die vorbereitete Antwort auf die offenen Punkte ins Eingabefeld — alle angehen, Enter sendet.", intro: "Bitte noch alle offenen Punkte angehen:" },
  en: { label: "Rework", icon: "bug", tooltip: "Puts the prepared answer to the open points into the input box — tackle all of them, Enter sends.", intro: "Please tackle all open points:" },
};

/**
 * The cleanup button (2026-11-17): the prepared answers of the card's cleanup
 * hints (open items of kind "cleanup", ship_hygiene). Never primary, never
 * Nachbessern — a shipped card stays finished, cleanup is an extra.
 */
/**
 * Ship buttons for work this session did not build (open items of kind "ship-foreign", #1263).
 * Each item is `{ repo, pr, owner?, dependabot? }`. With 1-2 plain items each gets its own button, from 3 on
 * one "Alle shippen" covers them. Dependabot PRs are never part of "Alle shippen" and never ship unattended:
 * they keep their own button, and so does an item with no owning session; both prefill a prompt the user
 * confirms with Enter (the confirmation on the card). An item with an owner is routed to that session
 * (list_sessions to check it, send_message "ship"), the rest goes to the ship queue.
 */
export const SHIP_FOREIGN = {
  de: {
    one: "Shippen",
    all: "Alle shippen",
    depLabel: "Dependabot shippen",
    icon: "rocket",
    owned: (t, o) => `Liefere ${t} aus: Die Session ${o} besitzt den Branch. Prüfe sie per list_sessions und schick ihr per send_message die vier Buchstaben s-h-i-p zusammengeschrieben. Ist sie nicht mehr da, frag mich, bevor du etwas anderes startest.`,
    queue: (t) => `Liefere ${t} aus: Keine Session besitzt den Branch. Reihe ihn in die Auslieferungs-Queue ein (eine Session pro Repo, [devops:handoff]) — ich bestätige das mit Enter.`,
    dep: (t) => `Liefere den Dependabot-PR ${t} aus: nur diesen einen, nie unbeaufsichtigt. Reihe ihn in die Auslieferungs-Queue ein (eine Session pro Repo, [devops:handoff]) — ich bestätige das mit Enter.`,
    allIntro: "Liefere diese PRs aus, jeden an seine Session bzw. in die Auslieferungs-Queue (Dependabot ist nicht dabei):",
    tipOwned: (t, o) => `Schickt „ship“ an die Session ${o}, die ${t} gebaut hat — Enter sendet.`,
    tipQueue: (t) => `Keine Session besitzt ${t} — Enter bestätigt, dann landet er in der Ship-Queue.`,
    tipDep: (t) => `Dependabot-PR ${t} — shippt nie unbeaufsichtigt; Enter bestätigt, dann landet er in der Ship-Queue.`,
    tipAll: (n) => `${n} fremde PRs, jeder an seine Session oder in die Ship-Queue — Enter sendet.`,
  },
  en: {
    one: "Ship",
    all: "Ship all",
    depLabel: "Ship Dependabot",
    icon: "rocket",
    owned: (t, o) => `Deliver ${t}: session ${o} owns the branch. Check it with list_sessions and send it the four letters s-h-i-p written together via send_message. If it is gone, ask me before starting anything else.`,
    queue: (t) => `Deliver ${t}: no session owns the branch. Queue it on the delivery queue (one session per repo, [devops:handoff]) — I confirm with Enter.`,
    dep: (t) => `Deliver the Dependabot PR ${t}: just this one, never unattended. Queue it on the delivery queue (one session per repo, [devops:handoff]) — I confirm with Enter.`,
    allIntro: "Deliver these PRs, each to its session or onto the delivery queue (Dependabot is not included):",
    tipOwned: (t, o) => `Sends "ship" to session ${o}, which built ${t} — Enter sends.`,
    tipQueue: (t) => `No session owns ${t} — Enter confirms, then it goes onto the ship queue.`,
    tipDep: (t) => `Dependabot PR ${t} — never ships unattended; Enter confirms, then it goes onto the ship queue.`,
    tipAll: (n) => `${n} foreign PRs, each to its session or onto the ship queue — Enter sends.`,
  },
};

const FOREIGN_LABEL_MAX = 40;

/** Button label for one foreign PR: too long → the owner goes, then the repo name is cut — never the PR number. */
function foreignLabel(word, item) {
  const full = `${word} ${item.repo}#${item.pr}`;
  if (full.length <= FOREIGN_LABEL_MAX) return full;
  const name = String(item.repo).split("/").pop();
  const room = FOREIGN_LABEL_MAX - word.length - 1 - `#${item.pr}`.length;
  return `${word} ${name.length > room ? `${name.slice(0, room - 1)}…` : name}#${item.pr}`;
}

/** @returns {Array<{label:string,icon:string,prompt:string,tooltip:string}>} */
export function shipForeignButtons(items, lang = "de") {
  const list = (Array.isArray(items) ? items : []).filter((i) => i && i.repo && i.pr);
  if (!list.length) return [];
  const T = SHIP_FOREIGN[lang] || SHIP_FOREIGN.de;
  const target = (i) => `${i.repo}#${i.pr}`;
  const plain = list.filter((i) => !i.dependabot);
  const deps = list.filter((i) => i.dependabot);
  const out = [];
  const one = (i) => {
    const t = target(i);
    const owned = i.owner ? String(i.owner) : "";
    return { label: foreignLabel(T.one, i), icon: T.icon, prompt: owned ? T.owned(t, owned) : T.queue(t), tooltip: owned ? T.tipOwned(t, owned) : T.tipQueue(t) };
  };
  if (plain.length >= 3) {
    const lines = plain.map((i) => `- ${i.owner ? T.owned(target(i), String(i.owner)) : T.queue(target(i))}`);
    out.push({ label: T.all, icon: T.icon, prompt: `${T.allIntro}\n\n${lines.join("\n")}`, tooltip: T.tipAll(plain.length) });
  } else {
    for (const i of plain) out.push(one(i));
  }
  // Dependabot never rides on "Alle shippen"; at most two get their own button, the rest stays a card line.
  for (const i of deps.slice(0, 2)) out.push({ label: foreignLabel(T.depLabel, i), icon: T.icon, prompt: T.dep(target(i)), tooltip: T.tipDep(target(i)) });
  return out;
}

/**
 * The backlog button: the issues piled up against their 30-day mean
 * (backlog-hint.js). Sends the do-run trigger phrase; never primary.
 */
export const BACKLOG = {
  de: { label: "Backlog abarbeiten", icon: "list-check", tooltip: "Legt „Backlog abarbeiten“ ins Eingabefeld — Enter startet den Backlog-Lauf (erst eine kurze Rückfrage)." },
  en: { label: "Run the backlog", icon: "list-check", tooltip: "Puts \"run the backlog\" into the input box — Enter starts the backlog run (one short question set first)." },
};

/** The cloud-update button (#1264): the router phrase of devops update / the cloud guide (hooks/lib/desktop-copy.js CLOUD_PROMPT). */
export const CLOUD_UPDATE = {
  de: { label: "Cloud updaten", icon: "refresh", prompt: "Cloud updaten", tooltip: "Die claude.ai-Kopie liegt 3 oder mehr Versionen zurück — startet den Cloud-Update-Guide." },
  en: { label: "Update cloud", icon: "refresh", prompt: "update cloud", tooltip: "The claude.ai copy is 3 or more versions behind — starts the cloud update guide." },
};

export const CLEANUP = {
  de: { label: "Aufräumen", icon: "trash", tooltip: "Legt die vorbereitete Antwort auf die Aufräum-Hinweise ins Eingabefeld — Enter sendet." },
  en: { label: "Clean up", icon: "trash", tooltip: "Puts the prepared answer to the cleanup hints into the input box — Enter sends." },
};

/**
 * The close button beside every promote offer (2026-11-27, the owner: "whenever you offer promote, offer archiving too,
 * or resolving in a project"). A shipped card asks "promote?" and the session is done either way, so the card always
 * also offers to close it: `archive` on the Desktop (archive_session), `resolve` in a Claude Projects thread, which
 * is resolved, never archived (set_thread_resolved). Never primary: promote stays the card's verb. The prompts are the
 * band's own archive prompt (mods/format.ts `archivePrompt`), so the band can drop the duplicate.
 */
export const CLOSE_BUTTONS = {
  de: {
    archive: { label: "Archivieren", icon: "archive", prompt: "Archiviere diese Session.", tooltip: "Archiviert diese Session — die Arbeit ist geshippt, nichts ist mehr offen." },
    resolve: { label: "Als erledigt markieren", icon: "circle-check", prompt: "Markiere diesen Thread als erledigt.", tooltip: "Markiert diesen Projekt-Thread als erledigt — die Arbeit ist geshippt." },
  },
  en: {
    archive: { label: "Archive", icon: "archive", prompt: "Archive this session.", tooltip: "Archives this session — the work is shipped, nothing is left open." },
    resolve: { label: "Mark as done", icon: "circle-check", prompt: "Mark this thread as done.", tooltip: "Marks this project thread as done — the work is shipped." },
  },
};

/** The close button for a card that offers a promotion: resolve in a project thread, archive anywhere else. */
export function closeButton(lang = "de", thread = false) {
  const t = CLOSE_BUTTONS[lang] || CLOSE_BUTTONS.de;
  const b = thread ? t.resolve : t.archive;
  return { label: b.label, icon: b.icon, prompt: b.prompt, tooltip: b.tooltip };
}

/** A close button's prompt (archive or resolve, any language). */
function isClosePrompt(prompt) {
  const p = String(prompt || "");
  return Object.values(CLOSE_BUTTONS).some((t) => t.archive.prompt === p || t.resolve.prompt === p);
}

/** Label of the analysis card's primary button when the card names its recommended next step (`nextStep`). */
/** #1185: a `nextStep` that asks for the web guide (de/en), e.g. "Führ mich per Web-Guide durch …". */
export const WEB_GUIDE_STEP_RE = /\b(?:web[- ]?guide|auto-guide)\b/i;

export const NEXT_STEP = {
  de: { label: "Empfehlung umsetzen" },
  en: { label: "Do recommended step" },
};

/**
 * The guide-offer button (#506): index.js#buildDecisionBlock scans the
 * card's `userFinalTest`/`open` payload for a manual web hand-off
 * (guide-handoff.detectCardHandoff) and, on a hit, names the service here.
 * The button's prompt is self-sufficient like every other one (§ above):
 * it names the service so `auto-guide` starts on the right one. Rendered
 * on EVERY widget card that carries a hand-off, independent of `buttonsKey` —
 * a `ready-files` card with nothing else to click can still offer the guide.
 * (`test-minimal` never draws the widget at all, see cardWidgetInstruction.)
 */
export const GUIDE_HANDOFF_BUTTON = {
  de: { label: "Web-Guide starten", icon: "compass", tooltip: "Führt dich live im Browser durch die Einrichtung.", prompt: (service) => `Führ mich per Web-Guide durch ${service}` },
  en: { label: "Start web guide", icon: "compass", tooltip: "Guides you live in the browser through the setup.", prompt: (service) => `Guide me through ${service} with the web guide` },
};

function guideHandoffButton(service, lang) {
  const g = GUIDE_HANDOFF_BUTTON[lang] || GUIDE_HANDOFF_BUTTON.de;
  return { label: g.label, icon: g.icon, prompt: g.prompt(service), tooltip: g.tooltip };
}

/**
 * "App starten" (#680): offered on `test` and `ship-successful` cards when the
 * project has a launch path (lib/launch-path.js#detectLaunchPath). index.js
 * decides the keys and passes `opts.appStart`; buttonsFor only appends it —
 * after the card's own verbs, before the guide button — and never as primary
 * (Ship / Promote keep the accent). The prompt must hit a start keyword of
 * hooks/user-prompt-submit/prompt.flow.appstart.js so the click runs the
 * existing start flow (pinned by card-widget.test.js).
 */
export const APP_START_BUTTON = {
  de: { label: "App starten", icon: "player-play", tooltip: "Startet die App lokal, damit du sie direkt ausprobieren kannst.", prompt: "Starte die App" },
  en: { label: "Start app", icon: "player-play", tooltip: "Starts the app locally so you can try it right away.", prompt: "Run the app" },
};

function appStartButton(lang) {
  const a = APP_START_BUTTON[lang] || APP_START_BUTTON.de;
  return { label: a.label, icon: a.icon, prompt: a.prompt, tooltip: a.tooltip };
}

/**
 * The prepared answer to a card's open points, in their order. One answer is
 * the prompt itself; two or more become a bulleted list under the intro line.
 * A prompt the host would refuse (leading "/") gets the intro line in front.
 * '' when there is nothing to answer.
 *
 * @param {string[]} replies one prepared answer per open point
 * @param {'de'|'en'} lang
 * @returns {string}
 */
export function conclusionPrompt(replies, lang = "de") {
  const list = (Array.isArray(replies) ? replies : []).map((r) => String(r || "").trim()).filter(Boolean);
  if (!list.length) return "";
  if (list.length === 1 && !/^\//.test(list[0])) return list[0];
  const intro = (CONCLUDE[lang] || CONCLUDE.de).intro;
  return `${intro}\n\n${list.map((r) => `- ${r}`).join("\n")}`;
}

/**
 * The buttons a card offers, or [] when nothing is clickable (pending /
 * concept / batch overrides, test-minimal, states with nothing to decide).
 *
 * A promote button carries the card's version ("promote beta 0.193.0",
 * "promote stable 0.193.0"): prompt.ship.detect treats a named version as
 * promotion-only, so a stale click on an old card promotes exactly that
 * build and never ships edits made after it. Without a known version the
 * promote button is dropped — a bare "promote" could ship later work.
 *
 * With `replies` (one prepared answer per open point) the `conclude` button
 * becomes `CONCLUDE` and carries `conclusionPrompt(replies)`; a key without
 * one (ship-successful) gets `CONCLUDE` appended after its own verbs.
 * index.js#buildDecisionBlock decides which cards pass replies at all.
 *
 * @param {string|null} buttonsKey resolved by index.js#buildCardModel
 * @param {'de'|'en'} lang
 * @param {{ version?: string|null, replies?: string[], noShip?: boolean, guideHandoff?: {service:string}|null, appStart?: boolean, readOnly?: boolean, nextStep?: string }} [opts] the version the card is about, the prepared answers to its open points, whether a no-remote ready/test card drops its ship buttons (#500), a detected manual web hand-off (#506), and whether to offer "App starten" (#680)
 * @returns {Array<{ label: string, icon: string, prompt: string, primary?: boolean, tooltip: string }>}
 */
export function buttonsFor(buttonsKey, lang = "de", opts = {}) {
  const table = BUTTONS[lang] || BUTTONS.de;
  const list = buttonsKey ? (table[buttonsKey] || BUTTONS.de[buttonsKey]) : null;
  const version = String((opts && opts.version) || "").trim().replace(/^v/, "");
  const semver = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/.test(version) ? version : "";
  const conclusion = conclusionPrompt(opts && opts.replies, lang);
  const conclude = CONCLUDE[lang] || CONCLUDE.de;
  const concludeButton = { label: conclude.label, icon: conclude.icon, prompt: conclusion, tooltip: conclude.tooltip };
  let buttons = [];
  // Side-session cards (linked-sessions.js) bring their own prepared buttons.
  if (opts && Array.isArray(opts.custom) && opts.custom.length) return opts.custom.map(({ label, icon, prompt, tooltip, primary }) => ({ label, icon, prompt, tooltip, ...(primary ? { primary: true } : {}) }));
  if (Array.isArray(list)) {
    buttons = list
      .filter((a) => !(a.onlyOpen && !conclusion))
      .filter((a) => !isPromotePrompt(a.prompt) || semver)
      .filter((a) => !(opts && opts.noShip && isShipPrompt(a.prompt)))
      // A read-only assignment cannot implement anything: no "Umsetzen" (r6).
      .filter((a) => !(opts && opts.readOnly && buttonsKey === "analysis" && !a.conclude))
      .map(({ conclude: isConclude, onlyOpen: _onlyOpen, ...a }) => {
        if (isPromotePrompt(a.prompt)) return { ...a, prompt: `${a.prompt} ${semver}` };
        if (isConclude && conclusion) return { ...a, ...concludeButton };
        return a;
      });
    if (conclusion && !list.some((a) => a.conclude)) buttons.push(concludeButton);
    // Dropping the Ship button must not leave a row without its accented verb.
    if (opts && opts.noShip && buttons.length && !buttons.some((a) => a.primary)) buttons[0] = { ...buttons[0], primary: true };
  }
  // An analysis names its one recommended step: "Umsetzen" alone left the user
  // guessing what a click would start.
  const step = String((opts && opts.nextStep) || "").trim().replace(/^\/+/, "");
  // #1185: a recommended step that names the web guide is the guide button
  // (its label and compass), never the generic "Empfehlung umsetzen".
  const guideStep = buttonsKey === "analysis" && step && WEB_GUIDE_STEP_RE.test(step);
  if (buttonsKey === "analysis" && step && buttons.length && !(opts && opts.readOnly)) {
    const n = NEXT_STEP[lang] || NEXT_STEP.de;
    const g = GUIDE_HANDOFF_BUTTON[lang] || GUIDE_HANDOFF_BUTTON.de;
    const tooltip = step.length > 140 ? step.slice(0, 139) + "…" : step;
    buttons[0] = guideStep
      ? { ...buttons[0], label: g.label, icon: g.icon, prompt: step, tooltip }
      : { ...buttons[0], label: n.label, prompt: step, tooltip };
  }
  // A kept branch's Weiter sends the announced follow-up, never a generic
  // "what's next?"; with nothing named the button goes (the card falls back
  // to the finished-ship heading anyway, index.js).
  if (buttonsKey === "ship-successful-kept") {
    buttons = step
      ? buttons.map((a, i) => (i === 0 ? { ...a, prompt: step, tooltip: step.length > 140 ? step.slice(0, 139) + "…" : step } : a))
      : buttons.slice(1);
  }
  if (opts && Array.isArray(opts.extra)) for (const x of opts.extra) buttons.push({ label: x.label, icon: x.icon, prompt: x.prompt, tooltip: x.tooltip, ...(x.primary ? { primary: true } : {}) });
  // Every promote offer comes with the close button (archive, or resolve in a project thread).
  if (opts && opts.close && buttons.some((a) => isPromotePrompt(a.prompt)) && !buttons.some((a) => isClosePrompt(a.prompt))) buttons.push(closeButton(lang, opts.close === "resolve"));
  const tidy = conclusionPrompt(opts && opts.cleanup, lang);
  if (tidy && !(opts && Array.isArray(opts.custom) && opts.custom.length)) {
    const c = CLEANUP[lang] || CLEANUP.de;
    buttons.push({ label: c.label, icon: c.icon, prompt: tidy, tooltip: c.tooltip });
  }
  if (!(opts && Array.isArray(opts.custom) && opts.custom.length)) buttons.push(...shipForeignButtons(opts && opts.shipForeign, lang));
  const backlog = String((opts && opts.backlog) || "").trim();
  if (backlog && !(opts && Array.isArray(opts.custom) && opts.custom.length)) {
    const b = BACKLOG[lang] || BACKLOG.de;
    buttons.push({ label: b.label, icon: b.icon, prompt: backlog, tooltip: b.tooltip });
  }
  // #1264: the claude.ai copy trails by 3+ minor versions: the update is the card's next step.
  if (opts && opts.cloudUpdate && !(Array.isArray(opts.custom) && opts.custom.length)) {
    const c = CLOUD_UPDATE[lang] || CLOUD_UPDATE.de;
    buttons.push({ label: c.label, icon: c.icon, prompt: c.prompt, tooltip: c.tooltip });
  }
  if (opts && opts.appStart) buttons.push(appStartButton(lang));
  const handoff = opts && opts.guideHandoff;
  if (handoff && handoff.service && !(guideStep && !(opts && opts.readOnly))) buttons.push(guideHandoffButton(handoff.service, lang));
  return buttons;
}

/** Every button this card offers, resolved from its model. */
export function modelButtons(model) {
  if (!model || model.variant === "test-minimal") return [];
  const lang = model.lang === "en" ? "en" : "de";
  return buttonsFor(model.buttonsKey, lang, { custom: model.customButtons, extra: model.extraButtons, version: model.promoteVersion, replies: model.replies, cleanup: model.cleanup, shipForeign: model.shipForeign, cloudUpdate: model.cloudUpdate, backlog: model.backlog, noShip: model.noShip, guideHandoff: model.guideHandoff, appStart: model.appStart, nextStep: model.nextStep, readOnly: model.readOnly, close: model.close });
}

/** mcp__ccd_turn__wrap_up limits (the app's tool schema). */
const WRAP_ASK_MAX = 100;
const WRAP_LABEL_MAX = 24;

/**
 * The `ask` + `actions` for mcp__ccd_turn__wrap_up, derived from the card's
 * own decision (#1132): the heading's question becomes `ask`, the card's
 * primary button and one alternative become reply buttons, so the Desktop
 * next-step box shows the same decision as the widget (and over Remote
 * Control, where the widget scrolls away). A reply button sends its label,
 * so the label is the button's prompt when that fits (`ship`,
 * `promote beta 0.379.0`), else the button's own label. A card that offers
 * nothing to click yields `{}` — recap only, the app draws no box.
 *
 * @param {object} model built by index.js#buildCardModel
 * @returns {{ ask?: string, actions?: { label: string }[] }}
 */
export function wrapUpArgs(model) {
  if (!model || model.variant === "test-minimal") return {};
  const buttons = modelButtons(model);
  if (!buttons.length) return {};
  // The close button is the second choice beside a promotion: promote or call it done.
  const rest = buttons.filter((a) => !a.primary);
  const ordered = [...buttons.filter((a) => a.primary), ...rest.filter((a) => isClosePrompt(a.prompt)), ...rest.filter((a) => !isClosePrompt(a.prompt))];
  const labelOf = (a) => {
    const p = String(a.prompt || "").trim();
    const l = String(a.label || "").trim();
    const pick = p && p.length <= WRAP_LABEL_MAX && !p.includes("\n") ? p : l;
    return pick.length > WRAP_LABEL_MAX ? pick.slice(0, WRAP_LABEL_MAX - 1) + "…" : pick;
  };
  const actions = [];
  for (const a of ordered) {
    const label = labelOf(a);
    if (label && !actions.some((x) => x.label === label)) actions.push({ label });
    if (actions.length === 2) break;
  }
  if (!actions.length) return {};
  // The heading minus its state glyphs and outcome word: "Fertig — shippen?".
  const heading = String(model.heading || "")
    .replace(/^(?:[^\p{L}\p{N}]+\s*)+/u, "")
    .replace(/^[^—]*—\s*/, (m) => (/\?/.test(m) ? m : ""))
    .trim();
  let ask = /\?\s*$/.test(heading) ? heading : (heading ? heading.replace(/[.!]?\s*$/, "") + "?" : actions[0].label + "?");
  if (ask.length > WRAP_ASK_MAX) ask = ask.slice(0, WRAP_ASK_MAX - 2) + "…?";
  return { ask, actions };
}

/**
 * The wrap_up step of the CARD WIDGET block (#1132): the block only exists
 * once the render passed every gate, so mcp__ccd_turn__wrap_up runs ONCE,
 * here — after the render, before the widget — carrying the card's own
 * decision, and a pregate rejection can no longer strand an earlier wrap_up.
 */
function wrapUpLine(model) {
  // Asked as a question under the card (hooks/lib/card-question.js): never a second time in the app's box.
  const args = model.asks ? {} : wrapUpArgs(model);
  const has = args.ask && args.actions && args.actions.length;
  return "mcp__ccd_turn__wrap_up (if the app offers it) runs ONCE, NOW — after this render, in its own message before the widget, never after it; " +
    (has
      ? "pass exactly these fields plus your own 2–3 sentence `recap`: WRAP_UP_ARGS " + JSON.stringify(args) + " (the card's decision, so the next-step box shows it; no other ask or buttons). "
      : (model.asks ? "the card's decision follows as a question" : "this card offers no decision") + ": pass the `recap` alone (no ask, no actions). ") +
    "A wrap_up earlier in this turn does not count — call it again here. ";
}

/** A ship button's prompt ("ship", "Ship trotzdem …"). */
function isShipPrompt(prompt) {
  return /^ship\b/i.test(String(prompt || ""));
}

/** A promote button's prompt ("promote beta", "promote stable"). */
function isPromotePrompt(prompt) {
  return /^promote\b/i.test(String(prompt || ""));
}

function escapeHtml(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

/**
 * The shared renderer. `card-widget.client.js` is plain browser JS (one IIFE,
 * no imports) and the ONLY place the card markup and the button/tooltip
 * script live: the Desktop widget loads it from jsDelivr and renders the
 * card from JSON data, and this module evaluates the same file in a `vm`
 * context to build the full inline HTML (offline renderer, tests). Both
 * paths therefore draw byte-identical markup.
 */
const CLIENT_FILE = join(dirname(fileURLToPath(import.meta.url)), "card-widget.client.js");
export const CARD_CLIENT_SOURCE = readFileSync(CLIENT_FILE, "utf8");
const CLIENT = (() => {
  const sandbox = { URL };
  vm.runInNewContext(CARD_CLIENT_SOURCE, sandbox, { filename: CLIENT_FILE });
  return sandbox.DotclaudeCard;
})();

/**
 * Prefix of the prompt that opens a local page in the default browser — the
 * whole prompt is `<prefix> <url>`. Mirrors OPEN_URL_PREFIX in
 * hooks/lib/open-url.js, whose prompt.flow.open-url hook acts on it;
 * card-widget.test.js pins the two equal.
 */
export const OPEN_URL_PREFIX = {
  de: "Im Standardbrowser öffnen:",
  en: "Open in default browser:",
};

/**
 * #1186: the band's "Concept öffnen" button while a concept page is open. Its prompt is the open-url prompt
 * (`<prefix> <url>`), which prompt.flow.open-url opens directly — the same token-free path as the context link.
 */
const CONCEPT_OPEN = {
  de: { label: "Concept öffnen", tooltip: "Öffnet die Concept-Seite im Standardbrowser, ohne Claude — kostet keine Tokens." },
  en: { label: "Open concept", tooltip: "Opens the concept page in your default browser, without Claude — costs no tokens." },
};

/** #1186: the open button for an open concept page at `url`; null without a usable http(s) url. */
export function conceptOpenButton(url, lang = "de") {
  const u = String(url || "").trim();
  if (!/^https?:\/\/\S+$/.test(u)) return null;
  const t = CONCEPT_OPEN[lang] || CONCEPT_OPEN.de;
  return { label: t.label, icon: "external-link", prompt: `${OPEN_URL_PREFIX[lang] || OPEN_URL_PREFIX.de} ${u}`, tooltip: t.tooltip, primary: true };
}

/** Texts of the open button: its tooltip and its status after a click. */
const OPEN_TEXT = {
  de: {
    tooltip: "Öffnet die Seite im Standardbrowser: Der Klick legt den Befehl ins Eingabefeld, Enter öffnet sie direkt, ohne Claude — kostet keine Tokens.",
    sent: "Im Eingabefeld, Enter öffnet die Seite",
  },
  en: {
    tooltip: "Opens the page in your default browser: the click puts the command in the input box, Enter opens it directly, without Claude — costs no tokens.",
    sent: "In the input box, Enter opens the page",
  },
};

/** The side-session link: prompt, tooltip. The prompt names title and id; Claude opens it via open_session_in. */
const SESSION_OPEN = {
  de: { prompt: (t, id) => `Öffne die Side-Session „${t}“ (${id}) im Split-View.`, tooltip: "Öffnet die Side-Session neben diesem Chat: Der Klick legt den Befehl ins Eingabefeld." },
  en: { prompt: (t, id) => `Open the side session “${t}” (${id}) in split view.`, tooltip: "Opens the side session next to this chat: the click puts the command in the input box." },
};

/**
 * #1085: the "Session öffnen" button of a hand-off card — the same prompt as
 * the side-session link, so Claude answers it with open_session_in.
 * @param {string} title target session's title
 * @param {string} id its `local_…` id
 * @param {'de'|'en'} lang
 * @param {boolean} [primary]
 */
export function sessionOpenButton(title, id, lang, primary = false) {
  const s = SESSION_OPEN[lang] || SESSION_OPEN.de;
  const label = lang === "en" ? "Open session" : "Session öffnen";
  return { label, icon: "arrow-right", prompt: s.prompt(title, id), tooltip: s.tooltip, ...(primary ? { primary: true } : {}) };
}

/** "Lokal weitermachen": a cloud thread hands the part only the person's computer can do to a local thread. */
const CONTINUE_LOCAL = {
  de: {
    label: "Lokal weitermachen",
    tooltip: (r) => `Der Rest geht nur an deinem Computer: ${r}. Ist er offline, wartet die Übergabe, bis er online ist.`,
    prompt: (r) => `Lokal weitermachen: Der Rest geht nur an meinem Computer, weil: ${r}. Committe und pushe den Stand. Gib dann dem Koordinator den Branch, was fertig ist, was noch fehlt und diesen Grund, damit er dort einen lokalen Thread startet. Ist mein Computer offline, frag mich einmal, ob die Übergabe wartet, bis er online ist, und nenn mir dabei den Grund. Ohne Antwort wartet sie und startet, sobald er online ist.`,
  },
  en: {
    label: "Continue locally",
    tooltip: (r) => `The rest only works on your computer: ${r}. While it is offline, the hand-over waits until it is online.`,
    prompt: (r) => `Continue locally: the rest only works on my computer, because: ${r}. Commit and push the work. Then give the coordinator the branch, what is done, what is left and this reason, so it starts a local thread there. If my computer is offline, ask me once whether the hand-over waits until it is online, and give me the reason. Without an answer it waits and starts once the computer is online.`,
  },
};

/** The hand-over button for a cloud thread's card; `reason`: why the rest needs the person's computer. */
export function continueLocalButton(reason, lang, primary = false) {
  const t = CONTINUE_LOCAL[lang] || CONTINUE_LOCAL.de;
  const r = String(reason).trim().replace(/[.\s]+$/, "");
  return { label: t.label, icon: "arrow-right", prompt: t.prompt(r), tooltip: t.tooltip(r), ...(primary ? { primary: true } : {}) };
}

/** Per-language status texts the button script shows after a click. */
const SEND_TEXT = {
  de: { sent: "Im Eingabefeld, Enter sendet", failed: "Nicht übernommen, Eingabefeld leeren und erneut klicken" },
  en: { sent: "In the input box, Enter sends", failed: "Not taken, clear the input box and click again" },
};

/** The channel ladder's word for a skipped channel. */
const SKIPPED_TEXT = { de: "übersprungen", en: "skipped" };

/**
 * An http(s) URL on this machine (localhost, *.localhost, 127.x.x.x, [::1]).
 * Same rule as isLoopbackHttpUrl in hooks/lib/open-url.js — the hook opens
 * exactly what the card turns into an open button. Such a URL becomes an
 * open button (prefills `<OPEN_URL_PREFIX> <url>`); any other URL an anchor
 * — the Code-tab host opens only https links (§ 4).
 */
export function isLoopbackHttpUrl(value) {
  return CLIENT.isLoopbackHttpUrl(value);
}

/**
 * The do-run run-contract line (§ J) — dim when every step is ✓, body-text
 * colour with ✗ / ⚠ / a doubtful ` ?` (AUD-021, RT2-R5), its marks coloured;
 * no top padding right under the pipeline line.
 *
 * @param {string} [text]
 * @param {{ afterPipeline?: boolean }} [opts]
 * @returns {string} the `<div class="card-run-contract">` fragment, '' without text (H-D16)
 */
export function runContractLineHtml(text, { afterPipeline = false } = {}) {
  return CLIENT.runContractLineHtml(text, afterPipeline);
}

/** Retry timing (Chromium keeps a click's user activation ~5 s). */
export const SEND_RETRY_WINDOW_MS = CLIENT.TIMING.span;
export const SEND_RETRY_INTERVAL_MS = CLIENT.TIMING.gap;
export const SEND_REPLY_TIMEOUT_MS = CLIENT.TIMING.wait;

/** The two tooltip delay tiers and the skip window (ui-defaults.md R1). */
export const TOOLTIP_DELAY_MS = { info: CLIENT.TIMING.tipInfo, label: CLIENT.TIMING.tipLabel };
export const TOOLTIP_SKIP_MS = CLIENT.TIMING.skip;

const URL_RE = /https?:\/\/[^\s<>"'`]+/g;

/** Any loopback URL in these lines? Only then the data carries the open-button texts. */
function hasLoopbackUrl(lines) {
  return lines.some((l) => (String(l || "").match(URL_RE) || [])
    .some((u) => isLoopbackHttpUrl(u.replace(/[.,;:!?)\]]+$/, ""))));
}

/** A budget bar's name on the card; its tooltip spells out which limit it is. */
const BAR_NAME = { de: { Wk: "Gesamt", Fb: "Fable" }, en: { Wk: "Total", Fb: "Fable" } };
const LIMIT_NAME = {
  de: { Wk: "Wochenlimit gesamt", Fb: "Wochenlimit nur Fable", "5h": "5-Stunden-Limit" },
  en: { Wk: "Weekly limit, all models", Fb: "Weekly limit, Fable only", "5h": "5-hour limit" },
};
const TIME_LEFT = { de: (t) => "noch " + t, en: (t) => t + " left" };

/**
 * The card as compact JSON-ready data for the client renderer (schema in the
 * header of `card-widget.client.js`). Empty fields are left out, buttons are
 * resolved (`buttonsFor`), and only the localized texts this card needs ride
 * along — the client hard-codes no user-visible string.
 *
 * @param {object} model built by index.js#buildCardModel
 * @param {string} [repoUrl] for the quiet PR link
 * @returns {object}
 */
export function cardWidgetData(model, repoUrl = "") {
  const lang = model.lang === "en" ? "en" : "de";
  const nz = (v) => (v ? v : undefined);
  const arr = (a) => (Array.isArray(a) ? a : []);
  const list = (a) => (arr(a).length ? a : undefined);
  const buttons = modelButtons(model);
  const prNum = model.pipelinePr && model.pipelinePr.number;
  const b = model.budget;
  let bu;
  if (b && b.expiredNote) bu = { x: b.expiredNote, ch: nz(b.contextHealth) };
  else if (b && !b.omitted) {
    bu = {
      bars: (Array.isArray(b.bars) ? b.bars : []).map((bar) => ({
        lb: BAR_NAME[lang][bar.label] || bar.label, p: bar.pct, e: bar.elapsedPct,
        lv: bar.level && bar.level !== "white" ? bar.level : undefined,
        wm: bar.watermark && /\d/.test(bar.watermark) ? TIME_LEFT[lang](bar.watermark) : nz(bar.watermark),
        tp: nz([LIMIT_NAME[lang][bar.label], bar.tooltip].filter(Boolean).join(": ")),
      })),
      ch: nz(b.contextHealth),
    };
  }
  const ladder = model.ladder && Array.isArray(model.ladder.groups) && model.ladder.groups.length ? model.ladder : null;
  // Only the texts this card can show: the status texts need something to click.
  const tx = {};
  if (ladder && ladder.groups.some((g) => g.skipped)) tx.sk = SKIPPED_TEXT[lang];
  if (hasLoopbackUrl([...arr(model.resultLines), model.context, ...arr(model.points)])) {
    const o = OPEN_TEXT[lang] || OPEN_TEXT.de;
    tx.open = { pre: OPEN_URL_PREFIX[lang] || OPEN_URL_PREFIX.de, tip: o.tooltip, sent: o.sent };
  }
  const links = arr(model.sessionLinks).filter((l) => l && /^local_[\w-]+$/.test(String(l.id)) && l.text && l.title);
  const sessionText = SESSION_OPEN[lang];
  const sl = links.length ? links.map((l) => ({ x: l.text, p: sessionText.prompt(l.title, l.id), tp: sessionText.tooltip })) : undefined;
  if (buttons.length || tx.open || sl) Object.assign(tx, SEND_TEXT[lang] || SEND_TEXT.de);
  return {
    v: CLIENT.SCHEMA,
    l: lang,
    ti: nz(model.title),
    at: nz(model.builtAt),
    r: list(model.resultLines),
    ev: list(arr(model.evidence).map((p) => ({ g: p.glyph, x: p.text, tp: nz(p.tooltip), w: p.tone === "warn" ? 1 : undefined }))),
    pl: nz(model.pipeline),
    pr: prNum ? { n: prNum, h: repoUrl ? `${repoUrl}/pull/${prNum}` : undefined } : undefined,
    rc: nz(model.runContract),
    ov: nz(model.overrides),
    ld: ladder ? {
      allEqual: ladder.allEqual ? true : undefined,
      groups: ladder.groups.map((g) => ({ channels: g.channels, version: nz(g.version), top: g.top ? true : undefined, skipped: g.skipped ? true : undefined, lag: g.lag || undefined })),
    } : undefined,
    bu,
    h: nz(model.heading),
    cx: nz(model.context),
    pt: list(model.points),
    bt: list(buttons.map((a) => ({ l: a.label, i: a.icon, p: a.prompt, tp: nz(a.tooltip), pr: a.primary ? 1 : undefined }))),
    sl,
    ts: nz(model.threadStatus),
    tx,
    nb: model.asks ? 1 : undefined,
  };
}

/**
 * The answer above the card body (#757): pre-rendered, escaped HTML from
 * lib/answer-markdown.js, outside the client-rendered `#dc-card` so the CDN
 * client needs no change. '' without an answer.
 */
function answerBlock(model) {
  return model && typeof model.answerHtml === "string" ? model.answerHtml : "";
}

/** The sr-only summary heading every widget starts with. */
function summaryHtml(lang) {
  const summary = lang === "en"
    ? "Completion card body: what happened, evidence, budget, and the decision with its actions."
    : "Completion-Card-Inhalt: was passiert ist, Belege, Budget und die Entscheidung mit ihren Aktionen.";
  return `<h2 class="sr-only" style="position:absolute;left:-9999px">${escapeHtml(summary)}</h2>`;
}

/**
 * The FULL inline card — both § 2 blocks plus the button/tooltip script — as
 * one HTML fragment. Used by the offline renderer (`--render-card`, the MCP
 * server never connected) and the tests; the live Desktop path sends the
 * small `cardWidgetTemplate` instead. Widget design contract: no emoji in
 * buttons, Tabler outline icons, host CSS tokens, sr-only summary, `↗` on
 * prompt controls, script last, no `position:fixed`, no nested scrolling;
 * controls are `span[role=button]` (§ 4 — a real `<button>`'s prompt never
 * reached the chat, live 2026-09-18).
 *
 * @param {object} model built by index.js#buildCardModel
 * @param {string} repoUrl for the quiet PR link
 * @returns {string} HTML fragment, '' without a model
 */
export function cardWidgetHtml(model, repoUrl) {
  if (!model) return "";
  const d = cardWidgetData(model, repoUrl);
  return [summaryHtml(d.l), answerBlock(model), CLIENT.render(d), `<script>`, cardWidgetScript(d.l), `</script>`].filter(Boolean).join("\n");
}

/**
 * The button + tooltip script for the inline card: `wire` from the client
 * file, inlined via its source text and called with this language's status
 * texts. Delivery (Code-tab host, bundle read 2026-09-22): `ui/message` only
 * prefills the composer; the host refuses without live user activation, within
 * 5250 ms of its own input, or with a non-empty composer — so the script
 * posts `ui/message` itself, reads the reply and re-posts every 300 ms while
 * the click's activation lasts (5 s), then shows sent/failed. Tooltips: app
 * styled from `data-tip`, info 1500 ms, label 500 ms (`data-tip-tier`), the
 * next one instant within 300 ms and on keyboard focus, Escape closes.
 *
 * @param {'de'|'en'} lang
 * @returns {string} plain ES5, no comments (widget streaming rules)
 */
export function cardWidgetScript(lang = "de") {
  const t = JSON.stringify(SEND_TEXT[lang] || SEND_TEXT.de);
  return `(${CLIENT.wire.toString()})(${t}, ${JSON.stringify(CLIENT.TIMING)});`;
}

/** jsDelivr's GitHub endpoint for this repo, and the client file inside it. */
export const CARD_CLIENT_CDN = "https://cdn.jsdelivr.net/gh/JerryT2T/dotclaude";
export const CARD_CLIENT_PATH = "plugins/devops/mcp-server/lib/card-widget.client.js";

let pluginVersionCache;
/** The RUNNING plugin's version (`.claude-plugin/plugin.json`), '' when unreadable. */
export function pluginVersion() {
  if (pluginVersionCache !== undefined) return pluginVersionCache;
  try {
    const file = join(dirname(fileURLToPath(import.meta.url)), "..", "..", ".claude-plugin", "plugin.json");
    const v = String(JSON.parse(readFileSync(file, "utf8")).version || "");
    pluginVersionCache = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/.test(v) ? v : "";
  } catch {
    pluginVersionCache = "";
  }
  return pluginVersionCache;
}

/**
 * The client script URL: the ring tag `alpha/v<version>` of the running plugin
 * (every ship tags alpha first and promotions re-tag the same commit, so this
 * tag exists for every shipped version; there are no bare `v*` tags) —
 * immutable, so jsDelivr caches it for good and the client always matches the
 * data schema the server of that release writes. `DOTCLAUDE_CARD_CLIENT_URL`
 * (https only) overrides it, e.g. a branch build while developing the client.
 */
export function cardClientUrl(env = process.env, version = pluginVersion()) {
  const override = String((env && env.DOTCLAUDE_CARD_CLIENT_URL) || "").trim();
  if (/^https:\/\/\S+$/.test(override)) return override;
  return `${CARD_CLIENT_CDN}@${version ? `alpha/v${version}` : "main"}/${CARD_CLIENT_PATH}`;
}

/**
 * Request the client script once so jsDelivr caches it before the first card
 * needs it: the first request for a freshly pushed `alpha/v<version>` tag gets
 * a 503 while jsDelivr fetches the file from GitHub. Retries a non-2xx answer
 * up to `attempts` times; never throws.
 *
 * @returns {Promise<{ ok: boolean, status: number|null, attempts: number }>}
 */
export async function warmCardClient({ url = cardClientUrl(), fetchImpl = globalThis.fetch, attempts = 3, delayMs = 3000, timeoutMs = 8000 } = {}) {
  let status = null;
  for (let i = 1; i <= attempts; i++) {
    try {
      const res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
      status = res.status;
      if (res.ok) return { ok: true, status, attempts: i };
    } catch {
      status = null;
    }
    if (i < attempts) await new Promise((r) => setTimeout(r, delayMs));
  }
  return { ok: false, status, attempts };
}

/**
 * Inline fallback when the client never runs (tag without the file, jsDelivr
 * down, CSP refusal) or reports a schema it does not know: the result lines,
 * the decision heading and the points as plain text under the title the
 * template already shows — the widget is never empty. Runs once.
 *
 * A failed LOAD (a real `error` event) is retried once after
 * CARD_CLIENT_RETRY_MS first: jsDelivr answers the first request for a
 * freshly pushed tag with 503 while it pulls the file from GitHub, and that
 * cold miss left the 0.284.6 ship card as a bare title (2026-10-21). The
 * client's own schema hand-over calls `onerror()` without an event and goes
 * straight to the text.
 */
export const CARD_CLIENT_RETRY_MS = 2000;
const TEMPLATE_FALLBACK_JS =
  "var t=this,D=document,g=function(){var d=JSON.parse(D.getElementById('dc-card-data').text),m=D.getElementById('dc-card');" +
  "[].concat(d.r,d.h,d.pt).forEach(function(x){if(x)m.appendChild(D.createElement('p')).textContent=x})};" +
  "if(t.f)return;t.f=1;if(!event||t.id)return g();" +
  `setTimeout(function(){var s=D.createElement('script');s.id='dc-retry';s.onerror=g;s.src=t.src;t.after(s)},${CARD_CLIENT_RETRY_MS})`;

const BACKSLASH = String.fromCharCode(92);

/**
 * The live Desktop widget_code: sr-only summary, the `#dc-card` mount with the
 * title h3 (card-guard reads the card title from it, and it is the first
 * paint), the card data as JSON, and the client script from jsDelivr. ~1–1.5k
 * characters instead of the 7–12k inline HTML that passed through the model
 * twice (tool result + show_widget input).
 *
 * @param {object} model built by index.js#buildCardModel
 * @param {string} repoUrl
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string} '' without a model
 */
export function cardWidgetTemplate(model, repoUrl, env = process.env) {
  if (!model) return "";
  const d = cardWidgetData(model, repoUrl);
  // `<` never appears raw inside the JSON, so no `</script>` can close it early.
  const json = JSON.stringify(d).replace(/</g, `${BACKSLASH}u003c`);
  const h3 = d.ti ? `<h3 class="card-title" style="margin:0 0 4px;font-size:16px;font-weight:500;overflow-wrap:anywhere">${escapeHtml(d.ti)}</h3>` : "";
  return [
    summaryHtml(d.l),
    `${answerBlock(model)}<div id="dc-card">${h3}</div>`,
    `<script type="application/json" id="dc-card-data">${json}</script>`,
    `<script src="${escapeHtml(cardClientUrl(env))}" onerror="${TEMPLATE_FALLBACK_JS}"></script>`,
  ].join("\n");
}

/**
 * What to do with the app's no-output nudge. A turn that ends on the widget
 * call has no text after its last tool result, so Claude Code sends ONE meta
 * "[Your previous response had no visible output…]" message. It fires once per
 * turn; an empty reply ends the turn with the card last, while any line
 * written for it lands under the card. Mirrors NO_OUTPUT_NUDGE_REPLY in
 * hooks/lib/card-guard.js; card-widget.test.js pins the two equal.
 */
export const NO_OUTPUT_NUDGE_REPLY =
  'The app then sends one "[Your previous response had no visible output…]" nudge: ' +
  'reply to it with nothing — no text, no tool call. It comes once per turn, and the ' +
  'empty reply ends the turn with the card last.';

/**
 * The minimal widget_code (d-level answer-head): the answer plus ONE heading
 * line, no data block, buttons, points, evidence or budget — the mod band
 * carries those. '' when the card has no heading (then the full card stays).
 */
export function cardWidgetMinimal(model) {
  if (!model) return "";
  const head = String(model.heading || "").trim();
  if (!head) return "";
  const lang = model.lang === "en" ? "en" : "de";
  // The decision only (heading + button prompts): prompt.ship.detect reads it from the
  // show_widget call to recognise a bare "ja" as the answer to this card.
  let bt = [];
  try {
    const d = cardWidgetData(model, "");
    bt = (Array.isArray(d.bt) ? d.bt : []).map(b => ({ p: (b && b.p) || "" })).filter(b => b.p);
  } catch {
    bt = [];
  }
  const decision = JSON.stringify({ h: head, bt }).replace(/</g, `${BACKSLASH}u003c`);
  return [
    summaryHtml(lang),
    `${answerBlock(model)}<div id="dc-card" style="display:flex;align-items:flex-end;justify-content:space-between;gap:12px"><p class="card-head" style="margin:0;font-size:14px;font-weight:500;min-width:0">${escapeHtml(head)}</p>` +
      `<span class="card-mark" style="flex:none;font:500 11px/19px system-ui,sans-serif;letter-spacing:.04em;color:var(--text-secondary);opacity:.8">devops</span></div>`,
    `<script type="application/json" id="dc-card-data">${decision}</script>`,
  ].join("\n");
}

/**
 * The FULL card data as its own tool-result block, outside widget_code: the
 * mod band parses `#dc-card-data` from the result text (hooks/mods/format.ts
 * cardFromResult) for points and buttons, so a minimal widget must not take
 * them with it. '' without a model.
 */
export function cardDataBlock(model, repoUrl) {
  if (!model) return "";
  const json = JSON.stringify(cardWidgetData(model, repoUrl)).replace(/</g, `${BACKSLASH}u003c`);
  return (
    "[CARD DATA — FOR THE MOD BAND, DO NOT OUTPUT AND DO NOT PASS TO THE WIDGET]\n" +
    `<script type="application/json" id="dc-card-data">${json}</script>`
  );
}

/** The widget_code for this card: the template (live MCP path), the minimal heading (`minimal`) or, with `inline`, the full HTML (offline renderer). */
function widgetCode(model, repoUrl, env, inline, minimal = false) {
  if (inline) return cardWidgetHtml(model, repoUrl);
  if (minimal) return cardWidgetMinimal(model) || cardWidgetTemplate(model, repoUrl, env);
  return cardWidgetTemplate(model, repoUrl, env);
}

/** True when `minimal` really yields the minimal widget (a heading exists). */
export function canMinimize(model) {
  return !!cardWidgetMinimal(model);
}

/**
 * The out-of-band instruction that rides beside the card: on the Desktop app
 * the widget IS the whole card (§ 4), the LAST action of the turn, with no
 * markdown and no text after it — see NO_OUTPUT_NUDGE_REPLY for the app's
 * nudge that follows. '' when the session is not the Desktop app, when the
 * variant is `test-minimal` (never calls the widget — § 4), or when the model
 * has no renderable body.
 *
 * @param {object} model built by index.js#buildCardModel
 * @param {string} repoUrl
 * @param {NodeJS.ProcessEnv} [env]
 * @param {{ widgetFile?: string, inline?: boolean }} [opts] the saved copy; `inline` = full HTML (offline renderer)
 * @returns {string}
 */
export function cardWidgetInstruction(model, repoUrl, env = process.env, { widgetFile = "", inline = false, minimal = false } = {}) {
  if (!isDesktopSession(env)) return "";
  if (!model || model.variant === "test-minimal") return "";
  const html = widgetCode(model, repoUrl, env, inline, minimal);
  if (!html) return "";
  return (
    "[CARD WIDGET — DO NOT OUTPUT THIS BLOCK]\n" +
    (minimal && !inline && canMinimize(model)
      ? "Mod band active: this widget is the card's compact form (answer + one heading line); the band shows points and buttons. "
      : "") +
    "Desktop app: this widget IS the whole card (no markdown). Once, as the LAST action of the turn, " +
    "call mcp__visualize__show_widget with title \"completion_card_body\", " +
    "loading_messages [\"Card wird geladen\"], widget_code = EXACTLY the block below (verbatim). " +
    "No text after it; reply nothing to the app's one \"no visible output\" nudge.\n" +
    (model.asks ? "This card draws no buttons: right after the widget a [card-question] note names ONE AskUserQuestion call with its actions; send exactly that, nothing else.\n" : "") +
    wrapUpLine(model) +
    "Stop/check background tasks before the render, no tool call after the widget. The widget REPLACES wrap_up's \"write your closing message now\" " +
    "(also in side sessions: the wrap_up recap already reaches the parent) — no closing message, no recap under it.\n" +
    (model.small
      ? "The card is the small one (setting card.size): the result stands in your own text before this widget, not in the card.\n"
      : "The answer to the user's question belongs in render_completion_card's `answer` field (#757) — drawn inside this widget; " +
        "prose before the widget can be collapsed by the app; no recap of the card.\n") +
    `Only if the call fails or the tool is missing (no retry): output \`### **✨✨✨ ${model.title || ""} ✨✨✨**\`.\n` +
    (widgetFile ? `Copy: ${widgetFile} — if the block below is cut off, Read it.\n` : "") +
    "----- widget_code -----\n" +
    html + "\n" +
    "----- end widget_code -----"
  );
}

/** The thread tool that draws a widget in a Claude Projects thread (hooks/lib/project-thread.js WIDGET_TOOL). */
export const THREAD_WIDGET_TOOL = "mcp__hearthbot__post_widget";

/**
 * The one-line `text` of the thread widget post: what previews, notifications and
 * the project chat show instead of the widget. Carries the ✨✨✨ marker, so the
 * hooks recognise the post as the card (post.flow.completion threadReplyLines).
 * '' without a title.
 */
export function threadCardWidgetText(model) {
  const title = String((model && model.title) || "").trim();
  if (!title) return "";
  const head = String((model && model.heading) || "").replace(/\*\*/g, "").trim();
  return `✨✨✨ ${title} ✨✨✨${head ? ` · ${head}` : ""}`;
}

/**
 * The card as a widget in a Claude Projects thread: the same CDN template the
 * Desktop draws, posted with `mcp__hearthbot__post_widget` (widget
 * `show_widget`). The thread's widget frame takes the host tokens the client
 * already uses (--text-primary, --text-secondary, --border, …) and loads scripts
 * from cdn.jsdelivr.net. Not gated on the Desktop app: a thread runs from any
 * entry point. '' for test-minimal or without a body.
 *
 * @returns {{ widgetCode: string, text: string }|null}
 */
export function threadCardWidget(model, repoUrl, env = process.env) {
  if (!model || model.variant === "test-minimal") return null;
  const widgetCode = cardWidgetTemplate(model, repoUrl, env);
  const text = threadCardWidgetText(model);
  return widgetCode && text ? { widgetCode, text } : null;
}

/**
 * A session id that is safe to join into a file name (AUD-010): only
 * `[A-Za-z0-9_-]{1,128}` — the harness UUID, "self", Desktop "local_<uuid>".
 * Anything else (a path separator, `..`, empty, a non-string) maps to
 * "unknown", so no caller-supplied id can steer a write out of tmpdir.
 *
 * @param {unknown} id
 * @returns {string}
 */
export function safeSessionId(id) {
  return typeof id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(id) ? id : "unknown";
}

/** Prefix of the per-session widget file (tmpdir). The Stop gate reads it as
 *  "a widget is owed this turn" and names it in its block reason (#451). */
export const WIDGET_FILE_PREFIX = "dotclaude-devops-card-widget";

/**
 * Save the widget_code (template, or the full HTML with `inline`) where the Stop gate and a recovering Claude can find
 * it (#451): `<dir>/dotclaude-devops-card-widget-<session>`. Same rule as
 * `cardWidgetInstruction` — '' (nothing written) outside the Desktop app, for
 * test-minimal, or without a body. Best effort: a failed write returns ''.
 *
 * @returns {string} the file path, or '' when nothing was written
 */
export function writeCardWidgetFile(model, repoUrl, sessionId, dir, env = process.env, { inline = false, minimal = false } = {}) {
  if (!isDesktopSession(env)) return "";
  if (!model || model.variant === "test-minimal") return "";
  const html = widgetCode(model, repoUrl, env, inline, minimal);
  if (!html) return "";
  const file = join(dir, `${WIDGET_FILE_PREFIX}-${safeSessionId(sessionId)}`);
  try {
    writeFileSync(file, html);
  } catch {
    return "";
  }
  return file.replace(/\\/g, "/");
}
