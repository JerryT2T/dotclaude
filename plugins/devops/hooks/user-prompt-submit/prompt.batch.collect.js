#!/usr/bin/env node
/**
 * @hook prompt.batch.collect
 * @version 0.13.0
 * @event UserPromptSubmit
 * @plugin devops
 * @description Collect mode for `/do-batch`: while active, blocks the user
 *   prompt (JSON `decision: "block"` — the harness erases it, so it never
 *   reaches the model; see lib/block-prompt.js for why not exit 2) and
 *   appends it to `.claude/batch.md`. A prompt starting with the configured
 *   execute marker instead fires the merge: the whole note list is injected as
 *   context and Claude merges the collected intent into ONE plan, which it
 *   hands to auto-concept (open decisions) or do-run (--from=do-batch, ready).
 *
 *   Why: eight observations sent one by one are eight turns, each paying the
 *   full accumulated context. Worse, observation five routinely supersedes
 *   observation one — anything built for one was built for nothing. Collecting
 *   first and merging once removes both costs.
 *
 *   Never collects (see batch-state.js for the reasoning):
 *     - machine prompts (crons, AUTONOMOUS_*, silent markers)
 *     - expanded slash commands (<command-name> tag)
 *     - prompts carrying attachments or @file mentions
 *
 *   A Desktop-app image is the exception (#490): the app sends it as its own
 *   content block, so the prompt carries no attachment marker and IS
 *   collected. The harness has saved the image to its per-session images
 *   folder by then; the hook copies it to `.claude/batch-assets/` and writes
 *   an `[Anhang-Datei] <copy>` line into the note. At merge time a note still
 *   without one is matched to this session's images by timestamp.
 *
 *   An attachment-carrying prompt is passed through, but NOT silently: the turn
 *   gets a guard telling it to file the prompt as a note together with a written
 *   description of the attachment. Without that the screenshot the note refers
 *   to is gone by merge time, and the note reads as "make it like the image"
 *   with no image anywhere.
 *
 *   A re-activation while already collecting (`/do-batch`, `/do-batch
 *   on`, or `/do-batch <text>`) is absorbed here: any residue is stored as a
 *   note and the user gets the mode summary — the same block the activation
 *   ends with — instead of paying a turn for "already active". The exits
 *   (`off`, `go`, `status`, `marker`) always pass through.
 *
 *   Firing the merge first merges the default branch into the current branch
 *   (`scripts/git-sync.js`, synchronous): the notes were written against the
 *   state the branch had when collection started, and planning against a
 *   stale base is how a merged plan silently rebuilds what main already has.
 *   The result is injected with the notes; a sync that could not run is named
 *   so the turn runs it itself before the feasibility check.
 *
 *   The marker can never start with `!`, `/`, `#` or `@`: the harness claims
 *   those before a prompt exists (bash mode, slash command, memory capture, file
 *   mention), so this hook would never see the escape at all.
 *
 *   Failsafe: the mode file carries an expiry and a note cap, so a bug in the
 *   marker comparison can never lock the user out of their own session. The
 *   marker still fires the merge after such an auto-deactivation — the notes
 *   outlive the mode, and reaching them must not depend on it.
 *
 *   Spec: docs/superpowers/specs/2026-08-16-claude-batch-design.md
 */

require('../lib/plugin-guard');

const fs   = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const B = require('../lib/batch-state');
// JSON block verdict, not exit 2 — the reasoning lives in lib/block-prompt.js.
const { blockPrompt } = require('../lib/block-prompt');
const { fireTitle, readCurrentTitle } = require('../lib/session-title');

/** Absolute path to the state module, so injected guidance can quote a command
 *  that actually runs — a relative require resolves against the wrong cwd. */
const STATE_MODULE = path.resolve(__dirname, '..', 'lib', 'batch-state.js');

/** The parent-chain sync the merge runs before anything is planned. */
const GIT_SYNC_SCRIPT = path.resolve(__dirname, '..', '..', 'scripts', 'git-sync.js');

/** Upper bound for the synchronous main-sync inside the hook. The harness gives
 *  a UserPromptSubmit hook 60 s by default; a fetch that takes longer than this
 *  is reported and handed to the turn, never allowed to kill the hook. */
const SYNC_TIMEOUT_MS = 45_000;

/**
 * git-sync's own budgets while this hook waits on it (AUD-C004). Its merge may
 * otherwise write for 5 min (git-sync-recover WRITE_TIMEOUT_DEFAULT_MS); the
 * 45 s kill above would then land mid-checkout and leave half the incoming
 * tree plus index.lock behind. With these, git-sync's own kill-and-restore
 * fires first and puts the worktree back.
 *
 * Arithmetic against SYNC_TIMEOUT_MS (AUD-C060) — every number below is a
 * worst-case CEILING, not a typical duration, and the run is sequential (one
 * git-sync process, one git child at a time), so the sums are additive:
 *   - up to 2 fetches (network, credential manager): the parent-chain fetch
 *     of origin/main (git-sync.js FETCH_TIMEOUT_MS) plus its best-effort
 *     `fetch main:main` (capped at 5 s there regardless of this env var,
 *     because that call is pure convenience — never load-bearing).
 *       2 * SYNC_FETCH_TIMEOUT_MS(12s) - 12s(cap, not 2*12) = 12s + 5s = 17s
 *   - local reads (rev-parse/rev-list/diff probes, no network — one round
 *     trip through the read budget covers the realistic worst case of a
 *     single slow probe on a loaded disk): SYNC_READ_TIMEOUT_MS = 5s
 *   - the merge write itself and one recovery write (commit, abort or
 *     restore after a failed merge): 2 * SYNC_WRITE_TIMEOUT_MS(12s) = 24s
 *   A second parent, a conflict path or a slow restore could still add up
 *   past 45s, so the fixed sum is not the guard: git-sync gets the absolute
 *   deadline (DEVOPS_GIT_SYNC_DEADLINE_MS, 2s before the outer kill) and
 *   starts a merge only while the merge plus one recovery write still fit
 *   (git-sync.js outOfTime) — otherwise it skips it and the next sync
 *   retries. A parent segment that does not already have a local branch or
 *   remote-tracking ref (the common `claude/<slug>` layout's `claude`
 *   segment) is skipped WITHOUT a fetch (git-sync.js).
 */
const SYNC_WRITE_TIMEOUT_MS = 12_000;
const SYNC_READ_TIMEOUT_MS = 5_000;
const SYNC_FETCH_TIMEOUT_MS = 12_000;

/**
 * Inline the full note text up to this size. Claude Code replaces hook output over 10,000
 * characters (all UserPromptSubmit hooks joined) with a 2 KB preview, so stay below it.
 *
 * Beyond it the notes are NOT dropped in favour of a bare file pointer — that
 * was how a long queue lost items: the turn was told to read a file, read part
 * of it, and nothing in the context said what was missing. Over the limit the
 * context carries a numbered index of every note plus a mandatory full read, so
 * the count stays checkable even when the text does not fit.
 */
const INLINE_LIMIT = 9000;

/** The text beside the marker is in the prompt already; a long one must not eat the cap. */
const REST_LIMIT = 1500;

/** Per-note excerpt length in the over-limit index. */
const EXCERPT_CHARS = 200;

/** Length of the prompt echo under the ack's headline. */
const ECHO_CHARS = 70;

