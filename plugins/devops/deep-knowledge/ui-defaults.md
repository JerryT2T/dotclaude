# UI Defaults

Standing UI conventions every project using the devops plugin gets by default.
The same recurring defects — tooltips and scrollbars left at the browser's
look, icon buttons without tooltips, dropdowns left at the native look,
spacing that differs between two identical cards, actions that only a mouse
can reach, layouts that only work on the developer's own desktop, one
operation named two ways in two places — show up
in every new project. This file names the outcome each rule expects so that
it is in context **while the UI is written**, and is checked **after** it is written by `/auto-polish`.

Three readers, one source:

| Reader | When | What it does with the rules |
|---|---|---|
| `post.design.remind` hook + `agents/builder.md` / `agents/designer.md` | The moment a UI file is written | Prevention — the rules are in context before the element exists |
| `/auto-polish --invoked-by=ship` (called from `/do-ship` Step 1e) | Every ship whose diff touches UI files | Measurement — **static** halves only, diff files only, report-only |
| `/auto-polish` (direct, `/auto-agents`, `/do-run autonomous`) | A polish pass with a browser | Full check — static **and** runtime halves, whole scope |

## The rules

Each rule has a **static** half (checkable from the diff, no browser) and a
**runtime** half (needs the rendered app). The ship path checks only the
static half; the runtime half belongs to a full `/auto-polish` pass.

**R0 is part of every rule** — the built-in ones below and every rule a
project adds in its override — unless that rule explicitly says otherwise.
No rule repeats it.

### 0 · App style — part of every rule

- **Outcome:** every element the app shows is drawn in the app's own style —
  its tokens for surface, text colour, border, radius, typography, elevation
  and motion, in every theme the app ships. The browser's or OS's default
  look is never the finished state.
- **Static:** new or changed code draws no platform-native UI — a `title`
  tooltip (R1), a bare `<select>` / `<datalist>` popup (R2a), a default
  scrollbar (R5), `alert()` / `confirm()` / `prompt()`, an unstyled checkbox /
  radio / range / date / time / colour / file input, a focus ring removed
  (`outline: none`) without an app-styled `:focus-visible` replacement.
  Colours, radii, shadows and fonts in new styles come from tokens, not
  literals, and `color-scheme` follows the active theme so whatever the
  platform still draws matches light/dark. Where the app has no styled
  equivalent yet (no tooltip component, no dialog, no scrollbar style), the
  finding is raised **once per project** ("add an app-styled X"), never once
  per element.
- **Runtime:** each covered element in its visible state — tooltip open, menu
  open, scrollbar showing, dialog open, control focused — is screenshotted in
  every theme next to a card or dialog of the app: same surface, border,
  radius, type and shadow family; nothing renders in the platform's default
  look.
- **Fix policy:** a literal with a clean token equivalent is swapped
  (mechanical). Replacing a native construct with the app's own component is
  report-only on the ship path. The prevention readers (hook, `builder` /
  `designer` agents) build or theme the missing component **before** they
  write the first element that needs it.

### 1 · Tooltips

- **Static:** every new or changed interactive element without visible text
  (icon button, toggle, chip action, drag handle) has a tooltip through the
  project's app-styled tooltip component — see § Detection allowlist. A native
  `title` attribute does not count: it renders in the OS look, its delay
  cannot be set and it never opens on keyboard focus. `aria-label` stays the
  accessible name; it is not a tooltip. A project without an app-styled
  tooltip component gets one project-level R0 finding, not one per element.
