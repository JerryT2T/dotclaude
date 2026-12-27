/**
 * @module guide-handoff
 * @version 0.8.0
 * @description Detection + pending-hint state for stop.guide.handoff —
 *   decides whether the turn's own final answer hands the user a manual,
 *   click-through job on an external website/dashboard instead of invoking
 *   the devops auto-guide skill (formerly web-guide) to drive it live.
 *
 *   Usage data (1 128 sessions, 14.08.-23.09.2026): web-guide (now auto-guide) was invoked 0
 *   times although Claude repeatedly wrote out numbered click-throughs for
 *   Upstash, Discord, Supabase MCP login, … The signal lives in Claude's own
 *   answer, not the user's prompt — stop.guide.handoff passes every
 *   assistant entry of the current turn (lib/skill-invocations
 *   turnAssistantTexts), each cut at the completion card.
 *
 *   A hand-off needs BOTH:
 *     (a) an external service — a known SaaS/dashboard name
 *         (SERVICE_PATTERNS), a known provider domain (`*.vercel.app`, …), or
 *         an http(s) URL that is not excluded. Excluded: localhost/loopback
 *         (the user's own dev server) and every github.com link except
 *         `/settings` pages — PR, issue, commit, blob and the repo's own
 *         links are report links, not a click-through.
 *     (b) user-directed steps, in one of three shapes:
 *         - a numbered list whose items contain a UI verb (de+en: öffnen,
 *           klicken, wählen, anlegen, einloggen, open, click, paste, …), or
 *         - at least two `→` arrows AND a NAMED service (a bare URL is not
 *           enough for the arrow shape), or
 *         - one PROSE sentence naming the service that also contains an
 *           account/credential noun (Account/Konto, API-Token/Key, Bucket,
 *           Secret, OAuth-App, Webhook) AND a user-directed creation verb
 *           (anlegen, erstellen, einrichten, create, set up, generate) —
 *           `hasHandoffSentence`. A sentence where Claude reports having done
 *           it itself ("ich habe … angelegt", "I created …") is excluded.
 *     Prose that merely mentions a service plus a verb does not count.
 *
 *   The completion card's rendered chrome is out of scope: only the text
 *   BEFORE the first ✨✨✨ marker of each entry (card-guard.CARD_MARKER — the
 *   terminal title, or the stand-in card-guard.deliveredCardText builds for a
 *   Desktop card widget) is scanned here. The card's `userFinalTest`/`open`
 *   PAYLOAD (the structured fields passed to `render_completion_card`, not
 *   this rendered text) is scanned separately by `detectCardHandoff`, called
 *   from the MCP completion server so a hit there renders a live "Web-Guide
 *   starten" button instead of only a pending hint.
 *
 *   #1371 (0.8.0): an `open`/`userFinalTest` item that says a credential is
 *   still missing ("bis SENDGRID_API_KEY gesetzt ist") is a website step, too,
 *   although it carries no creation verb (`credentialStep`). With a known
 *   service it counts as a hand-off; without one the card pregate asks the
 *   author to declare it (`unguidedCredentialItem`). `guide: "none"` on an
 *   `open` item declares that no website step is meant.
 *
 *   Pending hint: when the hand-off sits in a turn that already ends with
 *   the card, stop.guide.handoff must not block (that would force a second
 *   card, stop.flow.guard's "card last" contract). It records the service via
 *   lib/guide-pending.js instead (re-exported here); prompt.skill.enforce
 *   turns it into ONE non-mandatory hint on the next real user prompt and
 *   clears it.
 */

const { CARD_MARKER } = require('./card-guard');
const { readSessionFile, sessionFile, writeSessionFile } = require('./session-id');
const { skillInvokedThisTurn } = require('./skill-invocations');
const { PENDING_PREFIX, writePendingHandoff, consumePendingHandoff, buildPendingHint } = require('./guide-pending');

/**
 * Known SaaS / dashboard names Claude has actually handed off to in the
 * scanned session history. Common names (GitHub, Google, AWS, OpenAI,
 * Anthropic) only count with a qualifying word.
 */
const SERVICE_PATTERNS = [
  { name: 'Supabase', re: /\bsupabase\b/i },
  { name: 'Vercel', re: /\bvercel\b/i },
  { name: 'Upstash', re: /\bupstash\b/i },
  { name: 'Cloudflare', re: /\bcloudflare\b/i },
  { name: 'Stripe', re: /\bstripe\b/i },
  { name: 'Firebase', re: /\bfirebase\b/i },
  { name: 'Netlify', re: /\bnetlify\b/i },
  // #1084: hyphenated and German spellings ("Discord-Portal", "Discord
  // Developer-Portal", "Discord-Entwicklerportal") — never bare "discord".
  { name: 'Discord Developer Portal', re: /\bdiscord[-\s]?(?:developer[-\s]?portal|entwickler[-\s]?portal|portal|bot)\b/i },
  { name: 'GitHub Settings', re: /\bgithub\s+settings\b/i },
  { name: 'Google Cloud', re: /\bgoogle\s+cloud\b/i },
  { name: 'AWS Console', re: /\baws\s+console\b/i },
  { name: 'OpenAI Console', re: /\bopenai\s+console\b/i },
  { name: 'Anthropic Console', re: /\banthropic\s+console\b/i },
  // "twitch" alone is an ordinary word and a code topic (embeds, API clients) —
  // only its developer surface counts: the app/client/console or the dev host.
  {
    name: 'Twitch Developer Console',
    re: /\bdev\.twitch\.tv\b|\btwitch[-\s]?(?:apps?|client[-\s]?(?:id|secret)s?|developer|dev\s+console|console)\b|\b(?:apps?|client)\s+(?:at|bei|auf|on)\s+twitch\b/i,
  },
  { name: 'SendGrid', re: /\bsendgrid\b/i },
  { name: 'cron-job.org', re: /\bcron-job\.org\b/i },
  // "Neon" alone is too common a word (colour, sign) — only counts near its
  // Postgres/database context (#519, StretchTimer: Vercel Marketplace → Neon).
  {
    name: 'Neon',
    re: /\bneon\b(?=[\s\S]{0,40}?\b(?:postgres|database|datenbank|db)\b)|\b(?:postgres|database|datenbank|db)\b(?=[\s\S]{0,40}?\bneon\b)/i,
  },
];