/**
 * The start of the prompt, quoted — the hook cannot summarize a note, but the
 * first words are enough to tell which prompt landed. '' for an image-only note.
 */
function promptEcho(text) {
  const flat = String(text || '').replace(/\s+/g, ' ').trim();
  if (!flat) return '';
  const chars = Array.from(flat); // code points — never split an emoji's surrogate pair
  return `„${chars.length > ECHO_CHARS ? `${chars.slice(0, ECHO_CHARS).join('').trimEnd()}…` : flat}“`;
}

/**
 * Acknowledgement shown to the user on a blocked (collected) prompt.
 *
 * The harness renders every UserPromptSubmit block as a red "a hook blocked
 * your input" panel — that framing is not ours to change, and blocking IS the
 * mechanism the mode runs on. So the first line says the note landed, and the
 * line under the prompt echo says the red panel is no error.
 *
 * Short on purpose — it shows on EVERY collected prompt: the headline, the
 * prompt echo and the all-clear, an extra line only when it matters (question,
 * near auto-end), a blank line, then the three command lines
 * (`renderCommandLines`). The full mode summary is for activation, rearm and
 * `/do-batch status`.
 *
 * @param {number} count total notes after this one
 * @param {string} marker configured execute marker
 * @param {boolean} question whether the note reads like a question
 * @param {{expiryHours?:number,maxNotes?:number,expiresAt?:string}} [bounds] pinned mode bounds
 * @param {number} [images] pasted images kept with this note
 * @param {string} [text] the collected prompt, echoed so the user can match it
 */
function buildAck(count, marker, question, bounds = {}, images = 0, text = '') {
  const I = B.PANEL_ICONS;
  const echo = promptEcho(text);
  const lines = [`${I.saved} NOTIZ #${count} GESPEICHERT${imageTag(images)}`];
  if (echo) lines.push(`   ${echo}`);
  lines.push('   (rotes Panel = Absicht, kein Fehler)');
  if (question) {
    // Advisory only. The hook never decides what is a question; it just makes a
    // forgotten marker visible instead of silent.
    lines.push(`${I.question} Klang nach Frage — für eine Antwort jetzt: "${marker} " davor.`);
  }
  const notice = B.renderAutoEndNotice({ count, ...bounds });
  if (notice) lines.push(notice);
  lines.push('', B.renderCommandLines({ marker, ...bounds }));
  return lines.join('\n');
}

/** " 🖼️ mit Bild" / " 🖼️ mit 2 Bildern" — '' without images. */
function imageTag(images) {
  if (!(images > 0)) return '';
  return ` ${B.PANEL_ICONS.image} mit ${images === 1 ? 'Bild' : `${images} Bildern`}`;
}

/**
 * Shown when a `/do-batch` invocation arrives that would only switch on a
 * mode that is already on. Blocking it is the point: the user forgot the mode
 * is running, and the answer they need is the summary — not a turn.
 *
 * @param {number} count notes after this prompt
 * @param {string} marker configured execute marker
 * @param {boolean} stored whether the invocation carried text that is now a note
 * @param {{expiryHours?:number,maxNotes?:number}} [bounds]
 */
function buildRearmAck(count, marker, stored, bounds = {}, images = 0) {
  const I = B.PANEL_ICONS;
  // AUD-C057: a kept image is named, never silent.
  const head = stored
    ? `${I.running} Sammelmodus läuft schon — Aufruf als Notiz #${count} abgelegt${imageTag(images)}, kein Fehler.`
    : `${I.running} Sammelmodus läuft schon — Aufruf ignoriert, kein Fehler. ${count} ${count === 1 ? 'Notiz' : 'Notizen'}.`;
  return [head, '', B.renderCommandLines({ marker, ...bounds })].join('\n');
}

/**
 * "Step 0" of the merge context: where the branch stands relative to main.
 *
 * The notes were written blind against whatever the branch was when collection
 * started — often hours ago. Planning against that base is how a merged plan
 * rebuilds what main already has, or conflicts with it at ship time. So the
 * sync result is the FIRST thing the turn reads, before any note.
 *
 * @param {{ran:boolean,output?:string,reason?:string,script?:string}|undefined} sync
 */
function renderSyncLines(sync) {
  const lines = ['SCHRITT 0 — Stand von main im aktuellen Branch:'];
  const script = sync?.script || GIT_SYNC_SCRIPT;
  if (!sync) {
    lines.push(
      `Kein Sync gelaufen. Führe ZUERST aus: node "${script}" --explain — und behandle das`,
      'Ergebnis wie unten beschrieben, bevor du eine Notiz bewertest.',
    );
  } else if (!sync.ran) {
    lines.push(
      `Der Sync konnte im Hook nicht laufen (${sync.reason || 'unbekannt'}).`,
      `Führe ZUERST aus: node "${script}" --explain — erst danach die Notizen prüfen.`,
    );
  } else if (/skipped:/.test(sync.output || '')) {
    // --explain: the sync stepped aside (dirty overlap, detached HEAD, a merge
    // or ship in progress). The branch may be behind main — never report that
    // as "already contained".
    lines.push(`main (bzw. ein Eltern-Branch) wurde NICHT vollständig gemerged: ${sync.output}`);
    if (/fetch of .+ failed|probe failed|behind origin\//.test(sync.output || '')) {
      // AUD-C003: a sync that never reached the remote — the stand of main is
      // UNKNOWN, which is the opposite of "already contained".
      lines.push(
        'Der Stand von main ist UNBEKANNT (Fetch/Prüfung fehlgeschlagen oder lokaler main',
        'hinter dem Remote) — sag NICHT, main sei enthalten.',
      );
    }
    if (/[⚠✗]/.test(sync.output || '')) {
      lines.push('Dazu ein Konflikt oder Fehlschlag: löse ihn ZUERST (merge-safety.md: nie --ours/--theirs).');
    }
    lines.push(
      'Behebe den genannten Grund ZUERST (z. B. WIP committen, Branch auschecken,',
      `laufende Operation abschließen, Netz/Remote prüfen) und führe dann node "${script}" --explain aus —`,
      'erst wenn main drin ist, die Notizen prüfen.',
    );
  } else if (sync.output && /[✓⚠✗]/.test(sync.output)) {
    lines.push(`Der Hook hat main gerade gemerged: ${sync.output}`);
    if (/[⚠✗]/.test(sync.output)) {
      lines.push(
        'Das ist ein Konflikt oder ein Fehlschlag. Löse ihn ZUERST (merge-safety.md:',
        'nie --ours/--theirs), bevor du eine Notiz bewertest — sonst planst du gegen',
        'einen Stand, den es nach dem Merge nicht mehr gibt.',
      );
    }
  } else {
    lines.push(
      sync.output
        ? `main ist bereits enthalten — nichts zu mergen: ${sync.output}`
        : 'main ist bereits enthalten — nichts zu mergen (oder Branch = main, kein Remote).',
    );
  }
  lines.push(
    'Grund: die Notizen wurden gegen den alten Stand geschrieben; geprüft und',
    'umgesetzt werden sie gegen den aktuellen.',
  );
  return lines;
}

