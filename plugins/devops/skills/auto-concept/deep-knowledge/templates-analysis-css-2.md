# Concept templates, part 48 of 55: Template: analysis — styling CSS (Full + Lite) (continued 2)

```css
/* ---------- briefing + closing: the cool blue of devops concepts, no type colour of their own ---------- */
.an-brief { position: relative; display: flex; flex-direction: column; align-items: center; min-width: 0; padding-top: 24px; text-align: center; }
/* the glow stays inside the column: wider than the chat it was the horizontal scrollbar */
.an-brief::before { content: ""; position: absolute; inset: -40px 0 auto; height: 500px; background: radial-gradient(ellipse closest-side at 50% 42%, rgba(88,166,255,.2), rgba(165,214,255,.07) 55%, transparent); -webkit-mask-image: linear-gradient(180deg, transparent, #000 30%, #000 60%, transparent); mask-image: linear-gradient(180deg, transparent, #000 30%, #000 60%, transparent); pointer-events: none; z-index: 0; }
.an-brief > * { position: relative; z-index: 1; }
.an-brief > .iteration-intro, .an-brief > .an-conn { display: none; }
.an-eyebrow { order: 1; font-size: 12px; letter-spacing: .14em; text-transform: uppercase; color: var(--an-tx2); }
[data-analysis] [data-briefing-potential], .an-big { order: 2; margin: 14px 0 4px; font-size: 22px; font-weight: 600; letter-spacing: 0; color: var(--an-tx2); }
[data-analysis] [data-briefing-potential] .an-kpi { display: inline-flex; align-items: baseline; justify-content: center; gap: 8px; }
[data-analysis] [data-briefing-potential] .an-kpi-v, .an-big { font-size: 88px; font-weight: 800; letter-spacing: -.045em; line-height: 1; background: linear-gradient(120deg, #d6ebff, var(--an-b2) 45%, var(--an-b4)); -webkit-background-clip: text; background-clip: text; color: transparent; }
[data-analysis] [data-briefing-potential] .an-kpi-u { font-size: 22px; font-weight: 600; color: var(--an-tx2); }
[data-analysis] [data-briefing-potential] .an-kpi-l { display: none; }
.an-big > small { font-size: 22px; letter-spacing: 0; font-weight: 600; -webkit-text-fill-color: var(--an-mu); }
[data-analysis] [data-briefing-what], .an-claim { order: 3; max-width: 600px; margin: 8px auto 0; font-size: 17px; font-weight: 400; letter-spacing: 0; line-height: 1.5; color: var(--an-tx2); }
/* the why line stays in the markup for the gate (A1) and for readers of the source, but the briefing hero shows only the claim (#1369) */
[data-analysis] [data-briefing-why] { display: none; }
.an-chips { order: 5; display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 12px; width: 100%; margin-top: 28px; text-align: left; }
/* a note sent on the briefing sits after the topic cards (every other child carries an order; an unordered box would jump to the top, above the eyebrow) */
.an-brief > .an-notes { order: 6; align-self: stretch; margin-top: 28px; }
[data-analysis] [data-briefing-topic] { display: flex; flex-direction: column; gap: 4px; padding: 14px 16px; border-radius: 14px; background: var(--an-s1); border-top: 3px solid var(--bc, var(--an-b2)); font-size: 18px; font-weight: 700; color: var(--an-tx); cursor: pointer; text-decoration: none; transition: background .15s; }
[data-analysis] [data-briefing-topic]:hover { background: var(--an-s2); }
[data-analysis] [data-briefing-topic] em { font-style: normal; font-size: 13px; font-weight: 500; color: var(--an-tx2); }
.an-foot-brief { display: grid; grid-template-columns: 1fr auto 1fr; gap: 16px; align-items: center; justify-items: center; padding-top: 28px; }
.an-enh:not([data-an-stage="brief"]) .an-foot-brief { display: none; }
.an-foot-brief .an-go { margin: 0; }
.an-cta-s { font-size: 13px; color: var(--an-tx2); }
.an-cta-s:first-child { justify-self: end; }
.an-cta-s:last-child { justify-self: start; }
.an-first.an-brief > * { animation: an-in 1s cubic-bezier(.22,.8,.24,1) both; }
.an-first.an-brief > [data-briefing-potential] { animation-delay: .7s; }
.an-first.an-brief > [data-briefing-what] { animation-delay: 1.6s; }
.an-first.an-brief > .an-chips { animation-delay: 2.9s; }
.an-first.an-brief > .an-eyebrow { animation-delay: 0s; }
/* closing: a devops message (an "Abschluss" meta line like every question's) introduces the list */
.an-close { min-width: 0; }
.an-close-t { font-size: 16px; line-height: 1.5; color: var(--an-tx); }
.an-close-body { margin: 12px 0 0 42px; }
.an-sig { width: 100%; padding: 6px 16px; border-radius: 16px; background: var(--an-s1); text-align: left; }
.an-sigrow { display: grid; grid-template-columns: 8px minmax(0, 1fr) auto; gap: 14px; align-items: center; padding: 12px 0; border-bottom: 1px solid var(--an-bd); font-size: 14px; }
.an-sigrow:last-child { border-bottom: 0; }
.an-sigrow > i { width: 8px; height: 26px; border-radius: 4px; background: var(--tc); }
.an-sig-n b, .an-sig-n small { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.an-sig-n small { font-size: 12.5px; color: var(--an-mu); }
.an-sig-n small.an-sig-note { margin-top: 3px; overflow: visible; text-overflow: clip; white-space: pre-wrap; overflow-wrap: anywhere; color: var(--an-tx2); }
.an-mini-note { margin-top: 4px; white-space: pre-wrap; overflow-wrap: anywhere; color: var(--an-tx2); }
.an-tg { padding: 3px 11px; border-radius: 8px; font-size: 12.5px; font-weight: 700; background: var(--an-s2); color: var(--an-mu); box-shadow: inset 0 0 0 1px var(--an-bd2); }
.an-tg[aria-pressed="true"] { background: rgba(121,192,255,.16); color: var(--an-b3); box-shadow: inset 0 0 0 1px rgba(121,192,255,.35); }
html[data-theme="light"] .an-tg[aria-pressed="true"] { color: var(--an-ac); }
.an-close .an-foot { padding-top: 18px; }
.an-close .an-go { flex-wrap: wrap; justify-content: flex-end; }
.an-close-body > .an-link { margin-top: 10px; }
.an-sig-n { min-width: 0; text-align: left; }

/* ---------- topic page: the topic's colour, never blue ---------- */
.an-intro { margin-top: 10px; }
.an-topic { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 300px); gap: 24px; align-items: center; padding: 30px 30px 26px; border-radius: 22px; background: radial-gradient(ellipse at 15% 0%, color-mix(in srgb, var(--c) 26%, transparent), transparent 60%), var(--an-s1); border: 1px solid color-mix(in srgb, var(--c) 30%, transparent); cursor: default; }
.an-first .an-topic { animation: an-in .9s cubic-bezier(.22,.8,.24,1) both; }
.an-topic .an-h { margin: 6px 0 12px; font-size: 30px; line-height: 1.2; letter-spacing: -.025em; }
.an-topic-viz { min-width: 0; }
.an-topic-cap { margin-bottom: 8px; font-size: 12px; color: var(--an-mu); }
.an-tq { display: grid; gap: 4px; }
.an-tqi { display: grid; grid-template-columns: 24px minmax(0, 1fr); gap: 10px; padding: 4px 0; color: var(--an-tx2); }
.an-tqi:hover { color: var(--an-tx); }
.an-tqi > b { color: var(--c); }
.an-topic .an-go { margin: 18px 0 0; }
.an-topic .an-btn { background: var(--c); color: #121212; box-shadow: none; }
[data-analysis] .an-epic { flex: 0 1 160px; height: 30px; padding: 0 9px; border: 1px solid var(--an-bd2); border-radius: 8px; background: var(--an-s1); font-size: 12.5px; }
[data-analysis] .an-epic[hidden] { display: none; }
.an-lhead { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 14px 0; border-bottom: 1px solid var(--an-bd); }
.an-lhead .an-lt { font-size: 13px; font-weight: 700; color: var(--an-tx2); }
.an-lhead .an-lpr { display: flex; align-items: center; gap: 10px; font-size: 12.5px; color: var(--an-mu); }
.an-lcount { font-weight: 700; font-variant-numeric: tabular-nums; color: var(--an-tx); }
.an-dots { display: flex; align-items: center; gap: 6px; }
.an-dot { width: 9px; height: 9px; padding: 0; border: 0; border-radius: 50%; background: var(--an-s3); cursor: pointer; transition: transform .15s ease; }
.an-dot.an-s-ok { background: var(--an-ok); }
.an-dot.an-s-dev { background: var(--an-warn); }
.an-dot.an-s-iss { background: var(--an-li); }
.an-dot.an-cur { transform: scale(1.5); box-shadow: 0 0 0 2px var(--an-bg), 0 0 0 4px var(--an-ac); }
[data-analysis] input[type=text] { flex: 1; min-width: 0; height: 30px; border: 0; background: none; color: var(--an-tx); font: inherit; outline: none; }
/* slider over a bar */
.an-sl { position: relative; padding: 24px 26px 14px; border-radius: 16px; background: var(--an-s1); border: 1.5px solid var(--an-bd2); }
.an-sl-top { display: flex; justify-content: space-between; align-items: baseline; font-size: 12.5px; color: var(--an-mu); }
.an-sl-v { font-size: 28px; font-weight: 780; letter-spacing: -.02em; color: var(--an-tx); }
.an-sl-v small { font-size: 13px; color: var(--an-mu); font-weight: 500; margin-left: 6px; }
.an-sl input[type=range] { -webkit-appearance: none; appearance: none; display: block; width: 100%; height: 12px; margin: 18px 0 8px; border-radius: 6px; cursor: pointer; background: linear-gradient(90deg, var(--an-li) 0 var(--an-p, 50%), var(--an-s3) var(--an-p, 50%) 100%); }
.an-sl input[type=range]::-webkit-slider-thumb { -webkit-appearance: none; appearance: none; width: 32px; height: 32px; border-radius: 50%; background: #fff; border: 7px solid var(--an-ac); box-shadow: 0 4px 14px rgba(0,0,0,.45); }
.an-sl input[type=range]::-moz-range-thumb { width: 18px; height: 18px; border-radius: 50%; background: #fff; border: 7px solid var(--an-ac); }
.an-sl-rec { position: relative; height: 34px; }
.an-sl-rec .an-badge { position: absolute; top: 4px; right: auto; transform: translateX(-50%); }
/* order */
.an-ord { display: flex; flex-direction: column; gap: 8px; counter-reset: ord; }
.an-oi { display: grid; grid-template-columns: 22px 28px minmax(0, 1fr) auto; gap: 12px; align-items: center; padding: 12px 14px; border-radius: 14px; background: var(--an-s1); border: 1.5px solid var(--an-bd2); cursor: grab; }
.an-oi:focus-visible { outline: 2px solid var(--an-ac); }
.an-oi.an-drag { opacity: .45; }
.an-oi::before { content: "⠿"; color: var(--an-mu2); font-size: 17px; }
.an-oi > b { display: inline-flex; align-items: center; justify-content: center; width: 28px; height: 28px; border-radius: 50%; background: var(--an-s3); font-size: 12.5px; }
.an-oi .an-ol { font-size: 15px; font-weight: 650; }
.an-oi .an-ol small { display: block; font-size: 12.5px; font-weight: 400; color: var(--an-mu); }
.an-oi .an-ob { display: inline-flex; gap: 4px; }
.an-oi .an-ob button { width: 32px; height: 32px; border-radius: 9px; box-shadow: inset 0 0 0 1px var(--an-bd2); text-align: center; color: var(--an-mu); }
.an-oi .an-ob button:hover { color: var(--an-tx); background: var(--an-s3); }
.an-link { display: inline-flex; align-items: center; gap: 6px; height: 30px; padding: 0 8px; border-radius: 7px; font-size: 12.5px; color: var(--an-mu2); white-space: nowrap; }
.an-link:hover { color: var(--an-tx2); background: var(--an-s1); }
.an-link[aria-pressed="true"] { color: var(--an-li); }
.an-go { margin-left: auto; display: flex; align-items: center; gap: 8px; }
.an-btn { display: inline-flex; align-items: center; justify-content: center; gap: 10px; height: 48px; padding: 0 26px; border-radius: 13px; background: linear-gradient(180deg, #3d8ffd, #1f6feb); color: #fff; font-weight: 680; font-size: 15.5px; box-shadow: 0 8px 22px rgba(31,111,235,.3), inset 0 1px 0 rgba(255,255,255,.22); white-space: nowrap; }
.an-btn:hover { filter: brightness(1.08); }
.an-btn2 { display: inline-flex; align-items: center; justify-content: center; gap: 8px; height: 44px; padding: 0 18px; border-radius: 12px; background: var(--an-s2); color: var(--an-tx2); font-size: 14px; font-weight: 550; box-shadow: inset 0 0 0 1px var(--an-bd2); white-space: nowrap; }
.an-btn2:hover { color: var(--an-tx); background: var(--an-s3); }
/* Fertig / closing: the ☰ panel's two journey buttons (templates-panel-state-3.md § Journey row:
   the blue "👉 Zur nächsten Runde" pill, the gold "Jetzt umsetzen" pill with its icon disc and
   "keine weitere Runde" line), same gradients and shadows, sized like "Los geht's" (48 px). */
.an-fabs { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.an-fab { display: inline-flex; align-items: center; justify-content: center; gap: 10px; height: 48px; min-width: 10.5rem; padding: 0 24px; border-radius: 999px; color: #fff; font-size: 15.5px; font-weight: 650; line-height: 1.25; white-space: nowrap; background: linear-gradient(180deg, color-mix(in srgb, var(--accent-color, #388bfd) 88%, #fff), var(--accent-color, #388bfd)); box-shadow: 0 4px 14px color-mix(in srgb, var(--accent-color, #388bfd) 40%, transparent), inset 0 1px 0 rgba(255,255,255,.22); transition: filter .12s, box-shadow .2s; }
.an-fab:hover:not(:disabled) { filter: brightness(1.08); }
.an-fab:disabled { opacity: .55; cursor: not-allowed; }
.an-fab:focus-visible { outline: 2px solid var(--accent-color, #388bfd); outline-offset: 2px; }
.an-fab-impl { justify-content: flex-start; padding: 0 22px 0 6px; color: #1f1500; background: linear-gradient(100deg, #c6901a, #e3b341); box-shadow: 0 6px 18px rgba(227,179,65,.35), inset 0 1px 0 rgba(255,255,255,.35); }
.an-fab-i { display: inline-flex; align-items: center; justify-content: center; width: 36px; height: 36px; flex: none; border-radius: 50%; background: rgba(31,21,0,.18); font-size: 16px; line-height: 1; }
.an-fab-l { display: flex; flex-direction: column; min-width: 0; text-align: left; }
.an-fab-l b { font-size: 15px; font-weight: 700; }
.an-fab-l small { font-size: 11px; font-weight: 500; opacity: .72; }
.an-fab-impl[data-armed="true"] { box-shadow: 0 0 0 3px rgba(227,179,65,.45), 0 0 24px rgba(227,179,65,.55), inset 0 1px 0 rgba(255,255,255,.35); }
@media (prefers-reduced-motion: reduce) { .an-fab { transition: none; } }
/* "All as list": one discreet icon at the end of the header row. */
.an-listbtn { display: inline-flex; align-items: center; justify-content: center; width: 30px; height: 30px; border-radius: 8px; color: var(--an-mu2); flex: none; }
.an-listbtn:hover, .an-listbtn:focus-visible { color: var(--an-tx); background: var(--an-s2); }
.an-step > .an-listbtn { margin-left: auto; }
.an-back { height: 44px; padding: 0 12px; display: inline-flex; align-items: center; font-size: 13.5px; color: var(--an-mu); border-radius: 10px; }
.an-back:hover { color: var(--an-tx); background: var(--an-s1); }
.an-back[disabled] { visibility: hidden; pointer-events: none; }
/* Constant widths: "Weiter" / "Starten" / "Los geht's" and an absent next
   button (.an-go-ph) take the same room, so Zurück never moves either. */
.an-go .an-btn, .an-go-ph { min-width: 10.5rem; }
.an-go-ph { visibility: hidden; height: 48px; }
.an-go .an-btn.an-glow { animation: an-glow 2.4s ease-in-out 1.2s infinite; }
.an-go .an-btn.an-pressed { animation: none; }

.an-h { font-size: 28px; font-weight: 740; letter-spacing: -.02em; line-height: 1.2; }
.an-sub { font-size: 13.5px; color: var(--an-mu); margin-top: 6px; }
.an-st { width: 10px; height: 10px; border-radius: 50%; box-shadow: inset 0 0 0 1.5px var(--an-mu2); }
.an-st.an-s-ok { background: var(--an-ok); box-shadow: none; }
.an-st.an-s-dev { background: var(--an-warn); box-shadow: none; }
.an-st.an-s-iss { box-shadow: inset 0 0 0 2.5px var(--an-li); }
.an-st.an-s-un { box-shadow: none; outline: 1.5px dashed var(--an-mu); outline-offset: -1.5px; }
.an-mini { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 8px; margin-top: 18px; }
.an-mini > div { padding: 10px 12px; border-radius: 12px; background: var(--an-s1); border: 1px solid var(--an-bd); font-size: 12px; color: var(--an-mu); }
.an-mini b { display: block; color: var(--an-tx); font-size: 13px; margin-bottom: 3px; }
.an-mini .an-dv { border-color: rgba(210,153,34,.45); }
/* ---------- palette (CONCEPT_VIZ) ---------- */
[data-viz] { min-width: 0; }
.an-vz-text > * + * { margin-top: 6px; }
.an-vz-text ul { padding-left: 16px; list-style: disc; }
.an-kpi { display: inline-flex; flex-wrap: wrap; align-items: baseline; gap: 2px 8px; }
.an-kpi-v { font-size: 26px; font-weight: 780; letter-spacing: -.02em; color: var(--an-li); }
.an-kpi-u { font-size: 13px; font-weight: 600; color: var(--an-tx2); }
.an-kpi-d { font-size: 12px; font-weight: 650; color: var(--an-li); padding: 1px 7px; border-radius: 999px; background: var(--an-li-soft); }
.an-kpi-l { flex-basis: 100%; font-size: 12px; color: var(--an-mu); }
.an-vz-short .an-kpi-v { font-size: 20px; }
.an-bar-h { display: flex; justify-content: space-between; gap: 8px; font-size: 12px; color: var(--an-mu); margin-bottom: 4px; }
.an-bar-h b { color: var(--an-tx); }
.an-bar-t { height: 10px; border-radius: 5px; background: var(--an-s3); overflow: hidden; }
.an-bar-t > i { display: block; height: 100%; border-radius: 5px; background: linear-gradient(90deg, #58a6ff, var(--an-li)); }
.an-bars { display: flex; flex-direction: column; gap: 6px; }
.an-bars > div { display: grid; grid-template-columns: minmax(60px, 34%) minmax(0, 1fr) auto; gap: 8px; align-items: center; font-size: 12px; color: var(--an-tx2); }
.an-bars b { font-weight: 700; color: var(--an-tx); font-size: 12px; }
/* spec.hl: the item(s) the question is about stay accented, the rest steps back. */
.an-bars.an-hl > div:not(.an-on) { opacity: .45; }
.an-bars.an-hl > .an-on span { color: var(--an-tx); font-weight: 650; }
.an-vz-short .an-bars { gap: 3px; }
.an-spark svg, .an-donut svg { display: block; }
.an-spark svg { width: 100%; height: 56px; }
.an-vz-short .an-spark svg { height: 24px; }
.an-spark small, .an-donut small { font-size: 11.5px; color: var(--an-mu); }
.an-spark-l { display: flex; justify-content: space-between; font-size: 11.5px; color: var(--an-mu); }
.an-donut { display: flex; align-items: center; gap: 12px; }
.an-donut svg { width: 72px; height: 72px; flex: none; }
.an-vz-short .an-donut svg { width: 40px; height: 40px; }
.an-donut ul { display: flex; flex-direction: column; gap: 3px; font-size: 12px; color: var(--an-tx2); }
.an-donut li { display: flex; align-items: center; gap: 6px; }
.an-donut li i { width: 9px; height: 9px; border-radius: 3px; flex: none; }
.an-cmp { display: flex; flex-direction: column; gap: 6px; }
.an-cmp-r { display: grid; grid-template-columns: minmax(50px, 26%) minmax(0, 1fr) auto; gap: 8px; align-items: center; font-size: 12px; color: var(--an-tx2); }
.an-cmp-r.an-after .an-bar-t > i { background: var(--an-li); }
.an-cmp-r:not(.an-after) .an-bar-t > i { background: var(--an-mu2); }
.an-cmp-d { font-size: 12px; font-weight: 700; color: var(--an-li); }
.an-flow { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.an-flow > span { padding: 5px 9px; border-radius: 9px; background: var(--an-s3); font-size: 12px; color: var(--an-tx2); }
.an-flow > span b { display: block; color: var(--an-tx); font-size: 12.5px; }
.an-flow > i { font-style: normal; color: var(--an-mu2); }

@keyframes an-rise { from { opacity: 0; transform: translateY(46px); } to { opacity: 1; transform: none; } }
@keyframes an-fade { from { opacity: 0; } to { opacity: 1; } }
@keyframes an-draw { from { stroke-dashoffset: var(--len, 400); } to { stroke-dashoffset: 0; } }
@keyframes an-glow { 0%, 100% { box-shadow: 0 10px 30px rgba(31,111,235,.4), 0 0 0 0 rgba(47,129,247,.45); } 50% { box-shadow: 0 10px 30px rgba(31,111,235,.4), 0 0 0 12px rgba(47,129,247,0); } }
@media (prefers-reduced-motion: reduce) {
  [data-analysis] *, [data-analysis] *::before, [data-analysis] *::after { animation: none !important; transition: none !important; }
  /* the messages still enter one after another, as a plain fade without movement (opacity is no motion sickness) */
  [data-analysis] .an-enter, [data-analysis] .an-past > .an-m-me:not([hidden]) { animation: an-fade .6s ease-out both !important; }
}

@keyframes an-in { from { opacity: 0; transform: translateY(18px); } to { opacity: 1; transform: none; } }
@keyframes an-read { 0%, 15% { box-shadow: 0 0 0 0 rgba(121,192,255,0); } 35%, 70% { box-shadow: 0 0 0 2px rgba(121,192,255,.45), 0 0 34px rgba(121,192,255,.18); } 100% { box-shadow: 0 0 0 0 rgba(121,192,255,0); } }
@keyframes an-pulse { 50% { filter: brightness(1.5); box-shadow: 0 0 12px var(--c); } }
/* an empty send on the closing points at "Zur nächsten Runde" (it never clicks it) */
.an-point { animation: an-point 0.8s ease-in-out 3; }
@keyframes an-point { 0%, 100% { box-shadow: 0 0 0 0 rgba(121,192,255,0); } 50% { box-shadow: 0 0 0 3px rgba(121,192,255,.75), 0 0 26px rgba(121,192,255,.45); } }
@media (prefers-reduced-motion: reduce) { .an-point { animation: none; outline: 3px solid rgba(121,192,255,.75); outline-offset: 2px; } }
@keyframes an-comp-glow { 0% { box-shadow: 0 0 0 0 rgba(121,192,255,0); } 30% { box-shadow: 0 0 0 2px rgba(121,192,255,.55), 0 0 28px rgba(121,192,255,.3); } 100% { box-shadow: 0 0 0 0 rgba(121,192,255,0); } }
/* slider: live consequence along the scale */
.an-sl-cons { margin-top: 2px; padding: 8px 12px; border-radius: 10px; background: rgba(88,166,255,.08); color: var(--an-tx2); font-size: 13px; line-height: 1.4; }
/* picture: 2-4 images as cards */
[data-analysis] [data-decision-mode="picture"] [data-options] { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 10px; }
[data-analysis] [data-decision-mode="picture"] [data-opt] { display: grid; grid-template-columns: 22px minmax(0, 1fr); grid-template-rows: auto auto auto; column-gap: 10px; row-gap: 8px; align-items: center; align-content: start; margin: 0; padding: 10px; text-align: left; }
[data-analysis] [data-decision-mode="picture"] [data-opt-media] { grid-column: 1 / -1; grid-row: 1; }
[data-analysis] [data-decision-mode="picture"] [data-opt]::before { grid-column: 1; grid-row: 2; position: static; }
[data-analysis] [data-decision-mode="picture"] [data-opt-label] { grid-column: 2; grid-row: 2; text-align: left; }
[data-analysis] [data-decision-mode="picture"] [data-opt-consequence] { grid-column: 1 / -1; grid-row: 3; text-align: left; }
[data-analysis] [data-opt-media] { display: block; border-radius: 10px; overflow: hidden; background: #0d1117; border: 1px solid var(--an-bd2); max-height: 140px; }
/* one media height per picture row, so the radios and labels of all cards line up */
[data-analysis] [data-decision-mode="picture"] [data-opt-media] { display: grid; align-items: center; height: 116px; }
[data-analysis] [data-decision-mode="picture"] [data-opt-media] > * { max-height: 114px; }
[data-analysis] [data-opt-media] svg, [data-analysis] [data-opt-media] img { display: block; width: 100%; height: auto; max-height: 140px; object-fit: contain; }
[data-analysis] [data-opt-media] pre { margin: 0; padding: 10px 12px; font: 11.5px/1.45 ui-monospace, Consolas, monospace; color: var(--an-tx2); overflow: hidden; max-height: 140px; white-space: pre-wrap; }
/* compare: the options are columns, a cell is one criterion */
[data-analysis] [data-decision-mode="compare"] [data-options] { display: grid; grid-auto-flow: column; grid-auto-columns: minmax(0, 1fr); gap: 8px; }
[data-analysis] [data-decision-mode="compare"] [data-opt] { display: flex; flex-direction: column; align-items: stretch; gap: 4px; margin: 0; padding: 12px 14px 12px 40px; text-align: left; }
/* the option's name heads its column, whatever the authored order */
[data-analysis] [data-decision-mode="compare"] [data-opt-label] { order: -2; }
[data-analysis] [data-decision-mode="compare"] [data-opt-consequence] { order: -1; min-height: 3em; margin-bottom: 4px; }  /* two lines held: the criteria rows line up across the columns */
[data-analysis] [data-decision-mode="compare"] [data-opt]::before { position: absolute; top: 14px; left: 12px; }
[data-analysis] [data-opt-cell] { display: flex; flex-direction: column; margin-top: 4px; padding-top: 6px; border-top: 1px solid rgba(255,255,255,.07); font-size: 13.5px; font-weight: 600; color: var(--an-tx); }
[data-analysis] [data-opt-cell]::before { content: attr(data-crit); font-size: 10.5px; font-weight: 600; letter-spacing: .04em; text-transform: uppercase; color: var(--an-mu); }
/* chain: a route of steps */
[data-analysis] [data-opt-steps] { grid-column: 2 / -1; grid-row: 3; display: flex; flex-wrap: wrap; align-items: center; gap: 6px 0; margin: 8px 0 0; padding: 0; list-style: none; }
[data-analysis] [data-opt-steps] > li { position: relative; padding: 3px 10px; border-radius: 999px; background: rgba(88,166,255,.10); border: 1px solid rgba(121,192,255,.28); font-size: 12px; color: var(--an-tx); }
[data-analysis] [data-opt-steps] > li + li { margin-left: 22px; }
[data-analysis] [data-opt-steps] > li + li::before { content: "→"; position: absolute; left: -17px; top: 50%; transform: translateY(-52%); color: var(--an-mu); }
[data-analysis] [data-opt-steps] > li[data-step-new] { background: rgba(88,166,255,.28); border-color: var(--an-b2); font-weight: 650; }
/* place: sketch with slots beside the list */
.an-place { display: grid; grid-template-columns: minmax(0, 1.05fr) minmax(0, 1fr); gap: 14px; align-items: start; }
.an-place [data-place-sketch] { padding: 8px; border-radius: 12px; background: #0d1117; border: 1px solid var(--an-bd2); }
.an-place [data-place-sketch] svg { display: block; width: 100%; height: auto; max-height: 200px; }
[data-analysis] [data-slot-for] { cursor: pointer; fill: rgba(88,166,255,.10); stroke: var(--an-b2); stroke-width: 1.5; stroke-dasharray: 4 3; outline: none; transition: fill .15s; }
[data-analysis] [data-slot-for]:hover, [data-analysis] [data-slot-for].an-slot-hot, [data-analysis] [data-slot-for]:focus-visible { fill: rgba(88,166,255,.30); }
[data-analysis] [data-slot-for].an-slot-on { fill: rgba(88,166,255,.55); stroke-dasharray: none; stroke-width: 2.5; }
[data-analysis] [data-opt].an-hot { background: rgba(255,255,255,.07); }
/* points: Fibonacci steps against a budget */
.an-pts-bar { display: flex; align-items: center; gap: 12px; padding: 2px 4px 10px; font-size: 13px; color: var(--an-tx2); }
.an-pts-left b { font-size: 20px; color: var(--an-tx); }
.an-pts-left.an-pts-zero b { color: var(--an-b2); }
.an-pts-meter { flex: 1; height: 8px; border-radius: 4px; background: rgba(255,255,255,.1); box-shadow: inset 0 0 0 1px var(--an-bd); overflow: hidden; }
.an-pts-meter i { display: block; height: 100%; background: linear-gradient(90deg, var(--an-b2), var(--an-b3)); transition: width .2s; }
[data-analysis] [data-decision-mode="points"] [data-opt] { grid-template-columns: minmax(0, 1fr) auto; }
[data-analysis] [data-decision-mode="points"] [data-opt]::before { display: none; }
[data-analysis] [data-decision-mode="points"] [data-opt-label], [data-analysis] [data-decision-mode="points"] [data-opt-consequence] { grid-column: 1; }
.an-pts { grid-column: 2; grid-row: 1 / span 2; display: inline-grid; grid-auto-flow: column; grid-auto-columns: 1fr; gap: 2px; padding: 3px; border-radius: 11px; background: var(--an-s3); align-self: center; }
.an-pt { min-width: 38px; height: 32px; padding: 0; border-radius: 8px; border: 0; background: transparent; color: var(--an-tx2); font: inherit; font-weight: 700; font-variant-numeric: tabular-nums; text-align: center; display: grid; place-items: center; cursor: pointer; transition: background .15s, color .15s; }
.an-pt:hover:not(:disabled):not(.an-pt-on) { background: var(--an-s1); color: var(--an-tx); }
.an-pt.an-pt-on { background: linear-gradient(120deg, var(--an-b2), var(--an-b3)); color: #0d1117; box-shadow: 0 1px 6px rgba(0,0,0,.35); }
.an-pt:disabled:not(.an-pt-on) { color: var(--an-mu2); opacity: .45; text-decoration: line-through; text-decoration-thickness: 1px; cursor: not-allowed; }
.an-pt:disabled.an-pt-on { cursor: default; }
@media (max-width: 900px) {
  .an-place { grid-template-columns: minmax(0, 1fr); }
  [data-analysis] [data-decision-mode="compare"] [data-options] { grid-auto-flow: row; grid-auto-columns: auto; }
  [data-analysis] [data-decision-mode="points"] [data-opt] { grid-template-columns: minmax(0, 1fr); }
  .an-pts { grid-column: 1; grid-row: 3; flex-wrap: wrap; margin-top: 6px; }
  [data-analysis] [data-opt-steps] { grid-row: 4; }
}
@media (max-width: 900px) {
  .an-rail, .an-here-tag { display: none; }
  .an-enh { padding: 24px 14px 28px; }
  /* the feedback FAB sits bottom-right: the column keeps clear of it (the composer stays in the flow) */
  .an-enh:not(.an-lite) { padding-bottom: 76px; }
  .concept-content:has(section[data-analysis="full"][data-active]) > header h1 { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
  .an-topic { grid-template-columns: minmax(0, 1fr); }
  .an-ring { justify-self: center; }
  [data-analysis] [data-question] { font-size: 19px; }
  [data-analysis] [data-briefing-potential] .an-kpi-v, .an-big { font-size: 56px; }
  [data-analysis] [data-opt] { grid-template-columns: 22px minmax(0, 1fr); }
  [data-analysis] [data-opt-preview] { grid-column: 2; grid-row: 3; }
  /* a phone column is ~200px inside a bubble: tabs, topic buttons and long German compounds stay inside it */
  .an-tabs { max-width: 100%; flex-wrap: wrap; }
  .an-tab { gap: 5px; padding: 7px 8px; }
  .an-topic { padding: 24px 18px 22px; }
  .an-go .an-btn, .an-go-ph { min-width: 8.5rem; }
  .an-bub, .an-ans, .an-topic, .an-sig { overflow-wrap: break-word; hyphens: auto; hyphenate-limit-chars: 14 5 5; }
}

/* the column keeps its own 14px; the page's 2rem on top left a 390px phone about 200px of text */
@media (max-width: 600px) {
  .concept-content:has(section[data-analysis="full"][data-active]) { padding-inline: 1rem; }
  [data-analysis] [data-decision-mode="yesnoalt"] [data-options] { grid-template-columns: minmax(0, 1fr); }
  .an-oi { grid-template-columns: 28px minmax(0, 1fr) auto; gap: 8px; padding: 10px; }
  .an-oi::before { content: none; }
  .an-bub-me { max-width: 100%; hyphens: auto; }
  .an-sig-n b, .an-sig-n small { white-space: normal; overflow: visible; overflow-wrap: break-word; }
}

/* data-viz="sim": controls on top, live outputs below, the formula under every value */
.an-sim { display: grid; gap: 14px; min-width: 0; }
.an-sim-text { color: var(--an-tx2); font-size: 14px; }
.an-sim-ctl { display: grid; gap: 12px; }
.an-sim-grp { display: grid; gap: 8px; padding: 12px 14px; border-radius: 12px; background: var(--an-s1); border: 1px solid var(--an-bd); }
.an-sim-gl { font-size: 11.5px; font-weight: 700; letter-spacing: .04em; text-transform: uppercase; color: var(--an-mu); }
.an-sim-c { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; gap: 6px 12px; }
.an-sim-l { font-size: 13.5px; font-weight: 600; color: var(--an-tx); }
.an-sim-v { min-width: 2.5ch; text-align: right; font-size: 14px; font-variant-numeric: tabular-nums; color: var(--an-li); }
.an-sim-pips { grid-column: 1 / -1; grid-row: 2; display: flex; flex-wrap: wrap; gap: 5px; }
.an-sim-pip { width: 30px; height: 30px; padding: 0; border-radius: 8px; border: 1px solid var(--an-bd2); background: var(--an-s2); color: var(--an-tx); cursor: pointer; transition: background 120ms, border-color 120ms; }
.an-sim-pip:hover:not(:disabled) { border-color: var(--an-ac); }
.an-sim-pip.an-on { background: linear-gradient(120deg, var(--an-b2), var(--an-b3)); border-color: transparent; }
.an-sim-pip:disabled { cursor: default; opacity: .7; }
.an-sim-range { grid-column: 1 / -1; grid-row: 2; width: 100%; min-width: 0; accent-color: var(--an-ac); }
.an-sim-budget { font-size: 13px; font-weight: 650; color: var(--an-tx2); }
.an-sim-out { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 10px; }
.an-sim-o { display: grid; align-content: start; gap: 5px; min-width: 0; padding: 10px 12px; border-radius: 12px; background: var(--an-s2); border: 1px solid var(--an-bd); }
.an-sim-ol { font-size: 12px; font-weight: 650; color: var(--an-mu); }
.an-sim-line { display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px 8px; }
.an-sim-ov { font-size: 22px; font-weight: 760; letter-spacing: -.02em; color: var(--an-li); font-variant-numeric: tabular-nums; }
.an-sim-od { font-style: normal; font-size: 12px; font-weight: 650; color: var(--an-tx2); }
.an-sim-od:empty { display: none; }
.an-sim-od.an-up { color: var(--an-ok2); }
.an-sim-od.an-down { color: var(--an-warn); }
.an-sim-tags { display: flex; flex-wrap: wrap; gap: 4px; }
.an-sim-tag { padding: 1px 7px; border-radius: 999px; font-size: 11px; background: var(--an-li-soft); color: var(--an-tx2); }
.an-sim-f { display: block; font: 11.5px ui-monospace, Consolas, monospace; color: var(--an-mu); overflow-wrap: anywhere; }
.an-sim-bh { font-size: 13px; font-weight: 650; margin-bottom: 4px; color: var(--an-tx2); }
.an-sim-bar .an-bar-t > i.an-over { background: var(--an-warn); }
.an-sim-k { font-size: 12px; color: var(--an-mu); }
.an-sim-flash { min-height: 1em; font-size: 12.5px; color: var(--an-warn); }
@media (max-width: 900px) { .an-sim-pip { width: 36px; height: 36px; } }
@media (prefers-reduced-motion: reduce) { .an-sim-pip { transition: none; } }

/* section-nav state for mode decisions (updateSectionNavState) */
.section-nav-state.state-open { color: var(--text-secondary, #8b949e); }
.section-nav-state.state-decided { color: var(--accent-color, #58a6ff); }
.section-nav-state.state-issue { color: var(--accent-color, #58a6ff); font-weight: 600; }
```