/** Every http(s) URL in a text. */
const URL_RE = /https?:\/\/[^\s)>\]"'`]+/gi;

/** Domains of known providers even without a scheme (e.g. `x.supabase.co`). */
const KNOWN_DOMAIN_RE = /\b[\w-]+\.(?:supabase\.co|upstash\.io|cloudflare\.com)\b/i;

/** The user's own deployed site ("shop.vercel.app"): a page to look at, never
 *  the provider's dashboard. */
const DEPLOYED_SITE_RE = /(?:https?:\/\/)?(?:[\w-]+\.)+(?:vercel\.app|netlify\.app|firebaseapp\.com|web\.app|pages\.dev|workers\.dev|github\.io)\b[^\s)>\]"'`]*/gi;

/** A numbered step line ("1. …", "  2) …", "**3. …**"). */
const STEP_LINE_RE = /^[\s*_>-]*\d+[.)]\s+\S/;
const ARROW_RE = /→/g;

/** Account/credential nouns (de+en) — signal (b) of the prose shape. */
const CREDENTIAL_NOUN_RE_SRC = [
  String.raw`accounts?`, String.raw`konten?`, String.raw`konto`,
  String.raw`api[-\s]?tokens?`, String.raw`api[-\s]?keys?`,
  String.raw`buckets?`, String.raw`secrets?`, String.raw`oauth[-\s]?apps?`,
  String.raw`webhooks?`, String.raw`cron[-\s]?jobs?`,
  // AUD-C042: a bot token ("paste its token") is a credential, too.
  String.raw`tokens?`,
  // #742: client IDs/secrets and registered apps ("Twitch-App registrieren").
  // A bare "app" is in nearly every dev sentence ("deploy the app"), so it
  // only counts as a compound ("Twitch-App") or registered at a host
  // ("the app at Twitch").
  String.raw`client[-\s]?(?:id|secret)s?`,
  String.raw`[\p{L}\p{N}]+-apps?`, String.raw`apps?(?=\s+(?:at|bei)\s)`,
];

/** User-directed creation verbs (de+en, incl. zu-infinitives) — signal (c). */
const CREATION_VERB_RE_SRC = [
  String.raw`anlegen`, String.raw`anzulegen`, String.raw`erstellen`,
  String.raw`einrichten`, String.raw`einzurichten`,
  String.raw`create`, String.raw`creating`,
  String.raw`set\s+up`, String.raw`setting\s+up`,
  String.raw`generate`, String.raw`generating`,
  // AUD-C042: German imperatives, incl. separable verbs split around the
  // object ("leg … an", "richte … ein", "gib … ein"). A dot inside a word
  // ("cron-job.org") does not end the clause.
  String.raw`erstelle`, String.raw`erzeuge`, String.raw`erzeugen`,
  String.raw`generiere`, String.raw`generieren`,
  String.raw`leg(?:e)?\s(?:[^.!?\n]|\.(?=\S))*?\san`,
  String.raw`richte?\s(?:[^.!?\n]|\.(?=\S))*?\sein`,
  String.raw`gib\s(?:[^.!?\n]|\.(?=\S))*?\sein`,
  // #617 follow-up: copying a credential out of a dashboard is the same
  // hand-off ("CRON_SECRET aus Vercel kopieren → gh secret set …"); the
  // service and credential-noun conditions keep plain file copies out.
  String.raw`kopieren`, String.raw`kopiere`, String.raw`kopier`,
  String.raw`copy`, String.raw`copying`,
  // #742: hand-off verbs for dashboard registrations and secrets.
  // English "set" is also its own past tense ("I set the token") and
  // "provide" describes as often as it directs ("Supabase will provide a
  // token"): both count only as an imperative at the sentence start or as a
  // to-/please-infinitive. The German first-person forms ("ich setze …")
  // are filtered by SELF_PERFORMED_RE.
  String.raw`registrieren`, String.raw`registriere`, String.raw`register`,
  String.raw`setzen`, String.raw`setze`,
  String.raw`hinterlegen`, String.raw`hinterlege`,
  String.raw`liefern`, String.raw`liefere`,
  String.raw`(?:^[\s*_>-]*(?:please\s+)?|(?<=(?:^|\s)(?:to|please)\s+))(?:set|provide)`,
];

/** Unicode-aware whole-word alternative (JS `\b` is ASCII-only, so
 *  `\böffnen` never matched after a space). */
function wordAlt(src) {
  return String.raw`(?<![\p{L}\p{N}_])(?:` + src + String.raw`)(?![\p{L}\p{N}_])`;
}

/**
 * UI verbs (de+en) telling the USER to interact with a web UI. German
 * technical writing often ends the clause with a bare infinitive ("die URL …
 * öffnen"), so infinitives are included alongside imperatives.
 */