- **Content — never an echo, uniform per group:** a tooltip never repeats
  text the element already shows; an element with a visible label gets either
  no tooltip or only what the label lacks (its hotkey, a description). Elements
  of one kind in one group (the items of a nav bar, a toolbar's buttons) carry
  the same kind of tooltip content — all hotkey, all description, or none —
  unless the user asked for something else. Why: an echo tooltip is noise, and
  "Radar" without a hotkey next to "Orte" with one reads as a bug.
- **A hotkey never stands alone:** a tooltip whose only content is the key
  (a keycap, plain or themed) reads at least `Hotkey: ` before it, the same
  word in every language. A tooltip that has other text next to the key
  ("Cockpit [1]", "Senden [Enter]") needs no prefix. Why: a bare keycap does
  not say what it is.
- **Tooltip categories — four, chosen from the element (#1366):**

  | # | Category | Opens | Use when |
  |---|---|---|---|
  | 0 | **None** | — | The visible text already says it: no tooltip, or only what the label lacks (its hotkey, a description) |
  | 1 | **Label** | 500 ms | The tooltip is the element's only name (an icon-only or symbol-only control), it shows content that is cut off on screen (truncated text) or a value the user is inspecting (chart point), or it says why a control is disabled or unavailable |
  | 2 | **Info** | 1500 ms | Optional extra detail: the element can be understood and operated without it — descriptions, hotkey hints (R4b), tips, tutorial-style explanations |
  | 3 | **Help** | on click only | An info "i" / "?" icon that exists only to show its text. Never opens on hover |

  **Default from the element** (a call site that names no category): Label
  when the tooltip text equals the element's `aria-label`, or the host shows
  no letter or digit (an icon, a symbol, ✕ included); else Info. An explicit
  category on the call site (`data-tip-tier` or the component's prop) always
  wins. Why: icon-only buttons without an explicit tier got the long delay,
  although the tooltip is their only name.

  **Help behaviour:** opens at once on click, tap, Enter or Space and toggles
  on the next one; closes on an outside click, Escape or Tab; never opens or
  closes on hover; the trigger sets `aria-expanded`. A bare `<span>` host
  gets a keyboard path (`role="button"`, `tabindex="0"`, Enter/Space), and
  the click never reaches an enclosing link or row action
  (`preventDefault` + `stopPropagation`).

  Label and Info: once a tooltip has closed, the next one opens **instantly** when
  another trigger is entered within 300 ms (skip delay); keyboard focus opens
  the tooltip instantly; the pointer can move onto the tooltip without it
  closing, and it stays until hover/focus leaves or Escape is pressed (WCAG
  2.2 SC 1.4.13 — dismissible, hoverable, persistent); on touch it opens on
  long-press, never on the tap that triggers the action. The categories live
  in the tooltip component (default from the element, as above); call sites
  pick a category, never a raw delay number. A project may change the two
  delay values (`tooltip.delay`, § Project override), not the categories or
  the default rule. Help has no delay.

  Why these delay values: Label and Info map the two schools of existing systems onto
  content. Systems that treat a tooltip as the label open fast (Windows
  `TTDT_INITIAL` 500 ms; NN/g: wait 0.3–0.5 s before revealing hover
  content); systems that treat it as supplementary help open late (React Aria
  `TooltipTrigger` 1500 ms). The skip delay is Radix's `skipDelayDuration`
  (300 ms). None of the checked systems uses 2 s.
- **Static (category):** a finding when a tooltip that is no Label case uses
  the Label category or a short delay; when a Label case (only name,
  `aria-label` equal, symbol-only host) runs on Info without an explicit
  category; when Help sits on anything but a tooltip-only icon, opens on
  hover, is a CSS-only hover bubble, lacks `aria-expanded`, sits on a span
  without a keyboard path, or lets its click reach an enclosing link; when a
  tooltip repeats what the visible text already says (category 0); when a call
  site sets a raw delay number; or when the tooltip component does not carry
  the categories.
- **Static (content):** a finding when a tooltip's text equals the element's
  visible label, when siblings of one group mix tooltip kinds, or when a
  tooltip renders only a key without `Hotkey: ` or other text.
- **Runtime:** an Info tooltip opens at ~1.5 s and a Label tooltip at ~0.5 s
  (±150 ms); the next tooltip opens instantly within the skip window; focus
  opens it; the pointer can move onto it; Escape closes it. A Help icon opens
  nothing on hover, opens at once on click and on Enter/Space, and closes on
  Escape, an outside click and Tab.
- **Fix policy:** report-only. An auto-fix may add a tooltip only when its text
  is mechanically derivable from an existing label (`aria-label`, visible
  neighbour label, i18n key) — through the app's tooltip component, never
  `title`. Never invent help text. An auto-fix may set the Label category where the
  default rule above derives it; choosing Help stays a design judgement.

### 2 · Dropdowns and menus

- **Static (a) — styled, not native:** when the project has a menu/select
  component, no new or changed dropdown uses the bare native `<select>` /
  OS-default menu, and no menu is "themed" by changing a single colour while
  trigger and items ignore the tokens the rest of the app uses (background,
  border, radius, hover surface).
- **Static (b) — uniform item structure:** within one menu, every item shares
  the same slot structure — icon on all items or on none, description line on
  all or none, the same item component/class throughout. One item that
  deviates is a finding.
- **Runtime:** the open menu visually belongs to the app (surface, border,
  radius, hover state match other elevated surfaces); the information depth
  per item matches the item's complexity — a designer judgement, reported,
  never auto-fixed.

### 3 · Spacing

- **Static:** the same component type (card, list row, form row, dialog
  footer, toolbar) uses the same spacing tokens/values as its siblings in the
  diff files. A deviation without a justification comment is a finding.
  Math and thresholds come from `harden-polish-shared.md` § 3 (median + IQR
  for ordinal values, token-anchoring first). Only the diff files form the
  histogram — never the whole repository. Auto-snap only with a token catalog
  and ≤ 3 outliers; otherwise report.
- **Runtime:** interactive targets keep a minimum hit area (44 px on touch
  form factors) and adjacent actions do not touch; verified across the
  R6 platform matrix.

### 4 · Hotkeys and keyboard operability

Two rules: **R4a keyboard operability** holds for every element; **R4b
hotkeys** only for the few elements that guide through the app or pick
between options. A key on every button is noise nobody learns, and it
collides with typing and with speech input. They are separate so a project
can switch hotkeys off (`disable: R4b`) without losing the operability
check; `disable: R4` switches off both.

#### 4a · Keyboard operability — every element

- **Standard keys — expected everywhere, no hint needed** (`Ctrl` = `⌘` on
  macOS / iPadOS):

  | Where | Key | Does |
  |---|---|---|
  | Single-line field in a form | `Enter` | submits the form (the primary action) |
  | Multi-line field (`textarea`, editor) | `Ctrl`+`Enter` | submits; `Enter` inserts a line break. A chat composer may send on `Enter` (`Shift`+`Enter` breaks the line) — `Ctrl`+`Enter` still sends |
  | Dialog, modal, sheet | `Enter` · `Escape` | `Enter` confirms (the primary button), unless a multi-line field or a button has focus · `Escape` cancels and closes |
  | Popover, menu, dropdown, tooltip, inline edit | `Escape` | closes or cancels, one layer at a time, focus back to the trigger |
  | Search / filter field | `Escape` | clears the field; a second `Escape` leaves it |
  | Button, checkbox, switch | `Space` (button also `Enter`) | activates / toggles |
  | List, menu, listbox, tabs, radio group | `↑` `↓` / `←` `→` · `Home` `End` | moves within the group; the group is one `Tab` stop |
  | Whole page | `Tab` / `Shift`+`Tab` | follows the visual reading order |
  | Opened dialog | — | focus moves into it (first field, else the primary button), stays trapped inside, returns to the trigger on close |
  | Text field | `Ctrl`+`Z`/`Y`, `C`/`X`/`V`, `A` | the native editing keys — never intercepted |

- **Static:** a new or changed interactive element that a keyboard cannot
  reach or operate — a click handler on a non-focusable element without
  `tabindex` and key handling, a positive `tabindex`, `outline: none`
  without an app-styled `:focus-visible` replacement (R0); a `textarea`
  whose form or view has a submit action but no `Ctrl`/`⌘`+`Enter` handler;
  a custom dialog / popover / menu without an `Escape` handler (a native
  `<dialog>` opened with `showModal()` counts as handled); a single-line
  input outside a `<form>` whose action button has no `Enter` handler; a
  `keydown` handler that calls `preventDefault()` on the native editing keys
  inside a text field.
- **Runtime:** a tab-walk + accessibility snapshot completes every changed
  flow without a mouse — the standard keys above behave as listed, a
  visible app-styled focus ring. The goal is an app that is fully keyboard
  operable wherever the platform allows.
- **Fix policy:** a missing `Ctrl`/`⌘`+`Enter` submit or `Escape` close
  that calls the existing submit / close function is mechanical (fixed);
  everything else is report-only.

#### 4b · Hotkeys — essential elements only

- **Which elements get a hotkey** — essential only, recognised by marker so
  the check needs no taste call:

  | Essential | Recognised by | Key |
  |---|---|---|
  | Navigation through the app | links in `<nav>`, `role="tab"`, sidebar / router nav items | mnemonic, or `1`–`9` for a tab row |
  | The one primary action of a view or dialog | `type="submit"`, the `primary` button variant | platform convention, else mnemonic |
  | Step controls of a wizard or stepper | next / back | `←` / `→`, else mnemonic |
  | Choosing between variants or options | `role="radiogroup"` / `listbox` options, segmented control, view-mode or variant switcher | `1`–`9` in visual order, active only for that group or view |
  | Global commands the project names | `hotkey.essential:` (§ Project override) — e.g. search, new | platform convention, else mnemonic |

  Everything else — secondary or rare actions, per-row repeats, settings
  toggles, links in prose — needs no hotkey and gets none by default.
- **Key choice, in order:** (1) the platform convention where one exists —
  `Ctrl`/`⌘`+S saves, `/` or `Ctrl`/`⌘`+K searches, `?` opens the hotkey
  sheet; (2) enumerations — tabs, steps, variants, options — take `1`–`9`
  in visual order; (3) a mnemonic from the visible label: its first letter,
  else the first letter of a word part or syllable ("Neues **P**rojekt" →
  P, "Export**v**orschau" → V), else a distinctive consonant, vowels last;
  avoid letters that underline badly (`i`, `l`, `g`, `y`) and look-alikes
  (`I`/`1`, `O`/`0`); (4) otherwise any free key — a mnemonic is preferred,
  never forced. The mnemonic lives in the **translated string** (e.g.
  `"{key:P}rojekt"`), not in code, so each locale gets its own letter;
  digits are the same in every locale.
- **Never:** a browser- or OS-reserved combination — `Ctrl`/`⌘` + T, W, N,
  L, R, P, F, D, H, J, Q, Tab; `Ctrl`/`⌘`/`Alt` + `1`–`9` (tab switching);
  bare `Alt` + letter (browser and Electron menus); `F1`, `F5`, `F11`,
  `F12`; `Alt`+F4 (an Electron app loosens this with `hotkey.reserved:`). A
  destructive action (delete, discard) never on a key without a modifier.
  A single-character key never fires while focus is in a text field
  (`input`, `textarea`, `contenteditable`, `role="textbox"`, IME
  composition) — WCAG 2.1.4.
- **Display — hover first, in the app's style:** the hint is an app-styled
  `<kbd>` badge (R0 tokens), revealed like an **Info** tooltip (R1, 1500 ms
  on hover, instantly on keyboard focus) — inside the element's tooltip,
  or, when the element already has a Label-tier tooltip, appended to that
  one, never a second tooltip. Never permanently visible by default. Every
  bound element carries `aria-keyshortcuts` — the checker's link between
  element and key, and the screen reader's. The modifier label follows the
  platform (R6).
- **Finding all keys:** `?` opens an app-styled sheet listing the hotkeys of
  the current view; holding the platform modifier (`Ctrl`, `⌘` on
  macOS / iPadOS) shows every hint in place while held. Desktop and
  hardware keyboards only — without a keyboard no hints are shown, which is
  no R6 conflict: a hint is not an action.
- **Fallback — marked in the word:** for users the hover hints disturb, the
  key is marked permanently in the label — the mnemonic letter underlined,
  the digit in front of an option. Digits and icon-only controls keep the
  badge. The project sets the default (`hotkey.display: hover | inline`);
  an app with a settings view offers one control "Hotkeys: off / hints on
  hover / marked in the word" — which also gives users the switch-off WCAG
  2.1.4 asks for.
- **Static:** a new or changed essential element without a binding through
  one of the project's hotkey mechanisms (§ Detection allowlist) or without
  `aria-keyshortcuts`; a binding whose hint is permanently visible while
  the display mode is `hover`, or shown through a native `title`; two
  elements in one view on the same key (per locale); a reserved combination;
  a destructive action on a bare key; a document-level single-character
  binding without a text-field guard; more than `hotkey.budget` (default 12)
  single-key bindings in one view — noise is judged by that budget, never
  per element. A mnemonic whose letter is not in the label is advisory
  only. **Fix policy: report-only** — choosing the key is design.
- **Runtime:** hints appear at ~1.5 s on hover and instantly on focus (or
  inline in the fallback mode) in the app's style in every theme; `?` and
  the held modifier reveal the view's keys; a letter key typed into a text
  field does not fire its action.

### 5 · Scrollbars

- **Static:** the project styles its scrollbars once, globally, from tokens —
  `scrollbar-color` (thumb, track) and `scrollbar-width`, a
  `::-webkit-scrollbar` block as fallback for engines without the standard
  properties, and `color-scheme` per theme. New or changed scroll containers
  (`overflow: auto` / `scroll`, virtual lists, code blocks, textareas, menus,
  dialogs) inherit it; a local scrollbar style that diverges from it, or
  scrollbar colours as literals, is a finding. No global scrollbar style yet
  → one project-level R0 finding the first time a diff adds a scroll
  container.
- **Runtime:** every visible scrollbar — page, side panels, menus, dialogs,
  code blocks, textareas — matches the app in every theme (no light default
  bar inside a dark UI), the thumb stays visible against the track (with a
  hover state where the engine draws one — engines that honour
  `scrollbar-color` ignore `::-webkit-scrollbar-thumb:hover`), nested
  containers never show two bars side by side, and content does not jump
  when a bar appears (`scrollbar-gutter: stable` where the content height
  toggles).
- **Fix policy:** report-only — thumb and track colours are design.
  Mechanical only when the project already has scrollbar tokens.

### 6 · Platform matrix — every target, every change

- **Outcome:** design **and** interactions are tuned — visually, in UX and in
  function — for every platform the app runs on, not just the one it was
  built on. A change is not done until it has been checked on each target of
  the matrix:

  | Target | Viewport (`responsive-testing.md` preset) | Primary input |
  |---|---|---|
  | Windows desktop | `desktop` 1280 × 800 | mouse + keyboard (hover, right-click, `Ctrl` shortcuts) |
  | Linux desktop | `desktop` 1280 × 800 | mouse + keyboard; other font stack and scrollbar/GTK look than Windows |
  | Android tablet | `tablet-android` 800 × 1280, plus landscape | touch, optional hardware keyboard |
  | iOS tablet (iPad) | `tablet-ios` 768 × 1024, plus landscape | touch, optional hardware keyboard / pointer |
  | Android phone | `mobile-android` 393 × 851 | touch, on-screen keyboard |
  | iOS phone | `mobile-ios` 375 × 667 | touch, on-screen keyboard, safe-area insets |

  A project that provably does not ship to a target (a desktop-only Electron
  tool, a phone-only PWA) narrows the matrix through the override
  (`platforms:`, § Project override); the narrowed matrix is named on the
  card like a disabled rule.
- **Static:** new or changed UI has no construct that only works on one row
  of the matrix: an action reachable **only** by hover, right-click,
  double-click or a keyboard shortcut without a touch path (tap, long-press,
  visible button); hover styles outside `@media (hover: hover)`; a fixed
  width / `min-width` wider than the phone viewport without a breakpoint;
  `100vh` for a full-height layout (use `100dvh` / `svh`); no
  `<meta name="viewport">` on a web entry page; iOS form inputs below 16 px
  font size (Safari zooms on focus); edge-anchored bars without
  `env(safe-area-inset-*)`; a font stack that names only a Windows or macOS
  font without a generic fallback (Linux renders the default serif);
  shortcut hints hard-coded to one OS (`Ctrl` vs `⌘`) instead of derived from
  the platform.
- **Runtime:** every changed view is walked on each target of the matrix —
  layout (no horizontal page scroll, nothing clipped, hit areas per R3,
  readable type), interactions (tap, long-press, swipe, drag on touch;
  hover, right-click, keyboard per R4a / R4b on desktop; the on-screen keyboard
  never covers the focused input) and function (the flow completes, same
  result on every target). Emulate with the browser tool's viewport/touch
  emulation (`responsive-testing.md`); what emulation cannot show — real
  Linux font rendering and scrollbars, iOS Safari quirks, native share /
  file pickers — goes to `userFinalTest` with the target named, never
  silently assumed.
- **Fix policy:** mechanical only for a missing viewport meta tag,
  `100vh` → `100dvh` and a hover style wrapped in `@media (hover: hover)`;
  everything else (a touch path for a hover-only action, a breakpoint
  layout) is report-only — it is design.

### 7 · Wording — same or different, on purpose

A judgement, not a lookup table: whenever a text names something the app
already names elsewhere, **decide** whether it should read the same or
differ — never let it drift by accident.

- **Name the same thing the same way** where the user relies on recognising
  it: labels, buttons, menu items, dialog titles, toasts, errors, settings.
  "Entschlüsselung" on the button and "Dekodierung" in the toast for one
  operation is a defect — and often a wrong claim (decrypting is not
  decoding). Word form is no variance ("Entschlüsseln" / "Entschlüsselung").
- **Vary where variation helps**: chat messages, generated or
  conversational replies, onboarding and help prose may rephrase freely —
  repeating one fixed sentence there reads robotic. What stays recognisable
  is the name of a feature or object the user must find again in the UI.
- **Differ on purpose** when the concepts differ (Archivieren ≠ Löschen), a
  platform convention asks for it, or the register changes (control vs.
  explanation). Near-synonyms for one concept, or one word for two concepts,
  are the drift to avoid. Consistency holds per locale.
- **Static:** a new or changed fixed string naming a concept differently
  than the existing strings do, with no reason in sight. Reported once per
  term pair, never per occurrence; free-form text is not checked.
- **Runtime:** each changed flow read once in order (trigger → dialog →
  confirm → toast / error) — does every named thing keep its name?
- **Fix policy:** report-only — wording is product language.

### 8 · Nothing clipped — in every size and every state

- **Outcome:** no element, text, icon, shadow, focus ring or badge is cut off
  unless clipping was explicitly asked for (a deliberate truncation with
  ellipsis plus the full text on hover/focus per R1 (b), a cropped image
  frame, a masked carousel). This holds in **every** viewport of the R6
  matrix, at every container width in between (not only at the presets), with
  long and localised strings, larger font settings / 200 % zoom, and in every
  transient state: hover, focus, active, open, expanded, loading, error — and
  during and after every animation or transition. An element that grows
  situationally (hover scale, lift with shadow, focus ring, expanding
  card, badge counter, tooltip/popover near the edge) gets the room it grows
  into, or overflows above its neighbours — never cut by an ancestor.
- **Static:** a finding for new or changed code that clips without an
  explicit reason: `overflow: hidden` / `clip` / `clip-path` / `contain:
  paint` on a container whose children scale, translate, cast a shadow, show
  a focus ring or open a popover/tooltip inside it; `transform: scale()` /
  `translate` on `:hover` / `:focus` / `:active` or in a `@keyframes` without
  room in the parent (padding/margin) or an overflow-visible ancestor;
  `white-space: nowrap` / `text-overflow: ellipsis` / `line-clamp` without
  the full text reachable (R1 Label tier); fixed `height` / `max-height` /
  `width` on a box that holds text or dynamic content (use `min-*` or let it
  grow); popovers, menus and tooltips rendered inside a clipping ancestor
  instead of a portal/top layer, or without collision handling (flip /
  shift at the viewport edge). A deliberate clip carries a short comment
  saying so — that is the "explicitly asked for".
- **Runtime:** each changed view at every R6 viewport plus one width between
  two breakpoints, with the longest realistic string and the largest
  supported locale; hover, focus and open every interactive element and let
  every animation run to its end and its peak frame — the scaled card, the
  shadow, the focus ring, the opened menu at the right and bottom edge are
  fully visible. A check per element: its rendered box (incl. shadow and
  outline) lies inside every clipping ancestor's box, or the ancestor is
  meant to scroll (R5).
- **Fix policy:** mechanical only for adding room for a hover/focus scale or
  ring the parent visibly clips (padding/`overflow: visible` on a container
  that does not need to clip) and for a missing `title`-free full-text
  tooltip derived from the truncated text itself; everything else (a fixed
  size, a portal for a popover) is report-only — it is layout.

## Common rules

- **New or changed elements only** on the ship path. Existing elements are the
  domain of a full `/auto-polish` (and, for spacing tokens, `/auto-harden`
  Step 8). This keeps the check inside the branch's own scope and away from
  `/auto-harden`'s hard-never rule ("add tooltips where none existed").
- **Skip silently** when the diff touches no UI file (§ UI file detection),
  when the project has no UI profile (`test-autonomy.md` profiles `cli-node`,
  `lib`, `generic`), or in `file-only` mode. A skipped check leaves **no**
  card entry. A `files:` glob in the project override counts as a UI profile
  for the files it names — that is how a CLI or plugin repo opts its own UI
  sources in.
- **Priority on conflict:** a more recent project-specific convention from
  merged PRs (the `/do-ship` Step 1d purpose-alignment sources) beats a generic
  rule from this file. "Tooltips removed from the toolbar because they got in
  the way" is a decision, not a defect.
- **Never blocks a ship.** Findings feed `/do-ship` Step 1e's semantics:
  mechanically fixable → fixed, listed under `changes`; everything else →
  `userFinalTest`. Under `$SHIP_LOCKOUT` findings are recorded and the ship
  continues.
- **A disabled rule is visible.** When a project override disables a rule,
  the ship card's `tests` line names it ("UI rules: R2 disabled by project
  override") so a silent opt-out cannot hide.
- **The plugin's own surfaces too.** Concept pages (`auto-concept`
  templates-utilities.md § App Tooltips and § Layout CSS → Scrollbars), the
  completion-card widget and the `/auto-guide` overlay follow every rule
  here. The reminder hook covers generated concept pages like any page, and
  the plugin-source repo opts the templates that generate them in through its
  own `## UI rules` override.

## Detection allowlist (defaults)

The static halves need to know which constructs count as "has a tooltip",
"has a hotkey" or "looks native". These defaults cover the common stacks; a
project extends or replaces them (§ Project override).

| Concern | Recognised by default |
|---|---|
| Tooltip mechanisms (app-styled) | `matTooltip`, `[tooltip]`, `v-tooltip`, `<Tooltip>` / `TooltipTrigger` wrappers (MUI, Radix, shadcn, Chakra, Ant, React Aria), a project tooltip component under `components/`; `data-tooltip` / `data-tip` only when a project stylesheet or script renders them |
| Tooltip delay props | `delay` / `closeDelay` (React Aria), `delayDuration` / `skipDelayDuration` (Radix), `enterDelay` / `enterNextDelay` (MUI), `matTooltipShowDelay`, `showDelay` / `hideDelay` (Fluent), `openDelay` (Chakra) |
| Native look (R0 findings) | `title="…"` — or a framework `title` prop that renders it — as the only tooltip route, bare `<select>` / `<datalist>`, `alert(` / `confirm(` / `prompt(`, unstyled `<input type="checkbox\|radio\|range\|date\|time\|color\|file">`, `outline: none` / `outline: 0` without a `:focus-visible` replacement |
| Scrollbar styling | `scrollbar-color`, `scrollbar-width`, `scrollbar-gutter`, `::-webkit-scrollbar*`, `color-scheme`, a scroll-area component (Radix / shadcn `ScrollArea`, OverlayScrollbars, SimpleBar) |
| Hotkey mechanisms | `accesskey`, `useHotkeys(` / `useKeyboardShortcut(`, `@HostListener('window:keydown` / `document:keydown`, `v-hotkey`, `Mousetrap.bind(`, `hotkeys(`, `tinykeys(`, a project shortcut registry (`registerShortcut(`, `shortcuts.ts`, `keymap.*`) |
| Hotkey hints (R4b) | `aria-keyshortcuts` (the element–key link, not a binding), `<kbd>` inside a tooltip or badge, a label in the shortcut registry |
| Essential elements (R4b) | `<nav>` links, `role="tab"`, `type="submit"` / `primary` variant, stepper next / back, `role="radiogroup"` / `listbox` options, segmented / variant switchers, plus `hotkey.essential:` |
| Menu components | `<mat-menu>`, `<Menu>` / `DropdownMenu` / `Popover` (MUI, Radix, shadcn, Headless UI, Ant), `<v-menu>`, `<el-dropdown>`, `<Dropdown>` (Bootstrap), a project `Menu`/`Dropdown` component under `components/` |
| Copy sources (R7) | string literals and text nodes in UI files, locale files (see UI file detection) |
| UI file detection | `*.tsx`, `*.jsx`, `*.vue`, `*.svelte`, `*.html`, `*.css`, `*.scss`, `*.sass`, `*.less`, `*.styled.*`, `*.component.*`, `*.razor`, `*.xaml`, `*.axaml`; locale files — `*.po`, `*.arb`, `*.xlf` / `*.xliff`, `*.resx`, `*.strings`, and `*.json` / `*.yml` / `*.yaml` under a `locale(s)` / `i18n` / `lang` / `translations` directory |

## Project override

Consumers extend or replace any of the above through the `/auto-polish`
extension — `{project}/.claude/skills/auto-polish/reference.md` (project) or
`~/.claude/skills/auto-polish/reference.md` (user-global), section `## UI
rules`. The hook, the ship path and the full polish pass all read the same
section:

```markdown
## UI rules
- disable: R2b, R4b         # rule ids: R0, R1, R2a, R2b, R3, R4a, R4b, R5, R6, R7, R8 (static halves); a bare R2 / R4 disables both halves — a disabled rule is named on the ship card
- tooltip.mechanisms: appTooltip, <HelpHint>
- tooltip.delay: info 1200, label 400   # ms, the R1 Info and Label delays; project beats user-global
- hotkey.mechanisms: useShortcut(, data-hotkey
- hotkey.display: hover        # R4b hint default: hover (Info-tier reveal) | inline (key marked in the word)
- hotkey.essential: search, new-project   # extra global commands that must carry a hotkey
- hotkey.budget: 12           # max single-key bindings per view before R4b reports noise
- hotkey.reserved: -Alt+F4    # Electron: loosen (-) or extend the reserved-combination list
- platforms: windows, linux, android-tablet, ios-tablet   # narrows the R6 matrix; default: windows, linux, android-tablet, ios-tablet, android-phone, ios-phone
- menu.components: <AppMenu>, <ContextMenu>
- Encryption is always "Verschlüsselung" / "Entschlüsselung", never "Kodierung" (R7 term choice).
- files: src/renderer/**/*.ts   # extra UI file globs
- Icon-only buttons in the title bar are exempt from R1 (platform chrome).
- All list rows use `--space-3` vertical rhythm; `--space-2` only inside dense tables.
```

Free-form bullets after the keyed lines are additional rules in the
project's own words; they are checked like the built-in ones — and R0 is
part of them too.