/** One line per note: number, timestamp, first EXCERPT_CHARS characters. */
function noteIndexLine(note, i) {
  // Attachment lines stay whole (AUD-C028): a late-matched image exists only in
  // the injected copy, never in batch.md, so a cut excerpt lost it for good.
  const lines = note.text.split('\n');
  const attach = lines.filter(l => /^\s*\[Anhang-Datei\]/.test(l)).map(l => `   ${l.trim()}`);
  const flat = lines.filter(l => !/^\s*\[Anhang-Datei\]/.test(l)).join(' ').replace(/\s+/g, ' ').trim();
  const cut = flat.length > EXCERPT_CHARS ? `${flat.slice(0, EXCERPT_CHARS)} …` : flat;
  return [`#${i + 1} (${note.at}) ${cut}`, ...attach].join('\n');
}

/**
 * Context injected into the merge turn.
 *
 * @param {{at:string,text:string}[]} notes
 * @param {string} rest the user's text after the marker
 * @param {string} notesFile absolute path to the notes file
 * @param {{stale?:boolean,sync?:{ran:boolean,output?:string,reason?:string,script?:string}}} [opts]
 *   stale = the mode had already ended (expired, note cap, or manually off) and
 *   the merge fires off the surviving notes; sync = result of the main-sync
 *   the hook ran before injecting (see `syncMain`)
 */
/** The session locale for the title fallback topic — de when unknown. */
function sessionLocale(sessionId) {
  try { return require('../lib/locale').getLocale(sessionId); } catch { return 'de'; }
}

/**
 * The session-title lines of the merge context (merge.md § Retire). `title`
 * is the current title off the transcript tail: known → the exact stripped
 * title, set in parallel with the turn's first other tool call, or no line at
 * all when it carries no `👉 ➜ 📚 ` (or the legacy `📥 Batch – `; a renamed title wins); unknown
 * (`null` / `undefined`) → the get_session fallback.
 *
 * @param {string|null|undefined} title
 * @returns {string[]}
 */
function retireTitleLines(title, ctx = {}) {
  if (require('../lib/environment').isCloud()) return []; // no sidebar, no session tools
  if (typeof title === 'string') {
    const next = fireTitle(title, ctx);
    if (next === null) return [];
    return [
      '',
      'Session-Titel (nur Desktop-App, einmal): mcp__ccd_session_mgmt__set_session_title',
      `{session_id:"self", title:${JSON.stringify(next)}} in DERSELBEN Nachricht wie dein erster`,
      'anderer Tool-Aufruf (parallel — kein get_session, keine eigene Nachricht).',
      'Nur zurückgestellt (deferred): ToolSearch "select:mcp__ccd_session_mgmt__set_session_title" in diesem Batch,',
      'der Aufruf im nächsten. Fehlt das Tool wirklich oder schlägt er fehl: still überspringen.',
    ];
  }
  return [
    '',
    'Session-Titel: Beginnt er mit "👉 ➜ 📚 " oder dem alten "📥 Batch – " (mcp__ccd_session_mgmt__get_session',
    'self), ersetze genau dieses Präfix durch "⏳ ➜ 🤖 " via mcp__ccd_session_mgmt__set_session_title',
    'self. Nur zurückgestellt (deferred) ist nicht fehlend: dann beide einmal per ToolSearch',
    '"select:mcp__ccd_session_mgmt__get_session,mcp__ccd_session_mgmt__set_session_title" laden, dann aufrufen.',
    'Fehlen die Tools wirklich (Terminal, unbeaufsichtigt) oder schlägt der Aufruf fehl: still überspringen.',
  ];
}

