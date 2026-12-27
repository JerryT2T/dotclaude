# Concept templates, part 47 of 55: Template: analysis — styling CSS (Full + Lite)

## Styling (Full + Lite)

Everything is namespaced: tokens `--an-*`, classes `an-*`, and the authored
attributes only ever below `[data-analysis]`, so no rule can reach engine
chrome (gate P32 watches `<style>` blocks in rounds; this block is engine CSS
and keeps the same discipline). Dark is the default, `html[data-theme="light"]`
swaps the tokens. Status colours (green done, orange deviation, light-blue
issue) appear only in the rail, the closing and the tags; topic colours
(`--c`, assigned in JS) are strongly different per topic and never blue (that is
briefing / closing), never the note purple, never the concept variant colours,
never red, green or orange; analysis figures are
neutral / light blue.

```css
[data-analysis] {
  /* dimmed ground, off-white text (never pitch black: halation, eye strain) */
  --an-bg: #1c2128; --an-s1: #22272e; --an-s2: #2a313a; --an-s3: #353d48;
  --an-bd: rgba(205,217,229,.10); --an-bd2: rgba(205,217,229,.18);
  --an-tx: #e6edf3; --an-tx2: #cdd9e5; --an-mu: #a2abb6; --an-mu2: #8b949e;
  --an-ac: #2f81f7; --an-ac-soft: rgba(47,129,247,.14);
  --an-ok: #3fb950; --an-ok2: #7ee787; --an-warn: #d29922; --an-gold: #f2cc60;
  --an-li: #79c0ff; --an-li-soft: rgba(121,192,255,.1);
  --an-on-ac: #fff; --an-shadow: 0 12px 34px rgba(0,0,0,.35);
  --an-dur: 300ms;
  color: var(--an-tx); font-size: 14px; line-height: 1.5; text-align: left;
}
html[data-theme="light"] [data-analysis] {
  --an-bg: #ffffff; --an-s1: #f6f8fa; --an-s2: #eef1f5; --an-s3: #e1e6ec;
  --an-bd: rgba(31,35,40,.1); --an-bd2: rgba(31,35,40,.22);
  --an-tx: #1f2328; --an-tx2: #3d444d; --an-mu: #59636e; --an-mu2: #656d76;
  --an-ac: #0969da; --an-ac-soft: rgba(9,105,218,.1);
  --an-ok: #1a7f37; --an-ok2: #1a7f37; --an-warn: #9a6700; --an-gold: #9a6700;
  --an-li: #0969da; --an-li-soft: rgba(9,105,218,.08);
  --an-shadow: 0 10px 28px rgba(31,35,40,.14);
}
[data-analysis] *, [data-analysis] *::before, [data-analysis] *::after { box-sizing: border-box; }
[data-analysis] :where(p, h3, h4, ol, ul) { margin: 0; padding: 0; }
[data-analysis] :where(ol, ul) { list-style: none; }
[data-analysis] :where(button) { font: inherit; color: inherit; background: none; border: 0; padding: 0; margin: 0; cursor: pointer; text-align: inherit; line-height: inherit; }
[data-analysis] :where(button, [tabindex], input, textarea):focus-visible { outline: 2px solid var(--an-ac); outline-offset: 2px; }
[data-analysis] kbd { display: inline-flex; align-items: center; height: 21px; padding: 0 6px; border-radius: 5px; background: var(--an-s3); font: 600 11.5px ui-monospace, Consolas, monospace; color: var(--an-tx); }

/* ---------- chat flow: ONE centred column (max 780 px), every stage a vertical message flow ---------- */
[data-analysis] { --c: #79c0ff; --an-b1: #58a6ff; --an-b2: #79c0ff; --an-b3: #a5d6ff; --an-b4: #388bfd; }
.an-enh { box-sizing: border-box; position: relative; display: flex; flex-direction: column; max-width: 780px; margin: 0 auto; padding: 40px 24px 36px; }
.an-enh > * { flex: 0 0 auto; }
/* a live Full analysis gives the chat the height: no subtitle, the title up top */
/* the top band stays free on every analysis page, active round or not: the fixed bars (frozen, persist warning) live there */
.concept-content:has(section[data-analysis]) { padding-top: 60px; }
html:has(section[data-analysis]) { scroll-padding-top: 60px; }
.concept-content:has(section[data-analysis="full"][data-active]) > header .subtitle { display: none; }
.concept-content:has(section[data-analysis="full"][data-active]) > header h1 { margin: 0.25rem 0 0.25rem; }
.an-enh:not(.an-lite) { overflow: hidden; padding-bottom: 28px; }
.an-chat { position: relative; flex: 1 1 auto; min-height: 0; overflow-x: hidden; overflow-y: auto; overscroll-behavior: contain; scrollbar-gutter: stable both-edges; display: flex; flex-direction: column; padding-inline: 8px; padding-bottom: 28px; scroll-padding-bottom: 28px; }
.an-chat > *, .an-chat .an-stage { flex: 0 0 auto; }   /* a stage inside a display:contents topic is a flex item too: it must never shrink below its content */
/* the floating status pill (.jr-toast: caption + 42 px pill, 14 px above the composer) and the frozen bar cover the foot of the chat:
   while one is shown, the chat keeps that much extra room below its last row, so the last buttons scroll clear of it */
.an-chat { --an-clear: 28px; }
body:has(.jr-toast:not([hidden])) .an-chat, body:has(.frozen-bar:not([hidden])) .an-chat { --an-clear: 100px; }
body:has(.an-strip:not([hidden])) .an-chat, body:has(.draft-offline-strip:not([hidden])) .an-chat { --an-clear: 100px; }
body:has(.draft-offline-strip:not([hidden])):has(.jr-toast:not([hidden])) .an-chat { --an-clear: 144px; }
.an-chat { padding-bottom: var(--an-clear); scroll-padding-bottom: var(--an-clear); }
.an-chat > .an-foot-brief { margin-top: auto; }
.an-enh:not([data-an-stage="brief"]):not(.an-lite) { padding-top: 12px; }
/* a design view runs edge to edge under the fixed variant bar: every stage keeps the chrome's top reserve, not only the briefing */
section[data-view].an-enh:not(.an-lite) { padding-top: var(--chrome-safe-top, 5.75rem); }
.an-enh [data-topic] { display: contents; }
.an-enh .an-off { display: none !important; }
.an-enh [data-alevel], .an-stores { display: none; }
.an-stage { min-width: 0; outline: none; }
/* a stage is focused by the engine (keys work on it); it is no control: no focus frame (clipped by the chat it read as a stray blue line) */
[data-analysis] .an-stage:focus-visible { outline: none; }
.an-lite { max-width: 860px; margin: 20px auto 74px; border-radius: 18px; background: linear-gradient(180deg, var(--an-s1), var(--an-bg)); border: 1px solid var(--an-bd2); box-shadow: var(--an-shadow); padding: 4px 22px 28px; }
/* design view kind `analysis`: the view itself is the (scrolling) Lite card */
section[data-view][data-view-kind="analysis"] { overflow-y: auto; }
section[data-view].an-lite { max-width: none; margin: 0; border: 0; border-radius: 0; background: none; box-shadow: none; padding-left: max(2rem, calc((100% - 860px) / 2)); padding-right: max(2rem, calc((100% - 860px) / 2)); }
.an-enh[hidden], [data-analysis] [hidden] { display: none !important; }
/* the hidden storage target of the composer (the stage's data-comment note) */
.an-vh { position: absolute; width: 1px; height: 1px; margin: 0; padding: 0; border: 0; opacity: 0; overflow: hidden; clip-path: inset(50%); pointer-events: none; }
.an-att { margin-top: 6px; }
.an-att .attach-btn { display: none; }
/* the composer's floating strip shows a question's attachments; the engine's own bar stays out of sight */
.an-att .attach-thumbs { display: none; }

/* ---------- messages: devops avatar left, only the CURRENT message glows ---------- */
.an-msg { display: grid; grid-template-columns: 30px minmax(0, 1fr); gap: 12px; margin-top: 16px; transition: opacity .18s ease; }
.an-av { width: 30px; height: 30px; border-radius: 50%; display: grid; place-items: center; color: #0d1117; background: linear-gradient(135deg, var(--an-b2), var(--an-b4)); }
.an-av svg { width: 18px; height: 18px; }
.an-m-q .an-av { box-shadow: 0 0 14px rgba(121,192,255,.65), 0 0 2px rgba(121,192,255,.9); }
.an-bub { min-width: 0; padding: 14px 18px; border-radius: 4px 18px 18px 18px; background: var(--an-s1); cursor: default; }
.an-edge { border-left: 3px solid var(--c); }
.an-meta { margin-bottom: 6px; font-size: 11.5px; font-weight: 700; letter-spacing: .08em; text-transform: uppercase; color: var(--c); }
/* the topic colours are pastel: on a white ground as text they need the darker mix (>= 4.5:1) */
html[data-theme="light"] :is(.an-meta, .an-tqi > b) { color: color-mix(in srgb, var(--c) 42%, #1f2328); }
.an-dip { opacity: 0; }
.an-pane { min-width: 0; }
/* history: a question already answered stays in the chat above (finding + question), its answer block and foot give
   way to the user's own right-aligned message; scrolling back is always possible */
.an-stage:not(.an-past) > .an-m-me { display: none; }
.an-past > .an-m-a { display: none; }
.an-past > .an-m-q .an-av { box-shadow: none; }
.an-m-me { display: flex; justify-content: flex-end; margin-top: 12px; }
.an-m-me[hidden] { display: none; }
.an-m-list { flex-direction: column; align-items: flex-end; gap: 8px; }
/* inline edit of an earlier message: the bubble itself is the field */
.an-ied-on .an-note-acts { display: none; }
.an-ied-on { padding-right: 16px; }
.an-ied { display: inline-block; min-width: 140px; max-width: 100%; outline: 2px solid var(--an-ac); outline-offset: 3px; border-radius: 4px; caret-color: var(--an-tx); white-space: pre-wrap; overflow-wrap: anywhere; }

.an-bub-me { max-width: 78%; padding: 10px 16px; border-radius: 18px 18px 4px 18px; background: color-mix(in srgb, var(--an-ac) 30%, var(--an-s2)); color: var(--an-tx); font-size: 14px; line-height: 1.45; white-space: pre-wrap; overflow-wrap: anywhere; }
.an-past > .an-m-me:not([hidden]) { animation: an-in .5s cubic-bezier(.22,.8,.24,1) both; }
.an-pane:not([hidden]) { animation: an-fade .32s ease-out both; }
.an-pane > * + * { margin-top: 12px; }
[data-analysis] [data-applies] { margin: 0 0 6px; font-size: 12.5px; color: var(--an-mu2); }
[data-analysis] [data-situation] { font-size: 16px; line-height: 1.5; color: var(--an-tx); }
[data-analysis] [data-context] { font-size: 13px; line-height: 1.5; color: var(--an-mu); }
.an-tabs { display: inline-flex; gap: 4px; padding: 4px; margin-bottom: 12px; border-radius: 14px; background: rgba(0,0,0,.3); }
.an-tab { display: inline-flex; align-items: center; gap: 8px; padding: 7px 14px; border-radius: 10px; font-size: 14px; font-weight: 650; color: var(--an-mu); }
.an-tab > i { font-style: normal; font-size: 20px; line-height: 1; }
.an-tab:hover { color: var(--an-tx); }
.an-tab.an-on { background: var(--an-s3); color: var(--an-tx); }
/* the question: a calm minimum height (question + one "Davon hängt ab" line) that
   GROWS with its text — never clips. Authoring keeps it at two lines + one (gate A10). */
.an-qb { min-height: 92px; display: flex; flex-direction: column; justify-content: center; }
[data-analysis] [data-question] { margin: 0; font-size: 21px; font-weight: 700; letter-spacing: -.015em; line-height: 1.25; color: var(--an-tx); }
[data-analysis] [data-stakes] { margin-top: 4px; font-size: 13.5px; line-height: 1.4; color: var(--an-mu); overflow-wrap: anywhere; }
[data-analysis] [data-stakes] .an-k-l { color: var(--an-tx2); font-weight: 650; }
/* the answer block: a raised surface, capped so it never pushes the question out of view */
.an-m-a { margin: 16px 0 0 42px; transition: opacity .18s ease; }
.an-ans { padding: 8px; border-radius: 4px 18px 18px 18px; background: linear-gradient(180deg, #1c2230, #181c24); border: 1px solid rgba(121,192,255,.40); box-shadow: 0 14px 40px rgba(0,0,0,.5), inset 0 1px 0 rgba(255,255,255,.06); }
html[data-theme="light"] .an-ans { background: linear-gradient(180deg, #f3f8ff, #e9f1fb); box-shadow: 0 10px 28px rgba(31,35,40,.14); }
.an-kind { padding: 4px 10px 8px; font-size: 11px; font-weight: 700; letter-spacing: .08em; text-transform: uppercase; color: var(--an-b3); }
html[data-theme="light"] .an-kind { color: var(--an-ac); }
.an-zone { display: flex; flex-direction: column; gap: 6px; }
[data-analysis] [data-options] { display: block; }
[data-analysis] [data-opt] { position: relative; display: grid; grid-template-columns: 22px minmax(0, 1.1fr) minmax(0, 1fr); grid-template-rows: auto auto; column-gap: 14px; align-items: center; padding: 12px 14px; border-radius: 12px; cursor: pointer; transition: background .15s; }
[data-analysis] [data-opt] + [data-opt] { margin-top: 4px; }
[data-analysis] [data-opt]::before { content: ""; grid-column: 1; grid-row: 1 / span 2; width: 18px; height: 18px; border-radius: 50%; border: 2px solid var(--an-mu2); }
[data-analysis] [data-opt].an-cb::before { border-radius: 5px; }
[data-analysis] [data-opt]:hover { background: rgba(255,255,255,.04); }
[data-analysis] [data-opt].is-on { background: linear-gradient(90deg, rgba(88,166,255,.20), rgba(88,166,255,.06)); box-shadow: inset 0 0 0 1px rgba(121,192,255,.55); }
[data-analysis] [data-opt].is-on::before { border-color: var(--an-b2); background: radial-gradient(circle, var(--an-b2) 0 4px, transparent 5px); }
[data-analysis] [data-opt].an-cb.is-on::before { background: var(--an-b2); box-shadow: inset 0 0 0 3px #1c2230; }
[data-analysis] [data-opt]:focus-within { outline: 2px solid var(--an-ac); outline-offset: 1px; }
[data-analysis] [data-opt] > input[type=radio], [data-analysis] [data-opt] > input[type=checkbox] { position: absolute; inset: 0; width: 100%; height: 100%; margin: 0; opacity: 0; cursor: pointer; }
[data-analysis] [data-opt-label] { grid-column: 2; grid-row: 1; font-weight: 650; color: var(--an-tx); }
[data-analysis] [data-opt-consequence] { grid-column: 2; grid-row: 2; font-size: 12.5px; color: var(--an-tx2); }
[data-analysis] [data-opt-preview] { grid-column: 3; grid-row: 1 / span 2; font-size: 12.5px; color: var(--an-mu); }
[data-analysis] [data-opt-preview] .an-k-l { color: var(--an-tx2); font-weight: 600; }
.an-badge { position: relative; z-index: 1; display: inline-block; margin-left: 8px; padding: 0 8px; border-radius: 999px; font-size: 10.5px; font-weight: 700; line-height: 18px; vertical-align: 2px; background: linear-gradient(120deg, var(--an-b2), var(--an-b3)); color: #0d1117; white-space: nowrap; }
[data-analysis] [data-opt][data-opt="alt"] { min-height: 0; }
/* no "So sähe das aus" column: label + consequence take the whole row (no empty third column) */
[data-analysis] [data-opt]:not(:has([data-opt-preview])) { grid-template-columns: 22px minmax(0, 1fr); }
/* yes / no / other as three fields */
[data-analysis] [data-decision-mode="yesnoalt"] [data-options] { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; padding: 4px; }
[data-analysis] [data-decision-mode="yesnoalt"] [data-opt] { display: block; margin: 0; padding: 16px; text-align: center; background: var(--an-s1); }
[data-analysis] [data-decision-mode="yesnoalt"] [data-opt]::before { display: none; }
[data-analysis] [data-decision-mode="yesnoalt"] [data-opt-label] { display: block; font-size: 17px; }
[data-analysis] [data-decision-mode="yesnoalt"] [data-opt].is-on { background: linear-gradient(180deg, rgba(88,166,255,.22), rgba(88,166,255,.06)); }
/* Inline text row of one option ("Anders:" …): ONE writing line, no frame. The page-wide `html :is(…)` field rule
   out-ranks `[data-analysis] input[type=text]`, so the input and its focus ring are reset here with more weight;
   the line itself shows focus and dictation (the bottom padding takes the second pixel, the height stays 40px). */
.an-inl { display: none; align-items: center; gap: 8px; height: 40px; margin: 4px 4px 0; padding: 0 2px 1px; border: 0; border-bottom: 1px solid var(--an-bd2); border-radius: 0; }
.an-inl.an-show { display: flex; }
.an-inl:focus-within, .an-inl:has(.voice-field-listening) { padding-bottom: 0; border-bottom: 2px solid var(--an-ac); }
.an-inl > span { font-size: 12.5px; color: var(--an-mu); white-space: nowrap; }
html [data-analysis] .an-inl input[type=text]:not(.map-state):is(*, :focus, :focus-visible) { padding: 0; border: 0; border-radius: 0; background: none; box-shadow: none; outline: none; }
.an-inl .voice-btn { flex: none; margin: 0; }
.an-inl .voice-btn:not(.is-listening) { min-width: 28px; width: 28px; height: 28px; padding: 0; border: 0; background: none; color: var(--an-mu2); }
.an-inl .voice-btn:not(.is-listening):hover { color: var(--an-tx); }
/* "Keine passt?": a quiet text link under the rows; on, the rows step back */
.an-none { align-self: flex-start; margin: 8px 14px 6px; padding: 2px 4px; border-radius: 6px; font-size: 12.5px; color: var(--an-tx2); text-decoration: underline; text-decoration-color: var(--an-mu2); text-underline-offset: 3px; }
.an-none:hover, .an-none:focus-visible { color: var(--an-tx); }
.an-none[aria-pressed="true"] { color: var(--an-li); text-decoration: none; }
.an-is-none [data-options] { opacity: .55; }
/* foot of a question: the issue link left, Zurück / Weiter right */
.an-foot { padding-top: 14px; display: flex; align-items: center; gap: 10px 12px; flex-wrap: wrap; }
.an-quiet { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; flex: 1 1 220px; min-width: 0; }
.an-link { display: inline-flex; align-items: center; gap: 6px; height: 30px; padding: 0 8px; border-radius: 7px; font-size: 12.5px; color: var(--an-mu2); white-space: nowrap; }
.an-link:hover { color: var(--an-tx2); background: var(--an-s1); }
.an-link[aria-pressed="true"] { color: var(--an-li); }
.an-go { margin-left: auto; display: flex; align-items: center; gap: 8px; }

/* ---------- first visit: the messages enter one after another (paced by reading time, dwellMs) with a "read me" glow ----------
   The engine reveals them itself (enterSeq): a message that has not entered yet is
   display:none (.an-wait), so it never reserves an empty area the chat could scroll to,
   and the chat glides down only as far as the message that just entered (glide). */
.an-wait { display: none !important; }
/* a message is still held back: dots at the bubbles' left edge, kept in view while the message above is long */
.an-typing { position: sticky; bottom: 6px; display: flex; gap: 5px; width: max-content; margin: 16px 0 0 42px; padding: 10px 14px; border-radius: 4px 14px 14px 14px; background: var(--an-s1); cursor: pointer; }
.an-typing > i { width: 7px; height: 7px; border-radius: 50%; background: var(--an-b2); animation: an-typing 1.2s ease-in-out infinite; }
.an-typing > i:nth-child(2) { animation-delay: .16s; }
.an-typing > i:nth-child(3) { animation-delay: .32s; }
@keyframes an-typing { 0%, 60%, 100% { opacity: .3; transform: none; } 30% { opacity: 1; transform: translateY(-3px); } }
@media (prefers-reduced-motion: reduce) { .an-typing > i { animation: none; opacity: .7; } }
.an-enter { animation: an-in 1.35s cubic-bezier(.22,.8,.24,1) both; }
.an-enter > .an-bub, .an-enter > .an-ans { animation: an-read 3.6s ease-out both; }
.an-pulse { animation: an-pulse 1.1s ease-in-out 1; }
.an-bub .an-bar-t > i { background: linear-gradient(90deg, color-mix(in srgb, var(--c) 70%, transparent), var(--c)); }
.an-bub .an-bars.an-hl > div:not(.an-on) .an-bar-t > i { background: color-mix(in srgb, var(--c) 30%, transparent); }

/* ---------- peek: the next stage below ("Als Nächstes"); the way back is the rail and Zurück ---------- */
.an-peek { font-size: 12.5px; color: var(--an-mu2); padding: 4px 0; cursor: pointer; }
.an-peek[hidden] { display: none; }
.an-peek-dn { margin-top: 18px; padding: 8px 12px; text-align: center; border-radius: 8px; position: relative; z-index: 1; }
.an-peek-dn:hover { background: var(--an-s1); color: var(--an-tx2); }
.an-peek b { color: var(--an-mu); font-weight: 600; }

/* ---------- right rail: dots on a hairline, fixed 24 px rows, between the ☰ and the 💬 FAB ----------
   A group (briefing | each topic with its questions | closing) starts with a 16 px lead-in
   that belongs to its first item (padding, still clickable): visible air, no dead pixels. */
.an-rail { display: flex; flex-direction: column; padding: 24px 0; position: fixed; right: 22px; top: 96px; bottom: 96px; width: 28px; z-index: 5; overflow-y: auto; scrollbar-width: none; background: linear-gradient(180deg, rgba(121,192,255,.35), rgba(255,255,255,.18) 50%, rgba(121,192,255,.35)) no-repeat right 4px top / 1px 100%; background-attachment: local; -webkit-mask-image: linear-gradient(180deg, transparent, #000 24px, #000 calc(100% - 24px), transparent); mask-image: linear-gradient(180deg, transparent, #000 24px, #000 calc(100% - 24px), transparent); }
.an-rail::-webkit-scrollbar { display: none; }
.an-ans-hint { margin: -4px 4px 10px; font-size: 12.5px; color: var(--an-mu); }
.an-rail > .an-ri:first-child { margin-top: auto; }
.an-rail > .an-ri:last-child { margin-bottom: auto; }
.an-rail:hover, .an-rail:focus-within { width: 260px; max-width: calc(100vw - 44px); }
.an-ri { display: flex; align-items: center; justify-content: flex-end; gap: 10px; width: 100%; height: 24px; flex: none; font-size: 11px; line-height: 24px; color: transparent; white-space: nowrap; cursor: pointer; transition: font-size .18s cubic-bezier(.2,.7,.2,1), color .18s ease; }
@media (prefers-reduced-motion: reduce) { .an-ri { transition: none; } }
.an-ri.an-ri-gs { height: 40px; padding-top: 16px; }
/* A long title is cut at its END with "…" (the full title is the app tooltip, data-tip); never clipped on the left: the label shrinks, the dot keeps its place. */
.an-ri > span { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; text-align: left; }
.an-ri > b { flex: none; }
.an-ri > i { width: 4px; height: 4px; margin-right: 2.5px; border-radius: 50%; flex: none; background: var(--dc); box-shadow: 0 0 6px var(--dc); }
.an-ri-topic > i { width: 8px; height: 8px; margin-right: .5px; }
.an-ri-edge > i { width: 7px; height: 7px; margin-right: 1px; }
.an-ri.an-done > i { opacity: .55; }
.an-ri.an-here > i { width: 9px; height: 9px; margin-right: 0; opacity: 1; box-shadow: 0 0 0 2px var(--an-bg), 0 0 0 4px var(--dc), 0 0 12px var(--dc); }
.an-ri > b { margin-right: 5px; font-size: 10px; font-weight: 800; letter-spacing: .06em; text-transform: uppercase; }
.an-rail:hover .an-ri-topic, .an-rail:hover .an-ri-edge { color: var(--an-mu); }
/* expanded: the open row is a filled pill in its colour with a bold name and an edge bar, unmistakable among the others */
.an-rail:hover .an-ri.an-here, .an-rail:focus-within .an-ri.an-here { padding-left: 12px; border-radius: 12px 0 0 12px; background: color-mix(in srgb, var(--dc) 24%, transparent); box-shadow: inset -3px 0 0 var(--dc); color: var(--an-tx); font-size: 13px; font-weight: 750; }
/* collapsed: "you are here" as a tag in the row's colour with its short name, pointing at the dot. A fixed element beside the
   rail (the rail clips and masks its own content), placed by JS level with the open row; the expanded rail names the row itself. */
.an-here-tag { position: fixed; right: 40px; z-index: 5; display: flex; align-items: center; max-width: clamp(72px, calc((100vw - 780px) / 2 - 44px), 168px); height: 24px; padding: 0 9px; transform: translateY(-50%); border-radius: 7px; background: var(--dc, var(--an-b2)); color: #0d1117; font-size: 11.5px; font-weight: 750; line-height: 24px; white-space: nowrap; cursor: pointer; box-shadow: 0 2px 10px rgba(0,0,0,.3); transition: opacity .15s ease; }
/* The tag is part of the rail's hit area: it sticks out left of the 28 px rail, so hovering any part of it opens the rail
   (the expanded rail then covers the tag and keeps itself open); a click focuses the open row (JS), for touch too. */
[data-analysis]:has(> .an-here-tag:hover) > .an-rail { width: 260px; }
[data-analysis]:has(> .an-here-tag:hover) > .an-rail { max-width: calc(100vw - 44px); }
.an-here-tag[hidden] { display: none; }
.an-here-tag > span { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.an-here-tag::after { content: ""; position: absolute; left: 100%; top: 50%; margin-top: -6px; border-style: solid; border-width: 6px 0 6px 7px; border-color: transparent transparent transparent var(--dc, var(--an-b2)); }
[data-analysis]:has(> .an-rail:hover) > .an-here-tag, [data-analysis]:has(> .an-rail:focus-within) > .an-here-tag { opacity: 0; }
@media (prefers-reduced-motion: reduce) { .an-here-tag { transition: none; } }
.an-ri:hover { font-size: 14px; color: var(--an-tx); font-weight: 700; }
.an-ri:has(+ .an-ri:hover), .an-ri:hover + .an-ri { font-size: 12.5px; color: var(--an-tx2); }
.an-ri:has(+ .an-ri + .an-ri:hover), .an-ri:hover + .an-ri + .an-ri { font-size: 11.5px; color: var(--an-mu); }

/* ---------- persistent composer: THE note field (sticky, clear of the concept chrome) ---------- */
.an-comp { position: relative; flex: none; z-index: 6; margin-top: 10px !important; display: grid; grid-template-columns: minmax(0, 1fr) auto auto; gap: 8px; align-items: center; margin-top: 28px; padding: 8px 8px 8px 16px; border-radius: 18px; background: var(--an-s2); border: 1px solid var(--an-bd2); box-shadow: 0 -14px 34px color-mix(in srgb, var(--an-bg) 95%, transparent); }
.an-comp.an-glow { animation: an-comp-glow 1.8s ease-out 1; }
.an-comp.an-drag { outline: 2px dashed var(--an-ac); outline-offset: -3px; }
/* attachments: thumbnails floating over the chat, right above the field, left to right (wrapping upwards) */
.an-strip { position: absolute; left: 0; right: 0; bottom: calc(100% + 8px); z-index: 2; display: flex; flex-wrap: wrap; align-content: flex-end; gap: 8px; padding: 0 4px; pointer-events: none; }
.an-strip[hidden] { display: none; }
/* The hotkey tip card has its own bottom-left home (templates-design-hotkeys.md § Nudges): no lift here. */
body:has(.an-strip:not([hidden])) .jr-toast, body:has(.an-strip:not([hidden])) .frozen-bar { bottom: calc(var(--an-comp-top, 1.25rem) + 78px); }
.an-strip > * { pointer-events: auto; }
.an-att-i { position: relative; flex: none; height: 56px; border-radius: 10px; border: 1px solid var(--an-bd2); background: var(--an-s2); box-shadow: 0 6px 18px rgba(0,0,0,.35); overflow: hidden; }
html[data-theme="light"] .an-att-i { box-shadow: 0 6px 18px rgba(31,35,40,.18); }
.an-att-i[data-error="true"] { border-color: var(--an-warn); }
.an-att-t { appearance: none; display: block; width: 56px; height: 100%; padding: 0; margin: 0; border: 0; background: none; cursor: zoom-in; }
.an-att-t img { display: block; width: 100%; height: 100%; object-fit: cover; }
.an-att-t:focus-visible, .an-att-x:focus-visible, .an-att-r:focus-visible, .an-lb-x:focus-visible { outline: 2px solid var(--an-ac); outline-offset: -2px; }
.an-att-file { display: flex; align-items: center; gap: 6px; width: auto; max-width: 150px; padding: 0 28px 0 10px; font-size: 12.5px; color: var(--an-tx); cursor: default; }
.an-att-n { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.an-att-p { position: absolute; left: 0; bottom: 0; height: 3px; background: var(--an-b2); transition: width .2s; }
.an-att-x, .an-att-r { position: absolute; top: 3px; display: grid; place-items: center; width: 20px; height: 20px; padding: 0; border: 0; border-radius: 50%; background: rgba(0,0,0,.62); color: #fff; font-size: 13px; line-height: 1; cursor: pointer; }
.an-att-x { right: 3px; }
.an-att-r { right: 26px; }
.an-att-x:hover, .an-att-r:hover { background: rgba(0,0,0,.85); }
.an-att-msg { flex: 1 1 100%; display: flex; align-items: center; gap: 10px; max-width: 100%; box-sizing: border-box; padding: 6px 6px 6px 12px; border-radius: 10px; border: 1px solid var(--an-warn); background: var(--an-s2); color: var(--an-tx); font-size: 12.5px; line-height: 1.4; }
.an-att-msg-t { flex: 1; min-width: 0; }
.an-att-msg-r { flex: none; padding: 4px 10px; border: 1px solid var(--an-bd2); border-radius: 8px; background: var(--an-s3); color: var(--an-tx); font: inherit; font-weight: 600; cursor: pointer; }
.an-att-msg-r:hover:not(:disabled) { border-color: var(--an-ac); } .an-att-msg-r:disabled { opacity: .55; cursor: default; }
.an-att-msg-r:focus-visible { outline: 2px solid var(--an-ac); outline-offset: 1px; }
@media (pointer: coarse) { .an-att-x, .an-att-r { width: 28px; height: 28px; font-size: 16px; } .an-att-r { right: 34px; } }
/* attachments sent with a message: in its bubble, under the text */
.an-note-att { display: flex; flex-wrap: wrap; gap: 8px; white-space: normal; }
.an-note-m > .an-note-att:not(:first-child) { margin-top: 8px; }
.an-note-att .an-att-i { box-shadow: none; }
.an-att-msg { padding: 6px 10px; border-radius: 8px; background: var(--an-s2); border: 1px solid var(--an-bd2); color: var(--an-tx2); font-size: 12.5px; }
.an-lb { position: fixed; inset: 0; z-index: 60; display: grid; place-items: center; padding: 24px; background: rgba(1,4,9,.78); }
.an-lb > img { max-width: min(96vw, 1100px); max-height: 88vh; object-fit: contain; border-radius: 10px; background: var(--an-s1); box-shadow: 0 20px 60px rgba(0,0,0,.6); }
.an-lb-x { position: absolute; top: 16px; right: 16px; display: grid; place-items: center; width: 40px; height: 40px; padding: 0; border: 0; border-radius: 50%; background: rgba(255,255,255,.16); color: #fff; font-size: 24px; line-height: 1; cursor: pointer; }
.an-lb-x:hover { background: rgba(255,255,255,.28); }
.an-comp:has(.an-comp-ed:focus) { border-color: var(--an-ac); }
.an-comp-ed { min-height: 22px; max-height: 66px; overflow-y: auto; font-size: 14px; line-height: 22px; color: var(--an-tx); white-space: pre-wrap; overflow-wrap: anywhere; outline: none; caret-color: var(--an-tx); }
.an-comp-ed[data-empty="1"]::before { content: attr(data-ph); float: left; width: 100%; margin-right: -100%; color: var(--an-mu2); pointer-events: none; }
.an-comp-ed[contenteditable="false"] { cursor: default; }
.an-comp-b { width: 36px; height: 36px; border-radius: 10px; display: grid; place-items: center; background: var(--an-s3); color: var(--an-tx2); font-size: 16px; }
.an-comp-b:disabled { opacity: .4; cursor: default; }
.an-comp-b[hidden] { display: none; }
.an-send { background: var(--an-b1); color: #0d1117; }
.an-send svg { width: 22px; height: 22px; fill: currentColor; }
.an-send:hover:not(:disabled) { filter: brightness(1.1); }
.an-sent .an-send { animation: an-fade .4s ease-out 1; }
/* sent notes: chat messages right before the Weiter row. Pen and x lie over the message on hover, so a short note needs no room for them */
.an-notes { display: flex; flex-direction: column; align-items: flex-end; gap: 8px; margin-top: 14px; }
.an-notes[hidden] { display: none; }
.an-note-m { position: relative; white-space: pre-wrap; overflow-wrap: anywhere; }
.an-note-acts { position: absolute; top: 50%; right: 6px; display: flex; gap: 12px; opacity: 0; pointer-events: none; transform: translateY(-50%); transition: opacity .12s ease; }
.an-note-m:hover .an-note-acts, .an-note-m:focus-within .an-note-acts { opacity: 1; pointer-events: auto; }
.an-note-b { display: grid; place-items: center; width: 36px; height: 36px; padding: 0; border: 1px solid var(--an-bd2); border-radius: 50%; background: var(--an-s2); color: var(--an-tx); cursor: pointer; }
.an-note-b svg { width: 18px; height: 18px; fill: currentColor; }
.an-note-b:hover, .an-note-b:focus-visible { background: var(--an-s1); border-color: var(--an-b2); }
@media (hover: none) { .an-note-m { padding-right: 104px; } .an-note-acts { opacity: 1; pointer-events: auto; } }
```