const IMPERATIVE_RE = new RegExp(
  [
    // German
    String.raw`öffnen?`, String.raw`klick(?:e|en)?`, String.raw`w[äa]hlen?`,
    String.raw`autorisier(?:e|en)`, String.raw`authentifizier(?:e|en)`,
    String.raw`durchlaufen`, String.raw`anlegen`, String.raw`erstell(?:e|en)`,
    // AUD-C042: the particle must be its own word ("leg … an", not "…Plan").
    String.raw`leg(?:e)?\s+[^\n]*?\san`, String.raw`richte?\s+[^\n]*?\sein`,
    String.raw`gib\s+[^\n]*?\sein`,
    String.raw`eintragen`, String.raw`trag(?:e)?\s+[^\n]*?\sein`, String.raw`einloggen`,
    String.raw`anmelden`, String.raw`kopier(?:e|en)`, String.raw`einfügen`,
    String.raw`aktivier(?:e|en)`, String.raw`navigier(?:e|en)`,
    // English
    String.raw`go\s+to`, String.raw`open`, String.raw`click`, String.raw`paste`,
    String.raw`authorize`, String.raw`authenticate`, String.raw`create`,
    String.raw`choose`, String.raw`select`, String.raw`navigate\s+to`,
    String.raw`log\s+in`, String.raw`sign\s+(?:in|up)`, String.raw`copy`,
    String.raw`enable`,
  ].map(wordAlt).join('|'),
  'iu'
);

const CREDENTIAL_NOUN_RE = new RegExp(CREDENTIAL_NOUN_RE_SRC.map(wordAlt).join('|'), 'iu');
/** #1371: an environment variable that holds a credential (`SENDGRID_API_KEY`).
 *  Case-sensitive, and never a bare `…_KEY` (`PRIMARY_KEY`). */