function buildMergeContext(notes, rest, notesFile, opts = {}) {
  const n = notes.length;
  const head = [
    `[do-batch] Der Nutzer hat ${n} Notiz(en) gesammelt und löst jetzt die Umsetzung aus.`,
    `Notizdatei: ${notesFile}`,
    ...(opts.others ? [`In der Datei stehen auch ${opts.others} Notiz(en) einer anderen laufenden Session (Kopfzeile mit fremder \`s:\`-Kennung). Sie gehören NICHT zu diesem Plan und bleiben liegen; nenne das in einer Zeile.`] : []),
  ];
  if (opts.stale) {
    head.push(
      'Der Sammelmodus war zu diesem Zeitpunkt bereits beendet (abgelaufen, Notizlimit',
      'erreicht oder manuell aus). Die Notizen leben weiter und werden jetzt umgesetzt —',
      'sag das dem Nutzer in einer Zeile, statt es zu verschweigen.',
    );
  }
  head.push('', ...renderSyncLines(opts.sync));
  head.push(
    '',
    `PFLICHT — Vollständigkeit. Es sind ${n} Notizen. Bevor du planst, schreibe eine`,
    `Abdeckungsliste mit GENAU ${n} Zeilen, #1 bis #${n}, jede mit einer Disposition:`,
    'übernommen · zusammengeführt mit #x · Konflikt mit #x · nicht machbar (Grund) ·',
    'Frage (wird zuerst beantwortet) · Skill-Auftrag (<skill>). Nennt eine Notiz einen',
    'Skill-Trigger, auch verkürzt ("und devops backlog"), ist sie ein Auftrag, keine',
    'Frage: den Skill starten, unabhängig vom Plan als eigene Session (initiation',
    '"user_asked", [devops:handoff] im Brief — sie gehört zum Auftrag).',
    'Eine Notiz ohne eigene Zeile ist ein Fehler,',
    'kein Kürzen. Prüfe die Zeilenzahl gegen die Zahl oben, bevor du weitermachst.',
    '',
    'Anhänge gehören zu ihrer Notiz. Zeilen "[Anhang]" und "[Anhang-Datei]" innerhalb',
    'einer Notiz beschreiben genau diese Notiz — nie ein eigenes Thema, nie einer',
    'anderen Notiz zugeordnet. Wo eine "[Anhang-Datei]" existiert, sieh sie dir an,',
    'bevor du die Notiz bewertest. Jede "[Anhang-Datei]"-Zeile wandert WÖRTLICH in',
    'das Bündel ihrer Notiz und von dort in den Prompt des Agents, der es umsetzt —',
    'mit dem Auftrag, die Datei vor jeder Änderung per Read zu öffnen. Die',
    '"[Anhang]"-Beschreibung ersetzt das Bild nicht.',
    '',
    'Arbeite NICHT die Notizen einzeln ab. Gehe so vor:',
    '1. Führe die Notizen zu EINEM Gesamtvorhaben zusammen.',
    '2. Prüfe die Machbarkeit gegen den echten Code, bevor du planst.',
    '2b. Baue daraus still (keine Freigabefrage) einen Bündel-Plan (do-batch 4.4):',
    '   JEDES konkrete Detail jeder Notiz bleibt drin (Schwellen, Beispiele, Timings,',
    '   Wortlaut). Die Arbeit wird in Bündel geteilt, die parallel laufen und keine Datei',
    '   teilen. Ein Bündel pro inhaltlichem BEREICH (Screen/Flow, Subsystem), nicht pro',
    '   Notiz: alle Notizen eines Bereichs in ein Bündel; Richtwert 2–6 Bündel bei 5–15',
    '   Notizen, einen Bereich mit mehr als ~6 Notizen entlang einer Naht teilen. Jedes',
    '   Bündel nennt Notizen, eigene Dateien, Schnittstellen, Reihenfolge, Prüfung und',
    '   "Befunde:" — was die Machbarkeitsprüfung für dieses Bündel schon gefunden hat',
    '   (Datei:Zeile, Ansatz, Fallen), damit der umsetzende Agent nicht neu sucht.',
    '   Das gilt für BEIDE Wege, Concept wie Umsetzung.',
    '3. Liste Widersprüche EINZELN auf ("#2 wollte rot, #6 blau") statt sie still',
    '   nach "später gewinnt" aufzulösen. Unmögliche Punkte werden benannt,',
    '   nicht umgangen.',
    '4. Lege Abdeckungsliste und Plan vor und übergib ihn OHNE eigene Freigabefrage an',
    '   GENAU EINEN Skill (do-batch Step 4.6) — du setzt selbst nichts um:',
    '   - Skill devops:auto-concept mit --from=do-batch, wenn noch eine Entscheidung offen ist:',
    '     2+ Konflikte oder einer ohne vertretbaren Default, eine Notiz will Analyse/',
    '     Vergleich/Concept statt Änderung, eine offene Design-Wahl, ein unmachbarer',
    '     Punkt mit abhängigen Punkten, 2+ Ansatz-Gabelungen. Im Zweifel auto-concept.',
    '   - sonst Skill devops:do-run mit --from=do-batch (do-run überspringt dann "Was?").',
    '   Vorher: archiveNotes(cwd) aus hooks/lib/batch-state.js (archivieren, nie',
    '   löschen) und den archivierten Pfad in die Übergabe schreiben. Die Übergabe',
    '   trägt den Abschnitt "Bündel:" (do-batch 4.9). Übergabe-Form (do-batch 4.9):',
    // AUD-C058: the marker path never loads the skill, so the template has to
    // travel with the context — without it the hand-off body was improvised.
    '     --from=do-batch',
    '     Notizen: <archivierter Pfad>',
    '     Abdeckung: #1 … #N, je eine Zeile, Dispositionen wie oben',
    '     Plan: <der zusammengeführte Plan, jedes Notiz-Detail erhalten>',
    '     Bündel:',
    '       B1 <Bereich> — Notizen #…; besitzt <Dateien/Flächen>; Schnittstellen: <Vertrag mit Bx>; nach: <Bx | —>; Prüfung: <Verifikation>',
    '          Befunde: <Datei:Zeile-Fakten, Ansatz, Fallen aus Schritt 2 | —>',
    '     Konflikte / nicht machbar: <jeder benannt, mit gewähltem Default oder "offen">',
    '     Offene Entscheidungen: <nur auto-concept — die Gabelungen, die dorthin geführt haben>',
    '   Die Übergabe an do-run (--from=do-batch) bzw. auto-concept (--from=do-batch) wird',
    '   per Hook erzwungen: Edits und Commits werden abgelehnt, bis einer der beiden aufgerufen ist.',
    '',
    'Umsetzung ist breit gemeint — Code, Concepting, UI-Concepting, oder auch nur',
    'ein erster Schritt.',
    '',
    'Der Sammelmodus ist mit diesem Prompt automatisch BEENDET. Folgeprompts sind',
    'die Unterhaltung über die Umsetzung und laufen wieder normal — frage NICHT,',
    'ob der Modus aktiv bleiben soll. Nur ein neues /do-batch on sammelt wieder.',
    // The skill's own Step 4.8 says the same, but this path never loads the
    // skill — the marker prompt is the whole trigger. Without this line the
    // sidebar keeps promising a collection that ended with this prompt.
    ...retireTitleLines(opts.title, opts.titleCtx),
  );
  if (rest) {
    head.push(
      '',
      '--- Der Nutzer schreibt zusätzlich zum Auslöser ---',
      rest.length > REST_LIMIT ? `${rest.slice(0, REST_LIMIT)} … (gekürzt: der Text steht vollständig im Prompt selbst)` : rest,
      '--- Ende ---',
      'Das ist Teil des Auftrags, kein Beiwerk. Ist es eine Frage, beantworte sie',
      `ZUERST und mach dann weiter. Enthält es Anforderungen, behandle sie wie Notiz #${n + 1}`,
      'und nimm sie in die Abdeckungsliste auf.',
    );
  }
  head.push('');

  const body = notes.map((x, i) => `--- Notiz #${i + 1} (${x.at}) ---\n${x.text}`).join('\n\n');
  const inline = [...head, body].join('\n');
  if (inline.length <= INLINE_LIMIT) return inline;

  // Over the limit: never emit a context without note content. An index of ALL
  // notes plus a forced full read keeps the count checkable; a bare pointer did
  // not, and that is how items went missing.
  const fixed = [
    ...head,
    `Die Notizen sind zu umfangreich für die vollständige Injektion (${inline.length} Zeichen).`,
    `Lies ${notesFile} VOLLSTÄNDIG, bevor du irgendetwas planst. Unten steht nur ein`,
    'gekürzter Index — er ersetzt den Notiztext nicht, er macht nur prüfbar, ob du',
    'alles hast.',
    '',
    `--- Index aller ${n} Notizen (gekürzt) ---`,
  ];
  const budget = INLINE_LIMIT - fixed.join('\n').length - 200;
  const shown = [];
  let used = 0;
  for (const [i, note] of notes.entries()) {
    const line = noteIndexLine(note, i);
    if (used + line.length + 1 > budget) break;
    shown.push(line);
    used += line.length + 1;
  }
  const out = [...fixed, ...shown];
  if (shown.length < n) {
    // No silent cap: a truncated index that looks complete is the same failure
    // as a dropped note.
    out.push(`… #${shown.length + 1} bis #${n} sind hier NICHT gelistet — hol sie aus der Datei.`);
    // Their image lines may exist only here (late-matched), never in the file.
    const rest = notes.slice(shown.length).flatMap((note, k) => note.text.split('\n')
      .filter(l => /^\s*\[Anhang-Datei\]/.test(l))
      .map(l => `#${shown.length + k + 1} ${l.trim()}`));
    if (rest.length) out.push('Anhänge dieser Notizen (stehen NICHT in der Datei):', ...rest);
  }
  return out.join('\n');
}

/**
 * Injected when the marker fires but the queue parses to nothing.
 *
 * Exiting silently here was data loss disguised as a normal turn: the model saw
 * a bare `los mach jetzt` with no context and truthfully answered that it had no
 * notes, while `.claude/batch.md` sat there with ten. Anything that can make the
 * parse fail — a manual edit, a destroyed separator, an editor's CRLF — has to
 * end in a report naming the file, not in a confident denial.
 */
function buildEmptyQueueNotice(notesFile, exists, bytes, marker) {
  const lines = [
    `[do-batch] Der Ausführungs-Marker "${marker}" wurde erkannt, aber aus der`,
    `Notizdatei ließ sich KEINE Notiz lesen: ${notesFile}`,
    `Datei vorhanden: ${exists ? `ja (${bytes} Bytes)` : 'nein'}`,
    '',
  ];
  if (exists && bytes > 0) {
    lines.push(
      'Sag dem Nutzer NICHT, es gebe keine Notizen. Die Datei hat Inhalt, nur der',
      'Parser findet darin keine Trenner (manuell editiert, Trennzeile zerstört).',
      'Der Sammelmodus ist mit diesem Prompt BEENDET — Folgeprompts laufen normal, sonst',
      'würde deine Rückfrage als Notiz verschluckt. Sag das dem Nutzer in einer Zeile.',
      'Vorgehen:',
      '1. Lies die Datei roh und vollständig.',
      '2. Steht dort Inhalt, benutze ihn als Notizen und führe den Merge normal durch',
      '   (zusammenführen, Machbarkeit prüfen, Widersprüche einzeln nennen, Plan zur',
      '   Freigabe). Sag in einer Zeile, dass die Datei repariert werden sollte.',
      '3. Ist sie wirklich leer, sag genau das — mit dem Pfad.',
    );
  } else {
    lines.push(
      'Die Warteschlange ist tatsächlich leer. Sag das mit dem Pfad dazu und dass der',
      'Sammelmodus weiter aktiv ist — er wurde nicht beendet. Bearbeite den Prompt',
      'ansonsten normal.',
    );
  }
  return lines.join('\n');
}