const ENV_CREDENTIAL_RE = /(?<![\p{L}\p{N}_])[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*_(?:API_KEY|SECRET_KEY|ACCESS_KEY|SECRET|TOKEN)(?![\p{L}\p{N}_])/u;
const CREATION_VERB_RE = new RegExp(CREATION_VERB_RE_SRC.map(wordAlt).join('|'), 'iu');

/**
 * "Ich habe … angelegt" / "I created …" — Claude reporting it did the step
 * itself, not handing it to the user. Excluded from the prose shape so a
 * self-performed setup never reads as a hand-off (the participle forms here
 * — angelegt, erstellt, eingerichtet, created, generated — never collide
 * with the infinitives/imperatives in CREATION_VERB_RE_SRC above; "set up"
 * is spelled the same in both tenses, so it only counts here behind "I").
 */
const SELF_PERFORMED_RE = new RegExp(
  '(?:' + wordAlt('ich') + String.raw`[^.!?\n]{0,60}?` +
    wordAlt(['angelegt', 'erstellt', 'eingerichtet', 'kopiert',
      'gesetzt', 'registriert', 'hinterlegt', 'geliefert'].join('|')) + ')' +
  // #742: "Ich setze jetzt das Secret …" — Claude narrating its own step.
  '|(?:' + wordAlt('ich') + String.raw`\s+(?:(?:jetzt|nun|gleich|noch|dann|kurz)\s+)?` +
    wordAlt(['setze', 'registriere', 'hinterlege', 'liefere', 'kopiere',
      'erstelle', 'erzeuge', 'generiere'].join('|')) + ')' +
  '|(?:' + wordAlt('i') + String.raw`[^.!?\n]{0,60}?` +
    wordAlt(['created', 'generated', String.raw`set\s+up`, 'configured', 'copied',
      'registered', 'provided'].join('|')) + ')' +
  // "I need to set …", "I'll provide …", "let me register …" — announcing
  // its own next step; "I need YOU to set …" stays a hand-off.
  '|(?:' + wordAlt(String.raw`(?:i(?:'ll|'m\s+going\s+to|\s+(?:will|need\s+to|have\s+to|am\s+going\s+to|now))|let\s+me)`) +
    String.raw`\s+` + wordAlt(['set', 'provide', 'register'].join('|')) + ')' +
  // #742: "Supabase wird dir einen Token liefern" describes, it does not direct.
  '|(?:' + wordAlt(['wird', 'werden', 'würde', 'würden'].join('|')) + String.raw`[^.!?\n]{0,60}?` +
    wordAlt(['liefern', 'setzen', 'hinterlegen', 'registrieren'].join('|')) + ')',
  'iu'
);

/**
 * AUD-C059: an offer question ("Soll ich für Stripe einen Webhook-Handler
 * erstellen?", "Want me to create …?") asks whether CLAUDE should do
 * something — it is not a hand-off to the user.
 */
const OFFER_RE = new RegExp(
  wordAlt(['soll', 'sollen', 'kann', 'darf', 'shall', 'should', 'can', 'may'].join('|')) + String.raw`\s+` +
    wordAlt(['ich', 'i'].join('|')) +
  '|' + wordAlt(String.raw`want\s+me\s+to`) +
  '|' + wordAlt(String.raw`möchtest\s+du,?\s+dass\s+ich`),
  'iu'
);

function isOfferQuestion(sentence) {
  return /\?\s*$/.test(sentence) && OFFER_RE.test(sentence);
}

/** "Du musst bei Supabase keinen API-Key anlegen", "you do not need to …". */
const NO_NEED_RE = /(?<![\p{L}])(?:(?:musst|brauchst|muss|braucht|müssen)(?![\p{L}])[^.!?\n]*?(?<![\p{L}])(?:kein(?:e[nmrs]?)?|nichts)(?![\p{L}])|kein(?:e[nmrs]?)?\s[^.!?\n]*?(?<![\p{L}])muss(?![\p{L}])|(?:do\s+not|don['’]t|no\s+longer|no)\s+(?:need|have)\s+to(?![\p{L}]))/iu;
/** "Ich kann / kann ich bei Stripe den Webhook anlegen" — an offer without "?". */
const I_CAN_RE = /(?<![\p{L}])(?:(?:kann|könnte)\s+ich|ich\s+(?:kann|könnte)|i\s+(?:can|could))(?![\p{L}])/iu;
/** Something else does it: "der Dialog kann Accounts anlegen", "die Regeln
 *  erstellen pro Nutzer einen Token", "the tests create an account per run". */
const MODAL_RE = /(?<![\p{L}])(?:kann|können|wird|werden)(?![\p{L}])/iu;
const ADDRESSED_RE = /(?<![\p{L}])(?:[Dd]u|[Dd]ir|Sie|[Bb]itte|[Yy]ou|[Pp]lease)(?![\p{L}])/u;
const OTHER_SUBJECT_RE = /^[\s*_>-]*(?:(?:die|diese|unsere|alle|beide)\s+(?:[\p{L}\p{N}-]+\s+){1,3}(?:erstellen|erzeugen|kopieren|generieren|liefern|setzen|registrieren|hinterlegen)\s+(?!(?:und|oder|bitte)(?![\p{L}]))\p{L}|(?:the|these|our|all)\s+(?:[\w-]+\s+){1,3}(?:create|generate|copy|set\s+up)(?![\p{L}]))/iu;

/** A sentence that names the step but leaves the user nothing to do. */
function isDescription(sentence) {
  return NO_NEED_RE.test(sentence) || I_CAN_RE.test(sentence) || OTHER_SUBJECT_RE.test(sentence)
    || (MODAL_RE.test(sentence) && !ADDRESSED_RE.test(sentence));
}

/**
 * AUD-C059: a step line that works on a LOCAL artefact — a backticked path,
 * file name or `KEY=value`, or a file/editor/terminal/code noun — is local
 * code work, not a web click-through ("1. Öffne `src/config.ts`").
 */
// A backticked host (`dashboard.stripe.com/apikeys`, `supabase.com`) is a web
// target, not a local file — its dots and slashes must not count as a path.
const BACKTICK_LOCAL_RE = /`(?!https?:)(?!(?:[a-z0-9-]+\.)+(?:com|org|net|io|dev|app|de|co|ai|cloud|eu|info|me|tv|gg|xyz|us|uk|at|ch|so|page|site|tech|biz)(?::\d+)?(?:[/?#`]))[^`]*(?:[\\/]|\.[a-z0-9]{1,5}(?![\p{L}\p{N}])|=)[^`]*`/iu;
const LOCAL_TARGET_RE = new RegExp(
  BACKTICK_LOCAL_RE.source +
  '|' + wordAlt([
    'file', 'files', 'datei', 'dateien', 'ordner', 'folder', 'terminal', 'editor', 'handler',
    'snippet', 'function', 'funktion', 'npm', 'npx', 'node', 'git',
  ].join('|')),
  'iu'
);

/** Split into rough sentences on sentence-ending punctuation or newlines. */
function splitSentences(text) {
  return String(text).split(/(?<=[.!?])\s+|\n+/).map(s => s.trim()).filter(Boolean);
}

/**
 * The prose hand-off shape: one sentence naming a service AND carrying an
 * account/credential noun AND a user-directed creation verb, none of it a
 * self-performed report.
 * @param {string} text
 * @returns {{service:string}|null}
 */
function hasHandoffSentence(text) {
  if (typeof text !== 'string' || !text) return null;
  for (const sentence of splitSentences(text)) {
    if (SELF_PERFORMED_RE.test(sentence) || isOfferQuestion(sentence) || isDescription(sentence)) continue;
    const service = matchService(sentence);
    if (!service || !service.named) continue;
    if (!CREDENTIAL_NOUN_RE.test(sentence) && !ENV_CREDENTIAL_RE.test(sentence)) continue;
    if (!CREATION_VERB_RE.test(sentence)) continue;
    return { service: service.name };
  }
  return null;
}

/** Everything before the first completion-card marker. */
function stripCompletionCard(text) {
  if (typeof text !== 'string' || !text) return '';
  const idx = text.indexOf(CARD_MARKER);
  return idx === -1 ? text : text.slice(0, idx);
}

/** Does the text contain the completion-card marker at all? */
function containsCompletionCard(text) {
  return typeof text === 'string' && text.includes(CARD_MARKER);
}

/** A URL that is not a web hand-off target: loopback, or a GitHub report
 *  link (anything on github.com except a settings page). */
function isExcludedUrl(url) {
  let u;
  try { u = new URL(url); } catch { return true; }
  const host = u.hostname.toLowerCase();
  if (host === 'localhost' || host === '127.0.0.1' || host === '0.0.0.0' || host === '[::1]' || host === '::1') return true;
  if (host.endsWith('githubusercontent.com')) return true;
  if (host === 'github.com' || host === 'www.github.com') {
    return !/(^|\/)settings(\/|$)/.test(u.pathname);
  }
  return false;
}

/**
 * The external service the text points at.
 * @returns {{name:string, named:boolean}|null} `named` = a known service or
 *   provider domain, not just a URL
 */
function matchService(raw) {
  if (typeof raw !== 'string' || !raw) return null;
  const text = raw.replace(DEPLOYED_SITE_RE, ' ');
  for (const { name, re } of SERVICE_PATTERNS) {
    if (re.test(text)) return { name, named: true };
  }
  const domain = text.match(KNOWN_DOMAIN_RE);
  if (domain) return { name: domain[0], named: true };
  for (const m of text.matchAll(URL_RE)) {
    if (isExcludedUrl(m[0])) continue;
    // The literal "external URL" placeholder made the card button read
    // "Führ mich per Web-Guide durch external URL" — the URL's host reads
    // like a real hand-off target (e.g. "dashboard.stripe.com").
    let host = 'external URL';
    try { host = new URL(m[0]).hostname || host; } catch { /* isExcludedUrl already validated this parses */ }
    return { name: host, named: false };
  }
  return null;
}

/** Numbered list with a UI verb in at least one item that is not local work. */
function hasNumberedUiSteps(text) {
  return String(text).split('\n').some(l => STEP_LINE_RE.test(l) && IMPERATIVE_RE.test(l) && !LOCAL_TARGET_RE.test(l));
}

/** Two or more `→` arrows. */
function hasArrowChain(text) {
  const m = String(text).match(ARROW_RE);
  return !!m && m.length >= 2;
}

/** Places a dashboard path runs through. */
const DASHBOARD_PLACE_RE = new RegExp(wordAlt([
  'settings', 'einstellungen', 'dashboard', 'console', 'konsole', 'projekte?', 'projects?', 'account', 'konto',
  String.raw`environment(?:\s+variables)?`, 'variables', 'billing', 'marketplace', 'integrations?', 'storage', 'authentication', 'domains?',
].join('|')), 'iu');

/** Do the arrows lead through a web UI? "Supabase liefert → der Server prüft
 *  → die Seite zeigt" is a data flow, "Vercel → Build → Deploy" a pipeline. */
function isClickPath(text) {
  return String(text).split('\n').some(line => line.includes('→')
    && [IMPERATIVE_RE, SETUP_VERB_RE, CREATION_VERB_RE, CREDENTIAL_NOUN_RE, DASHBOARD_PLACE_RE].some(re => re.test(line)));
}

/** The user-action marker of a "Was nun?" line (Quiet output style). */
const ACTION_LINE_RE = /👉\s*([^\n]+)/gu;

/** #1288: verbs of a dashboard step that is no setup ("das Zyklusende
 *  prüfen", "auf Pro upgraden", "check the billing cycle"). */
const CHECK_VERB_RE = new RegExp(wordAlt([
  String.raw`prüfen`, String.raw`prüfe`, String.raw`nachsehen`, String.raw`nachschauen`,
  String.raw`schau`, String.raw`checken`, String.raw`check`, String.raw`verify`,
  String.raw`upgraden`, String.raw`upgrade`, String.raw`buchen`, String.raw`kündigen`,
  String.raw`bestätigen`, String.raw`bestätige`, String.raw`confirm`,
].join('|')), 'iu');

/**
 * #1288: a 👉 line is by definition the user's own step. One that names a
 * known web service AND carries a UI path (one `→` is enough here), a UI verb
 * or a check/upgrade verb hands the user a dashboard click-through ("👉 In
 * Supabase unter Org → Billing das Zyklusende prüfen"). Local work (a path,
 * `npx`, a file) and an offer question stay out.
 * @param {string} text
 * @returns {{service:string}|null}
 */
function hasActionLineHandoff(text) {
  if (typeof text !== 'string' || !text.includes('👉')) return null;
  for (const m of text.matchAll(ACTION_LINE_RE)) {
    const line = m[1];
    if (SELF_PERFORMED_RE.test(line) || isOfferQuestion(line) || LOCAL_TARGET_RE.test(line)) continue;
    const service = matchService(line);
    if (!service || !service.named) continue;
    if (line.includes('→') || IMPERATIVE_RE.test(line) || CHECK_VERB_RE.test(line) || SETUP_VERB_RE.test(line)) {
      return { service: service.name };
    }
  }
  return null;
}

/**
 * Decide whether the turn's last assistant text hands the user a manual web
 * step. Returns `{ service }` when it does, else null.
 * @param {string} lastAssistantText
 */
function detectWebHandoff(lastAssistantText) {
  const body = stripCompletionCard(lastAssistantText);
  if (!body) return null;
  const service = matchService(body);
  if (service && (hasNumberedUiSteps(body) || (service.named && hasArrowChain(body) && isClickPath(body)))) {
    return { service: service.name };
  }
  return hasHandoffSentence(body) || hasActionLineHandoff(body);
}

/**
 * A card `open`/`userFinalTest` item as plain text, whatever shape it was
 * passed in (AUD-C042: also `label`/`title`/`description` and nested `steps`).
 */
function itemText(item) {
  if (typeof item === 'string') return item;
  if (Array.isArray(item)) return item.map(itemText).filter(Boolean).join('\n');
  if (item && typeof item === 'object') {
    const head = String(item.text || item.action || item.label || item.title || item.description || '');
    const steps = Array.isArray(item.steps) ? item.steps.map(itemText).filter(Boolean) : [];
    return [head, ...steps].filter(Boolean).join('\n');
  }
  return '';
}

function asList(value) {
  if (Array.isArray(value)) return value;
  return typeof value === 'string' || (value && typeof value === 'object') ? [value] : [];
}

/**
 * The text of the card's `validation` items that wait on the USER
 * (`waitsOn: "user"`): requirement + evidence. String-shaped items and any
 * other `waitsOn` (deploy, external, pending) are not a user step (#617).
 */
function userWaitingValidation(validation) {
  return asList(validation)
    .filter(v => v && typeof v === 'object' && !Array.isArray(v) && v.waitsOn === 'user')
    .map(v => [v.requirement, v.evidence].filter(x => typeof x === 'string' && x).join('\n'))
    .filter(Boolean);
}

/** #1371: credential words of a card item. Never a bare "token" (token usage,
 *  design tokens) and never the first half of a compound ("API-Key-Dialog"). */
const CARD_CREDENTIAL_RE = new RegExp(
  wordAlt([
    String.raw`api[-\s]?(?:keys?|tokens?|schlüssel)`, String.raw`client[-\s]?secrets?`,
    String.raw`access[-\s]?tokens?`, String.raw`secrets?`,
  ].join('|')) + String.raw`(?!-\p{L}|\s+(?:scann|sauce|manage|store))`,
  'iu'
);

/** #1371: the credential is not there yet (de+en). */
const CREDENTIAL_STATE = String.raw`(?:gesetzt|hinterlegt|eingetragen|konfiguriert|vorhanden|set|configured|added|provided)`;
const MISSING_CREDENTIAL_RE = new RegExp(
  [
    wordAlt('bis|sobald|until|once') + String.raw`[^.!?\n]*?` + wordAlt(CREDENTIAL_STATE),
    wordAlt('nicht|not') + String.raw`\s+(?:yet\s+)?` + wordAlt(CREDENTIAL_STATE),
    wordAlt(String.raw`(?:muss|müssen)\s+(?:noch|erst)`) + String.raw`[^.!?\n]*?` + wordAlt(CREDENTIAL_STATE),
    wordAlt('fehlt|fehlen') + String.raw`(?!\s+nicht)`,
    wordAlt(String.raw`(?:is|are|still)\s+missing`),
  ].join('|'),
  'iu'
);

/** `KEY=value` in backticks, or a CLI that sets the secret: no website step. */
const CLI_SECRET_RE = /`[^`\n]*=[^`\n]*`|(?<![\p{L}\p{N}_])(?:gh|supabase|vercel|wrangler|npx|fly|heroku)\s[^.!?\n]*?(?:secrets?|env|config)(?::|\s+)(?:set|add|put)(?![\p{L}\p{N}_])/iu;

/** An `open` item whose author declared that no website step is meant. */
function declaresNoGuide(item) {
  return !!item && typeof item === 'object' && !Array.isArray(item) && item.guide === 'none';
}

/** The known service a credential item is about: its variable's own name
 *  first ("SENDGRID_API_KEY"), then the item's text, then its reply. */
function credentialService(sentence, text, reply) {
  const env = sentence.match(ENV_CREDENTIAL_RE);
  for (const source of [env ? env[0].replace(/_/g, ' ') : '', text, reply]) {
    const known = matchService(source);
    if (known && known.named) return known.name;
  }
  return null;
}

/**
 * #1371: a card item that waits for a credential the user has to fetch from a
 * provider's website. Only the item's own text is judged: its `reply` is
 * addressed to Claude ("Ja, setz das Secret") and only helps name the service.
 * @param {unknown} item
 * @returns {{service: string|null}|null}
 */
function credentialStep(item) {
  if (declaresNoGuide(item) || (item && typeof item === 'object' && (item.kind === 'cleanup' || item.kind === 'ship-foreign'))) return null;
  const text = itemText(item);
  for (const sentence of splitSentences(text)) {
    // A variable name is unmistakable; a plain "secret" only counts with the
    // rest of its own clause ("Secret wird gelesen, Test fehlt" is no step).
    const part = ENV_CREDENTIAL_RE.test(sentence) ? sentence
      : sentence.split(/[,;:]\s|\s[–—]\s/).find(c => CARD_CREDENTIAL_RE.test(c)
        && (MISSING_CREDENTIAL_RE.test(c) || CREATION_VERB_RE.test(c)));
    if (!part) continue;
    if (SELF_PERFORMED_RE.test(sentence) || isOfferQuestion(sentence) || CLI_SECRET_RE.test(sentence)) continue;
    if (!MISSING_CREDENTIAL_RE.test(part) && (!CREATION_VERB_RE.test(part) || BACKTICK_LOCAL_RE.test(sentence))) continue;
    const reply = item && typeof item === 'object' && typeof item.reply === 'string' ? item.reply : '';
    return { service: credentialService(sentence, text, reply) };
  }
  return null;
}

/**
 * #1371: the first `open`/`userFinalTest` item that waits for a credential of
 * a service the plugin does not know — the card cannot tell whether a guide
 * fits, so the author has to say so.
 * @returns {string|null} the item's text
 */
function unguidedCredentialItem(card) {
  for (const item of [...asList(card && card.open), ...asList(card && card.userFinalTest)]) {
    const step = !(item && item.guide === 'web') && credentialStep(item);
    if (step && !step.service) return itemText(item).split('\n')[0];
  }
  return null;
}

/** #1371: the service an `open` item itself hands over — declared, or a
 *  missing credential. The guide button answers it, not Nachbessern. */
function openItemGuideService(item) {
  if (declaresNoGuide(item)) return null;
  const hit = replyHandoff(item) || credentialStep(item);
  return hit ? hit.service : null;
}

/** Leading assent before a prepared reply's trigger ("Ja, …", "Yes, …"). */
const REPLY_ASSENT = String.raw`(?:(?:ja|jo|yes|yeah|ok(?:ay)?|gerne?|bitte|please)[,!.]?\s+)*`;

/** Auto-guide trigger phrase at the start of a prepared reply (de+en). */
const REPLY_TRIGGER_RE = new RegExp(
  // First line only: a multi-line reply must not turn its whole tail into the
  // service name.
  String.raw`^\s*` + REPLY_ASSENT +
    String.raw`(?:f(?:ü|ue|u)hr(?:e)?\s+mich\s+(?:per|mit|via)\s+(?:web|auto)[-\s]?guide\s+durch|guide\s+me\s+(?:via\s+web[-\s]?guide\s+)?through)\s+([^\n]+)`,
  'iu'
);

/**
 * #1084: the bare form ("Ja, führ mich durch den Discord-Logo-Upload") — no
 * "Web-Guide" in it, so it only counts when the item names a known web
 * service ("führ mich durch den Code" is a code walkthrough, not a guide).
 */
const REPLY_BARE_TRIGGER_RE = new RegExp(
  String.raw`^\s*` + REPLY_ASSENT + String.raw`(?:f(?:ü|ue|u)hr(?:e)?\s+mich\s+durch|walk\s+me\s+through)\s+([^\n]+)`,
  'iu'
);

/** Longest free-form service name taken from a reply. */
const REPLY_SERVICE_MAX = 80;

/** The object of a trigger phrase, articles and closing punctuation dropped. */
function replyObject(captured) {
  return captured
    .replace(/[\s.!?…]+$/u, '')
    .replace(/^(?:die|den|das|der|dem|the|a|an)(?:\s+|$)/i, '')
    .trim()
    .slice(0, REPLY_SERVICE_MAX)
    .trim();
}

/** A known service in the reply's object, else in the item's own text. */
function namedService(object, item) {
  for (const text of [object, itemText(item)]) {
    const known = matchService(text);
    if (known && known.named) return known.name;
  }
  return null;
}

/**
 * #742: `{ service }` when an item's `reply` starts with the guide trigger
 * phrase; the service is the reply's object (a known service name wins).
 * #1084: an explicit `guide: "web"` flag on the item is the author's own
 * declaration and wins over every wording; a bare "führ mich durch …" reply
 * counts when the item names a known web service.
 * @param {unknown} item
 * @returns {{service:string}|null}
 */
function replyHandoff(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
  const reply = typeof item.reply === 'string' ? item.reply : '';
  if (item.guide === 'web') {
    const declared = typeof item.service === 'string' ? item.service.trim().slice(0, REPLY_SERVICE_MAX).trim() : '';
    if (declared) return { service: declared };
    const m = reply.match(REPLY_TRIGGER_RE) || reply.match(REPLY_BARE_TRIGGER_RE);
    const object = m ? replyObject(m[1]) : '';
    const named = namedService(object, item);
    if (named) return { service: named };
    const fallback = object || replyObject(itemText(item).split('\n')[0] || '');
    return fallback ? { service: fallback } : null;
  }
  if (!reply) return null;
  const m = reply.match(REPLY_TRIGGER_RE);
  if (m) {
    const object = replyObject(m[1]);
    if (!object) return null;
    const known = matchService(object);
    if (known && known.named) return { service: known.name };
    return { service: namedService('', item) || object };
  }
  const bare = reply.match(REPLY_BARE_TRIGGER_RE);
  if (!bare) return null;
  const named = namedService(replyObject(bare[1]), item);
  return named ? { service: named } : null;
}

/**
 * Scan the completion card's PAYLOAD (`userFinalTest`, `open`, `userTest`
 * and the requirement + evidence of `validation` items with
 * `waitsOn: "user"`, as passed to `render_completion_card` — not the
 * rendered markdown/widget chrome) for the same prose-hand-off signal as
 * `detectWebHandoff`. Called from the MCP completion server at render time,
 * so a hit renders a live "Web-Guide starten" button instead of only
 * recording a pending hint (#506, #617); also from the card pregate, which
 * nudges toward auto-guide when no guide ran this turn.
 * @param {{userFinalTest?: unknown[], open?: unknown[], userTest?: unknown[], validation?: unknown[]}} card
 * @returns {{service:string}|null}
 */
function detectCardHandoff(card) {
  // #742: an open item whose own reply asks for the guide is an explicit
  // author-declared hand-off, independent of the text heuristics.
  const open = asList(card && card.open);
  // #1371: an author who declared "no website step" settled the requirement
  // that waits on the same answer, too.
  const settled = open.some(declaresNoGuide);
  for (const item of open) {
    if (declaresNoGuide(item)) continue;
    const hit = replyHandoff(item);
    if (hit) return hit;
  }
  const lists = [
    asList(card && card.userFinalTest),
    open.filter(item => !declaresNoGuide(item)),
    asList(card && card.userTest),
    settled ? [] : userWaitingValidation(card && card.validation),
  ];
  for (const list of lists) {
    const texts = list.map(itemText).filter(Boolean);
    // AUD-C042: a numbered list really does span items, so it is read as one
    // block. #900: every other shape needs its arrows, service and verb in
    // the SAME item — joined, an in-app path in one item and a provider URL
    // to verify in another read as one Vercel click-through.
    const joined = stripCompletionCard(texts.join('\n'));
    const service = joined ? matchService(joined) : null;
    if (service && hasNumberedUiSteps(joined)) return { service: service.name };
    for (const text of texts) {
      const hit = detectWebHandoff(text) || setupStepHandoff(text);
      if (hit) return hit;
    }
  }
  for (const item of [...open, ...asList(card && card.userFinalTest)]) {
    const step = credentialStep(item);
    if (step && step.service) return { service: step.service };
  }
  return null;
}

/** #905: setup verbs a user performs in a web UI (de+en, incl. imperatives
 *  and the separable "trag … ein" / "gib … frei"). */
const SETUP_VERB_RE = new RegExp(wordAlt([
  String.raw`hinterlegen`, String.raw`hinterlege`,
  String.raw`eintragen`, String.raw`einzutragen`, String.raw`trag(?:e)?\s(?:[^.!?\n]|\.(?=\S))*?\sein`,
  String.raw`installieren`, String.raw`installiere`,
  String.raw`verbinden`, String.raw`verbinde`,
  String.raw`freigeben`, String.raw`freizugeben`, String.raw`gib\s(?:[^.!?\n]|\.(?=\S))*?\sfrei`,
  String.raw`anlegen`, String.raw`aktivieren`, String.raw`aktiviere`,
  String.raw`hinzufügen`, String.raw`registrieren`,
  String.raw`register`, String.raw`add`, String.raw`configure`, String.raw`install`,
  String.raw`connect`,
].join('|')), 'iu');

/** Package registries and documentation hosts. */
const DOCS_HOST_RE = /(?:^|\.)(?:npmjs\.com|pypi\.org|crates\.io|rubygems\.org|nuget\.org|pkg\.go\.dev|packagist\.org|readthedocs\.io|developer\.mozilla\.org)$|^docs\./i;

/** A quoted UI label („Bank hinzufügen“, “Save”, «OK») — typographic quotes
 *  only: straight quotes mark code and strings far more often. */
const UI_LABEL_RE = /[„“«»][^„“”«»\n]{1,60}[“”»«]/u;

/** The place an item names ("Bei Enable Banking", "Unter Geräte & Dienste",
 *  "In HACS") — the guide's subject when no known service matches. */
const PLACE_RE = /(?:^|[\s(])(?:[Bb]ei|[Ii]m?|[Uu]nter|[Aa]uf|[Aa]t|[Oo]n)\s+((?:[\p{Lu}\p{N}][\p{L}\p{N}.&+-]*)(?:\s+(?:&\s+)?[\p{Lu}\p{N}][\p{L}\p{N}.&+-]*){0,3})/u;

/**
 * #905: one card item that tells the user to set something up in a web UI
 * the plugin does not know — a setup verb together with a URL, a UI path
 * (`A → B → C`) or a quoted UI label in the same item. The service is a
 * known one, else the place the item names, else the URL's host.
 * @param {string} text one card item
 * @returns {{service:string}|null}
 */
function setupStepHandoff(text) {
  if (typeof text !== 'string' || !text) return null;
  if (SELF_PERFORMED_RE.test(text) || isOfferQuestion(text) || LOCAL_TARGET_RE.test(text)) return null;
  if (!SETUP_VERB_RE.test(text)) return null;
  let service = matchService(text);
  // A package registry or docs page is something to read, not a web UI to
  // click through ("Install the package from https://www.npmjs.com/…").
  if (service && !service.named && DOCS_HOST_RE.test(service.name)) service = null;
  if (!service && !hasArrowChain(text) && !UI_LABEL_RE.test(text)) return null;
  if (service && service.named) return { service: service.name };
  const place = text.match(PLACE_RE);
  if (place) return { service: place[1].trim() };
  return service ? { service: service.name } : null;
}

/** Services this session was already told to guide (stop.guide.handoff and
 *  pre.thread.guide share it: once per service per session). */
const HANDLED_PREFIX = 'dotclaude-devops-guide-handoff-services';

function readHandledServices(sessionId) {
  const result = readSessionFile(HANDLED_PREFIX, sessionId, { exact: true });
  if (!result) return [];
  try {
    const parsed = JSON.parse(result.content);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeHandledServices(sessionId, services) {
  try {
    writeSessionFile(sessionFile(HANDLED_PREFIX, sessionId), JSON.stringify(services));
  } catch {}
}

/**
 * #1288: the instruction for a web hand-off in a Claude Projects thread reply
 * (pre.thread.guide denies the post with it, stop.guide.handoff blocks with it).
 * @param {string} service
 */
function threadGuideReason(service) {
  return [
    '[guide-handoff] Manual web hand-off in a Claude Projects thread reply —',
    `the reply hands the person a click-through for ${service} as prose.`,
    '',
    'Start the devops `auto-guide` skill for it now instead (the person is not asked',
    'first), then post the reply again without the click-through. When Claude in Chrome',
    'is not connected, put ONE line in the reply in its place: the extension is not',
    'reachable, and the fix (open Chrome with the extension signed in, then answer',
    '"Guide starten"). If a guided walkthrough clearly does not apply (the person asked',
    'for a written list), say so in that line. This fires once per service per session.',
  ].join('\n');
}

/** Skill input naming auto-guide or its pre-PR-2 name web-guide. */
const GUIDE_SKILL_RE = /(?:web|auto)[-_]?guide/i;

function invokesWebGuide(input, name) {
  if (name && GUIDE_SKILL_RE.test(name)) return true;
  try { return GUIDE_SKILL_RE.test(JSON.stringify(input || {})); } catch { return false; }
}

/**
 * Did THIS turn already invoke auto-guide (or the old name web-guide)?
 * @param {string} transcriptContent
 */
function webGuideInvokedThisTurn(transcriptContent) {
  return skillInvokedThisTurn(transcriptContent, invokesWebGuide);
}

module.exports = {
  SERVICE_PATTERNS,
  URL_RE,
  KNOWN_DOMAIN_RE,
  STEP_LINE_RE,
  IMPERATIVE_RE,
  CREDENTIAL_NOUN_RE,
  CREATION_VERB_RE,
  LOCAL_TARGET_RE,
  PENDING_PREFIX,
  stripCompletionCard,
  containsCompletionCard,
  isExcludedUrl,
  matchService,
  hasNumberedUiSteps,
  hasArrowChain,
  hasHandoffSentence,
  hasActionLineHandoff,
  detectWebHandoff,
  detectCardHandoff,
  setupStepHandoff,
  replyHandoff,
  credentialStep,
  unguidedCredentialItem,
  openItemGuideService,
  webGuideInvokedThisTurn,
  HANDLED_PREFIX,
  readHandledServices,
  writeHandledServices,
  threadGuideReason,
  writePendingHandoff,
  consumePendingHandoff,
  buildPendingHint,
};