/**
 * Injected when a prompt carrying an attachment arrives while collecting.
 *
 * Such a prompt cannot be blocked — the harness erases blocked prompts, and an
 * erased screenshot is unrecoverable. So it passes through, and used to leave no
 * trace at all: the model acted on it immediately (the one thing the mode exists
 * to prevent) and the merge never learned it happened. The image, the whole
 * reason the note was written, was gone by merge time.
 *
 * The turn is the only place that can fix this, because the turn is the only
 * place the attachment is actually visible. So it is told to describe it into
 * the note while it can still see it.
 */
function buildAttachmentGuard(marker, refs) {
  const lines = [
    '[do-batch] Sammelmodus ist AKTIV, aber dieser Prompt trägt einen Anhang',
    '(Bild, eingefügten Text oder @Datei) und konnte deshalb nicht automatisch',
    'abgelegt werden: ein blockierter Prompt wird aus der UI gelöscht, ein',
    'Screenshot wäre unwiederbringlich weg.',
    '',
    'Setze NICHTS davon um — nicht planen, nicht recherchieren, keinen Code dafür',
    'lesen. Lege den Prompt stattdessen JETZT als Notiz ab:',
    '',
    '1. Notiztext = der Prompt-Text WÖRTLICH, unverändert.',
    '2. Danach eine Zeile "[Anhang] <sachliche Beschreibung>". Du siehst den Anhang',
    '   in diesem Turn — beim Merge ist er nicht mehr im Kontext. Die Beschreibung',
    '   muss die Notiz ohne den Anhang verständlich machen: was ist zu sehen, was',
    '   ist daran das Problem.',
  ];
  if (refs.length) {
    lines.push(`3. Zusätzlich je eine Zeile "[Anhang-Datei] <pfad>". Bekannt: ${refs.join(', ')}`);
  } else {
    lines.push(
      '3. Ist ein Pfad bekannt (@Datei, gespeicherter Screenshot), zusätzlich eine',
      '   Zeile "[Anhang-Datei] <pfad>". Ist keiner bekannt, schreib KEINE',
      '   Platzhalterzeile — der Merge holt das Bild aus dem Sitzungsprotokoll und',
      '   ordnet es über den Notiztext zu (deshalb Schritt 1: WÖRTLICH).',
    );
  }
  lines.push(
    '4. Speichern — eine Notiz, ein Aufruf (Text über stdin im gequoteten Heredoc, nie in Shell-Anführungszeichen;',
    '   Befehl, Notiztext und die Endzeile NOTE stehen ohne Einrückung in Spalte 0):',
    '',
    `node -e "require(process.argv[1]).appendNote(process.cwd(), require('fs').readFileSync(0, 'utf8'), undefined, { sessionId: process.env.CLAUDE_CODE_SESSION_ID })" "${STATE_MODULE}" <<'NOTE'`,
    '<notiztext>',
    'NOTE',
    '',
    '5. Antworte mit EINER Zeile: Notiz #<n> gespeichert, Anhang beschrieben.',
    '',
    `Alles Weitere bleibt gesammelt. "${marker} <text>" startet später die Umsetzung.`,
  );
  return lines.join('\n');
}

/**
 * Guard injected when the prompt that ACTIVATES collect mode already carries the
 * user's first observations.
 *
 * That prompt is the one prompt the mode can never catch: collection is armed by
 * the turn it starts, so the hook sees it while the mode is still off and has to
 * let it through. What used to happen then is the whole failure mode of the
 * feature — the model reads actionable text, starts working it, skips the
 * marker dialog, and the notes are never filed. The mode ends up ON and EMPTY
 * while the work it was supposed to defer is already half-done.
 *
 * Guidance, not enforcement: the hook cannot store the text itself (nothing has
 * activated yet, and a "note" written for a question ABOUT the mode would be
 * corruption), so it states the rule in the turn where the decision is made.
 */
function buildActivationGuard(copies = []) {
  const lines = [
    '[do-batch] Dieser Prompt startet den Sammelmodus UND trägt zusätzlichen Inhalt.',
    '',
    'Der Inhalt neben der Aktivierung ist NOTIZ, nicht Auftrag:',
    '1. Setze nichts davon um. Nicht planen, nicht recherchieren, nicht den Code',
    '   dafür lesen — der Modus existiert genau dafür, dass das später und',
    '   gebündelt passiert.',
    '2. Überspringe KEINEN Schritt des do-batch-Skills. Die Marker-Rückfrage',
    '   (AskUserQuestion, Step 2.1) kommt zuerst, auch wenn der Prompt schon',
    '   Arbeit beschreibt. Ein Prompt voller Aufgaben ist kein Grund, den Dialog',
    '   zu überspringen — er ist der Grund, warum es ihn gibt.',
    '3. Nach dem Aktivieren: lege den Inhalt WÖRTLICH als erste Notiz ab',
    '   (`appendNote` aus hooks/lib/batch-state.js, Step 2.4) und nenne die',
    '   Notizzahl im Bestätigungsblock. Trägt der Prompt einen Anhang, beschreibe',
    '   ihn in derselben Notiz als "[Anhang] <Beschreibung>" — beim Merge ist er',
    '   nicht mehr sichtbar.',
    '',
    'Falls dieser Prompt den Modus gar nicht aktiviert — eine Frage ÜBER den',
    'Modus, ein Status, /do-batch off, oder einfach ein Satz, in dem der',
    'Sammelmodus nur vorkommt —, ignoriere diesen Hinweis vollständig und',
    'bearbeite den Prompt normal. Die Erkennung ist eine Heuristik.',
  ];
  if (copies.length) {
    lines.push(
      '',
      'Das eingefügte Bild ist bereits gesichert. Hänge diese Zeile(n) WÖRTLICH an die',
      'erste Notiz an, damit der Merge es sieht:',
      B.attachmentFileLines(copies),
    );
  }
  return lines.join('\n');
}

/** How long a collected prompt waits for the harness to write its pasted
 *  image. The file lands within milliseconds of the submit (#490), usually
 *  before this hook has even started. Only sessions that have an images folder
 *  at all pay the wait; a found image costs one extra read to confirm the set. */
const IMAGE_WAIT_MS = 300;
const IMAGE_POLL_MS = 150;

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Copy the images pasted into THIS prompt next to the notes (#490). The
 * Desktop app sends them as separate content blocks — no `[Image #N]` in the
 * text, no attachment key in the hook input — so the harness's per-session
 * images folder is the only place they exist. Never throws: an image problem
 * must not cost the note.
 *
 * @returns {string[]} absolute paths of the copies
 */
function captureNoteImages(cwd, sessionId, at) {
  try {
    const dirs = B.sessionImageDirs(sessionId);
    if (!dirs.length) return [];
    let prev = null;
    for (let waited = 0; ; waited += IMAGE_POLL_MS) {
      const hits = B.imagesNear(cwd, sessionId, at, { dirs });
      const sig = hits.map(h => `${h.file}:${h.size}`).sort().join('|');
      // Take the set once two reads agree: a second image pasted into the same
      // prompt joins it, and a file still being written changes its size.
      if (hits.length && sig === prev) return B.claimImages(cwd, hits, at);
      if (waited >= IMAGE_WAIT_MS) return B.claimImages(cwd, hits, at);
      prev = hits.length ? sig : null;
      sleepSync(IMAGE_POLL_MS);
    }
  } catch {
    return [];
  }
}

/**
 * Merge-time fallback (#490): images of this session no note has taken yet —
 * written after their note's hook looked, or collected by an older plugin —
 * go to the NEAREST note (`assignImagesToNotes`). A match beyond the certain
 * window says so on its line, so the merge checks it instead of trusting it.
 * One scan for all notes.
 *
 * Second source: images that never reached the harness's images folder — a
 * prompt sent while a turn was running (queued) — are decoded from the session
 * transcript and matched to the note by its TEXT (`matchRescuedToNotes`).
 *
 * Every line found here is also written into `.claude/batch.md` (only lines are
 * appended, nothing the user wrote changes), so the archived collection names
 * the image the merge opened.
 */
function attachLateImages(cwd, sessionId, notes, markerAt, transcriptPath) {
  if (!notes.length) return notes;
  const extra = new Map();
  const add = (i, lines) => extra.set(i, [...(extra.get(i) || []), ...lines]);
  try {
    const dirs = B.sessionImageDirs(sessionId);
    if (dirs.length) {
      const byNote = B.assignImagesToNotes(notes, B.unclaimedImages(cwd, dirs), markerAt);
      notes.forEach((note, i) => {
        const matched = (byNote.get(i) || []).sort((a, b) => a.img.mtimeMs - b.img.mtimeMs);
        if (!matched.length) return;
        const noteMs = Date.parse(note.at);
        const copies = B.claimImages(cwd, matched.map(m => m.img), noteMs);
        add(i, copies.map((copy, k) => (B.isCertainImageGap(matched[k].img.mtimeMs, noteMs)
          ? `[Anhang-Datei] ${copy}`
          : `[Anhang-Datei] ${copy} (per Zeitstempel zugeordnet, ${Math.round(matched[k].gapMs / 1000)} s Abstand — prüfen, ob das Bild zu dieser Notiz passt)`)));
      });
    }
  } catch { /* the folder path is best effort */ }
  try {
    if (transcriptPath && notes.some(n => B.noteLacksImageFile(n))) {
      const rescued = B.rescueTranscriptImages(cwd, transcriptPath);
      for (const [i, files] of B.matchRescuedToNotes(notes, rescued)) {
        add(i, files.map(f => `[Anhang-Datei] ${f} (aus dem Sitzungsprotokoll gerettet — über den Prompt-Text zugeordnet)`));
      }
    }
  } catch { /* the transcript path is best effort */ }
  if (!extra.size) return notes;
  return notes.map((note, i) => {
    const lines = extra.get(i);
    if (!lines) return note;
    try { B.addNoteLines(cwd, note.at, lines); } catch { /* the injected copy still carries them */ }
    return { ...note, text: `${note.text}\n${lines.join('\n')}` };
  });
}

/**
 * Merge the parent chain (main) into the current branch, synchronously.
 *
 * Runs `scripts/git-sync.js` exactly as the session-start cron does, minus the
 * detachment: the merge turn needs the result NOW, as context, not on the next
 * prompt. Silent output means nothing to merge (or no repo / no remote / on
 * main) — git-sync only speaks when it did or could not do something.
 *
 * Never throws. A sync that cannot run is reported so the turn runs it itself;
 * it must not cost the notes their turn.
 *
 * @param {string} cwd
 * @returns {{ran:boolean,output?:string,reason?:string,script:string}}
 */
function syncMain(cwd) {
  const script = GIT_SYNC_SCRIPT;
  if (process.env.DEVOPS_BATCH_NO_SYNC) return { ran: false, reason: 'DEVOPS_BATCH_NO_SYNC gesetzt', script };
  const env = { ...process.env };
  // The background spawner routes output into a result file; here stdout IS
  // the result.
  delete env.DEVOPS_GIT_SYNC_RESULT_FILE;
  env.DEVOPS_GIT_SYNC_WRITE_TIMEOUT_MS = String(SYNC_WRITE_TIMEOUT_MS);
  env.DEVOPS_GIT_SYNC_TIMEOUT_MS = String(SYNC_READ_TIMEOUT_MS);
  env.DEVOPS_GIT_SYNC_FETCH_TIMEOUT_MS = String(SYNC_FETCH_TIMEOUT_MS);
  env.DEVOPS_GIT_SYNC_DEADLINE_MS = String(Date.now() + SYNC_TIMEOUT_MS - 2000);
  try {
    // --explain: a skipped sync must say so, or it reads as "up to date".
    const out = execFileSync(process.execPath, [script, '--explain'], {
      cwd,
      env,
      encoding: 'utf8',
      timeout: SYNC_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    return { ran: true, output: String(out || '').trim(), script };
  } catch (err) {
    const killed = Boolean(err && (err.killed || err.code === 'ETIMEDOUT'));
    let reason = killed
      ? `Timeout nach ${SYNC_TIMEOUT_MS / 1000} s`
      : String(err && err.message || err).split('\n')[0];
    if (killed) {
      const left = leftoverMerge(cwd);
      if (left) reason += ` — ${left}`;
    }
    return { ran: false, reason, script };
  }
}

/**
 * What a sync killed from outside may have left behind: git's index.lock or an
 * unfinished merge. Named so the turn repairs it instead of re-running a sync
 * that would refuse (project memory: killed fast-forward repair). '' when clean
 * or unreadable. Bounded: one git call, 3 s.
 */
function leftoverMerge(cwd) {
  try {
    const gitDir = execFileSync('git', ['rev-parse', '--absolute-git-dir'], {
      cwd, encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
    }).trim();
    const found = [];
    if (fs.existsSync(path.join(gitDir, 'index.lock'))) found.push('index.lock');
    if (fs.existsSync(path.join(gitDir, 'MERGE_HEAD'))) found.push('MERGE_HEAD');
    if (!found.length) return '';
    return `HALBFERTIGER MERGE: ${found.join(' + ')} in ${gitDir} liegt noch. Prüfe \`git status\` gegen HEAD `
      + '(halb ausgecheckte Dateien zurück mit `git checkout HEAD -- <pfad>`), entferne index.lock nur, '
      + 'wenn kein git-Prozess mehr läuft, dann den Sync erneut ausführen';
  } catch {
    return '';
  }
}

/**
 * Fire the merge: sync main, inject every note, then end collection.
 * @param {{cwd:string,text:string,marker:string,modeActive:boolean,sessionId?:string}} ctx
 * @param {{buildMergeContext?:Function, write?:Function}} [deps] test seam
 */
function fireMerge({ cwd, text, marker, modeActive, sessionId, transcriptPath, rest: restOverride, adopt = false }, deps = {}) {
  const build = deps.buildMergeContext || buildMergeContext;
  const write = deps.write || ((s) => process.stdout.write(s));
  // Only this session's notes (#1492). `/do-batch go` without any of its own takes the others' over on purpose.
  let split = B.splitNotes(cwd, sessionId);
  if (adopt && !split.mine.length && split.others.length) {
    B.adoptNotes(cwd, sessionId);
    split = B.splitNotes(cwd, sessionId);
  }
  const others = split.others.length;
  const notes = attachLateImages(cwd, sessionId, split.mine, Date.now(), transcriptPath);
  if (notes.length === 0 && others) {
    write(`[do-batch] Nicht gemerged: diese Session hat keine eigenen Notizen; ${others} Notiz(en) gehören einer anderen laufenden Session in diesem Ordner. Sag das in einer Zeile; \`/do-batch go\` übernimmt sie hierher.\n`);
    return;
  }
  if (notes.length === 0) {
    // Nothing parsed. Never a silent exit — see buildEmptyQueueNotice.
    let exists = false;
    let bytes = 0;
    try { bytes = fs.statSync(B.notesPath(cwd)).size; exists = true; } catch { /* absent */ }
    if (modeActive || (exists && bytes > 0)) {
      write(`${buildEmptyQueueNotice(B.notesPath(cwd), exists, bytes, marker)}\n`);
    }
    // AUD-C029: a file with content the parser cannot read is merged by hand
    // this turn — collection must end here, or the turn's own follow-up
    // (the user's answer) is swallowed as a note. A truly empty queue keeps
    // the mode armed: the user just fired early.
    if (exists && bytes > 0) { try { B.deactivate(cwd, { sessionId }); } catch { /* best effort */ } }
    return;
  }
  const rest = typeof restOverride === 'string' ? restOverride : B.stripMarker(text, marker);
  // Before the notes are even shown: bring main in. The plan is checked against
  // the code as it is now, not as it was when the first note was written.
  const sync = syncMain(cwd);
  // The title off the transcript tail, so the context names the exact value
  // (no get_session round trip); null → the get_session fallback.
  const title = readCurrentTitle(transcriptPath || undefined);
  write(`${build(notes, rest, B.notesPath(cwd), { stale: !modeActive, others, sync, title, titleCtx: { lang: sessionLocale(sessionId), cwd } })}\n`);
  // The hand-off is enforced, not hoped for: pre.run.contract refuses edits and
  // commits until do-run / auto-concept is invoked (run-contract spec E).
  // H-B15: written only AFTER the context went out — a merge context that
  // failed to build must not leave the model gated by a plan it never saw.
  try { require('../lib/run-contract').markBatchHandoff(cwd, { sessionId }); } catch { /* advisory */ }
  // Firing the merge ENDS collection. What follows is the conversation about
  // the implementation — approvals, answers to Claude's questions, course
  // corrections — and collecting those is actively wrong: they are blocked,
  // erased and answered by nobody. Re-arming is an explicit `/do-batch on`.
  // Another live session that collects here keeps its mode.
  B.deactivate(cwd, { sessionId });
}

/** The thread's id that a replaced container keeps. */
const cloudSession = (hook) => process.env.CLAUDE_CODE_REMOTE_SESSION_ID || hook.session_id || '';

/**
 * Answer a stored prompt. On the computer the prompt is blocked, the panel shows `message`.
 * In a cloud thread a blocked prompt and its panel reach nobody: the turn runs instead and
 * confirms in the thread, and the notes get a copy outside the container.
 * `stored: false`: the prompt was a bare `/do-batch` or `help`. It filed nothing, so the turn
 * only posts the answer and must not say anything was kept.
 */
function answerStored(hook, message, cwd, { stored = true } = {}) {
  const { isCloud } = require('../lib/environment');
  if (!isCloud() || !require('../lib/project-thread').isThread(hook)) blockPrompt(message);
  if (!stored) {
    process.stdout.write([
      '[do-batch] Collect mode: this prompt only called the command. It is NOT a note and nothing was stored; never say it was. Do not start other work: no plan, no research, no edits. No other devops hint of this prompt applies.',
      'Post the text below in the thread with mcp__hearthbot__post_message, unchanged:',
      message,
    ].join('\n') + '\n');
    process.exit(0);
  }
  let copy = '';
  try { copy = B.shareNotes(cwd, undefined, cloudSession(hook)); } catch { /* the container's own file stays */ }
  process.stdout.write([
    '[do-batch] Collect mode: this prompt is a NOTE and already stored. Do NOT act on it: no plan, no research, no edits. No other devops hint of this prompt applies.',
    'Confirm it in the thread: mcp__hearthbot__react with 📥 on the message, then mcp__hearthbot__no_reply_needed. Only when the text below answers a question of the person, post it with mcp__hearthbot__post_message instead:',
    message,
    copy ? `Copy that outlives this container: ${copy}` : 'The notes live only in this container: say so once in the thread.',
  ].join('\n') + '\n');
  process.exit(0);
}

let inputData = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', d => { inputData += d; });
process.stdin.on('end', () => {
  let hook;
  try { hook = JSON.parse(inputData); } catch { process.exit(0); }

  // A coordinator note (or another thread's message) is a colleague's turn: not the user's
  // note to collect, not a prompt that advances the activity clock. It runs untouched.
  try {
    const thread = require('../lib/project-thread');
    if (thread.isColleagueOrigin(thread.promptFields(hook).prompt_origin)) process.exit(0);
  } catch { /* classification trouble never swallows a prompt */ }

  // Field name varies across hook types in this codebase — cover all three.
  // Reading only `user_message` would yield '' here and destroy every prompt.
  const text = hook.prompt || hook.user_message || hook.message || '';
  const cwd  = hook.cwd || process.cwd();

  try {
    if (require('../lib/environment').isCloud() && !B.isMachinePrompt(text)) B.restoreNotes(cwd, cloudSession(hook));
  } catch { /* the shared copy stays where it is */ }

  let modeActive;
  let marker;
  let verdict;
  let foreign = false;
  try {
    modeActive = B.isCollecting(cwd, hook.session_id, text);
    marker = B.effectiveMarker(cwd);
    foreign = B.isForeignSession(cwd, hook.session_id);
    verdict = B.classify({ text, hookInput: hook, marker, modeActive, foreign });
  } catch {
    process.exit(0); // never let a classification bug swallow a prompt
  }

  // The session that collects owns the queue (#841). Claimed on collect/rearm
  // and for a mode the skill activated without a session id.
  try {
    if (modeActive && (verdict === 'collect' || verdict === 'rearm' || !B.readMode(cwd)?.sessionId)) {
      B.claimMode(cwd, hook.session_id);
    }
  } catch { /* advisory */ }

  // A real user prompt advances the clock the watchdog reads whatever happens to
  // it next, so a later activation starts from a truthful timestamp.
  try { if (!B.isMachinePrompt(text)) B.touchActivity(cwd); } catch { /* non-fatal */ }

  if (verdict === 'foreign') {
    // A marker word in a session that did not collect these notes (#841): the
    // prompt is the user's own, so it runs untouched — no merge, no hand-off
    // gate. A mode still active is its owner's live collection: leave it be.
    // Otherwise the notes are orphaned: archive (never delete) and say where.
    if (B.hasLeft(cwd, hook.session_id)) process.exit(0); // it has merged its own; the rest is the other session's
    const others = (() => { try { return B.splitNotes(cwd, hook.session_id).others.length; } catch { return 0; } })();
    if (!modeActive && !others) {
      try {
        const dest = B.archiveNotes(cwd, undefined, undefined, { sessionId: hook.session_id });
        if (dest) {
          B.deactivate(cwd, { sessionId: hook.session_id });
          process.stdout.write(`[do-batch] Notizen einer anderen Session archiviert (nicht gemerged): ${dest} — \`/do-batch go\` übernimmt sie bewusst.\n`);
        }
      } catch { /* advisory — the prompt still runs */ }
    } else {
      // Silent, the person would believe the merge fired on an empty queue.
      try {
        const n = B.countNotes(cwd);
        if (n) process.stdout.write(`[do-batch] Nicht gemerged: der Sammelmodus gehört jetzt einer anderen Session in diesem Ordner (${n} Notiz(en)). Sag das in einer Zeile; \`/do-batch go\` übernimmt sie hierher.\n`);
      } catch { /* advisory */ }
    }
    process.exit(0);
  }

  if (verdict === 'execute') {
    // Reached with the mode off as well: an expired or note-capped mode must not
    // strand the notes it collected.
    // `/do-batch go <text>` fires the same merge (AUD-C027); its residue is
    // the text beside the trigger, as after a marker.
    let rest;
    let adopt = false;
    try { const inv = B.parseBatchCommand(text); if (inv?.route === 'go') { rest = inv.residue; adopt = true; } } catch { /* marker path */ }
    try { fireMerge({ cwd, text, marker, modeActive, sessionId: hook.session_id || null, transcriptPath: hook.transcript_path || null, rest, adopt }); } catch { /* non-fatal — the turn still runs */ }
    process.exit(0);
  }

  // Mode bounds as pinned at activation — the summary must quote what is in
  // force, not the config default a later edit may have changed.
  let bounds = {};
  try {
    const mode = B.readMode(cwd);
    if (mode?.startedAt && mode?.expiresAt) {
      const h = (Date.parse(mode.expiresAt) - Date.parse(mode.startedAt)) / 3600_000;
      if (Number.isFinite(h) && h > 0) bounds.expiryHours = Math.round(h * 10) / 10;
    }
    if (mode?.maxNotes) bounds.maxNotes = mode.maxNotes;
    if (mode?.expiresAt) bounds.expiresAt = mode.expiresAt;
  } catch { /* defaults */ }

  if (verdict === 'rearm') {
    // `/do-batch`, `/do-batch on` or `/do-batch <text>` while the
    // mode is already on. Store the residue (if any) and answer with the mode
    // summary — blocked, so it costs nothing. The exits never land here.
    try {
      const inv = B.parseBatchCommand(text);
      if (inv?.route === 'help') {
        // Static text — the long form of the summary. Nothing to store.
        answerStored(hook, B.renderHelp({ marker, ...bounds }), cwd, { stored: false });
      }
      const residue = B.stripHarnessBlocks(inv?.residue || '');
      // An image pasted with `/do-batch <text>` belongs to that note too (#490);
      // an image alone still makes a note, so it is not lost with the prompt.
      const now = Date.now();
      const copies = captureNoteImages(cwd, hook.session_id, now);
      const noteText = [residue, copies.length ? B.attachmentFileLines(copies) : ''].filter(Boolean).join('\n');
      const before = B.countOwnNotes(cwd, hook.session_id);
      const count = noteText ? B.appendNote(cwd, noteText, now, { sessionId: hook.session_id }) : before;
      if (noteText && count <= before) {
        // Nothing landed — blocking would erase the text with no note (AUD-C006).
        process.stderr.write('[do-batch] Aufruf konnte nicht als Notiz gespeichert werden — Skill übernimmt.\n');
        process.exit(0);
      }
      answerStored(hook, buildRearmAck(count, marker, Boolean(noteText), bounds, copies.length), cwd, { stored: Boolean(noteText) });
    } catch (err) {
      // Could not store — let the skill handle it, as before this branch existed.
      process.stderr.write(`[do-batch] Aufruf konnte nicht abgefangen werden (${err.message}) — Skill übernimmt.\n`);
      process.exit(0);
    }
  }

  if (verdict === 'passthrough') {
    if (modeActive) {
      // The only user prompts that reach here while collecting carry an
      // attachment; machine prompts and expanded commands never need a guard.
      try {
        if (B.hasAttachment(text, hook)) {
          process.stdout.write(`${buildAttachmentGuard(marker, B.attachmentRefs(text, hook))}\n`);
        }
      } catch { /* advisory only */ }
      process.exit(0);
    }
    // Mode off. The one prompt collection can never catch is the one that turns
    // it on — when it also carries work, say so before the model starts doing it.
    // Machine turns (task notifications, crons) are never an activation, even
    // when they quote "/do-batch …" (AUD-051).
    if (B.isMachinePrompt(text)) process.exit(0);
    try {
      const act = B.detectActivation(text);
      if (act.activating && act.carriesContent) {
        // AUD-C032: an image pasted with the activating prompt is taken NOW;
        // waiting for the merge's late match lost it once note #1 was filed
        // more than a minute later.
        const copies = captureNoteImages(cwd, hook.session_id, Date.now());
        process.stdout.write(`${buildActivationGuard(copies)}\n`);
      }
    } catch { /* advisory only — never let this cost a turn */ }
    process.exit(0);
  }

  // verdict === 'collect' — block the prompt and store it, together with any
  // image pasted into it in the Desktop app (#490).
  try {
    const now = Date.now();
    const copies = captureNoteImages(cwd, hook.session_id, now);
    // The note holds only the person's text: harness <system-reminder> blocks are cut (shared rule with the mod's writer).
    const noteText = [B.stripHarnessBlocks(text), copies.length ? B.attachmentFileLines(copies) : ''].filter(Boolean).join('\n');
    if (!noteText) {
      // AUD-C006: an image-only Desktop prompt whose image was not found in
      // time. Blocking would erase it with nothing stored — let it through
      // with the attachment guard, so the turn files it while it sees it.
      process.stdout.write(`${buildAttachmentGuard(marker, [])}\n`);
      process.exit(0);
    }
    const before = B.countOwnNotes(cwd, hook.session_id);
    const count = B.appendNote(cwd, noteText, now, { sessionId: hook.session_id });
    if (count <= before) {
      process.stderr.write('[do-batch] Notiz konnte nicht gespeichert werden — Prompt läuft normal weiter.\n');
      process.exit(0);
    }
    answerStored(hook, buildAck(count, marker, B.looksLikeQuestion(text), bounds, copies.length, text), cwd);
  } catch (err) {
    // Storing failed — blocking now would erase the prompt with nothing kept.
    // Let it through instead; a lost prompt is worse than a missed collection.
    process.stderr.write(`[do-batch] Notiz konnte nicht gespeichert werden (${err.message}) — Prompt läuft normal weiter.\n`);
    process.exit(0);
  }
});

module.exports = {
  buildAck,
  buildRearmAck,
  buildMergeContext,
  retireTitleLines,
  fireMerge,
  renderSyncLines,
  buildActivationGuard,
  buildAttachmentGuard,
  buildEmptyQueueNotice,
  syncMain,
  leftoverMerge,
  SYNC_TIMEOUT_MS,
  SYNC_WRITE_TIMEOUT_MS,
  SYNC_READ_TIMEOUT_MS,
  SYNC_FETCH_TIMEOUT_MS,
  INLINE_LIMIT,
  GIT_SYNC_SCRIPT,
};
