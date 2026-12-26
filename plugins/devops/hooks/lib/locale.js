/**
 * @module locale
 * @version 0.3.0
 * @description Session-scoped UI locale detection and lookup.
 *
 *   The plugin renders user-facing strings (completion-card CTAs, hook prompts,
 *   skill output templates) in either English or German. The locale is detected
 *   from the first non-trivial user prompt — heuristically by counting
 *   German-language markers — and cached in a session file so all hooks/skills
 *   agree. Each later prompt with a clear language signal updates the cache,
 *   so the locale follows the language the user is writing in right now.
 *
 *   Why per-session, not global: the same user may run a German chat in one
 *   project and an English chat in another; per-session keeps that decoupled.
 *
 *   Default fallback: 'en' (safe for an open-source plugin used by mixed
 *   audiences). Detected German overrides the default.
 *
 * Usage:
 *   const { detectFromPrompt, getLocale, setLocale, t } = require('../lib/locale');
 *   const lang = getLocale(hook.session_id); // 'de' | 'en'
 *   const msg  = t('desktop_test.question', lang, DICT);
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { sessionFile, readSessionFile, writeSessionFile } = require('./session-id');
const { projectClaudeDir } = require('./project-root');

const DEFAULT_LOCALE = 'en';
const SUPPORTED = ['en', 'de'];
const SESSION_PREFIX = 'dotclaude-locale';

// German-language markers. Curated to avoid English collisions:
//   - 'die' (English verb), 'in' (identical EN/DE), 'der' (ambiguous in
//     code contexts) and similar were dropped after research review.
//   - 'das', 'den' kept — rare in English text, common as German articles.
// Two distinct hits → de. A single umlaut also tips it to de (English text
// essentially never contains äöüß).
const DE_WORDS = [
  'ich', 'du', 'wir', 'ihr', 'mir', 'mich', 'dich', 'dir',
  'das', 'den', 'dem', 'des',
  'ein', 'eine', 'einen', 'einem', 'einer',
  'ist', 'sind', 'war', 'sein', 'wird', 'werden', 'wurde',
  'hat', 'haben', 'hatte',
  'kann', 'soll', 'muss', 'darf', 'mag', 'will',
  'nicht', 'nur', 'noch', 'schon', 'auch', 'aber', 'oder', 'und',
  'mit', 'für', 'auf', 'bei', 'aus', 'nach', 'von', 'vor',
  'wenn', 'dann', 'weil', 'damit', 'dass',
  'mach', 'machen', 'lass', 'lasse', 'bitte', 'gerne',
];

/**
 * Detect locale heuristically from a user prompt.
 * Returns one of SUPPORTED. Conservative: defaults to 'en' unless German
 * markers are clearly present.
 */
function detectFromPrompt(prompt) {
  if (!prompt || typeof prompt !== 'string') return DEFAULT_LOCALE;
  const lower = prompt.toLowerCase();

  // Umlaut/eszett → strong German signal
  if (/[äöüß]/.test(lower)) return 'de';

  // Tokenize on word boundaries, count distinct German-marker hits
  const tokens = new Set(lower.match(/[a-zäöüß]+/g) || []);
  let hits = 0;
  for (const w of DE_WORDS) {
    if (tokens.has(w)) {
      hits += 1;
      if (hits >= 2) return 'de';
    }
  }
  return DEFAULT_LOCALE;
}

// English markers for the switch-back direction. Only consulted when the
// prompt has fewer than two German hits, so German prompts that quote code
// or English terms never flip to 'en'.
const EN_WORDS = [
  'the', 'this', 'that', 'these', 'those', 'please', 'what', 'why', 'how',
  'should', 'could', 'would', 'does', 'did', 'is', 'are', 'was', 'were',
  'you', 'your', 'it', 'its', 'can', 'with', 'from', 'about', 'again',
];

/**
 * Like detectFromPrompt, but returns null when the prompt carries no clear
 * language signal ("ok", "/do-ship", a pasted path). A cached session locale
 * only switches on a clear signal, so short acknowledgements never flip it.
 */
function detectSignal(prompt) {
  if (!prompt || typeof prompt !== 'string') return null;
  if (detectFromPrompt(prompt) === 'de') return 'de';
  const tokens = new Set(prompt.toLowerCase().match(/[a-z]+/g) || []);
  let hits = 0;
  for (const w of EN_WORDS) {
    if (tokens.has(w)) {
      hits += 1;
      if (hits >= 3) return 'en';
    }
  }
  return null;
}

// Prompts the app, the harness or the plugin itself put into the user slot.
// They are English by construction and say nothing about the user's language:
// letting them through flipped 27 of 120 German sessions to `[ui-locale: en]`
// (audit 2026-10-22), mostly on <task-notification> turns, and Claude then
// answered in English. Matched against the trimmed start of the prompt.
const INJECTED_PROMPT = new RegExp('^(?:' + [
  '<task-notification', '<side-sessions-event', '<ci-monitor-event',
  '<system-reminder', '<scheduled-task', '<local-command',
  'Continue from where you left off',
  'The app was quit while you were working',
  '\\[Your previous response',
  '\\[Request interrupted',
  'This session is being continued',
  'Stop hook feedback:',
  'Silently run via Bash:',
  'Base directory for this skill:',
  'Skill /',
  'AUTONOMOUS_',
  'Another Claude session sent a message',
].join('|') + ')');

// Pasted material and harness reminders inside a typed prompt are not the
// user's own words either ("ok" + a pasted English log must not flip to en).
const { ownWords } = require('./prompt-text');

/**
 * True when the prompt was generated, not typed by the user. A typed prompt
 * the app prefixed with a <system-reminder> (the worktree note on a worktree
 * session's first prompt) is still typed: only a prompt that is nothing but
 * reminders, or whose own words start with another marker, is generated.
 */
function isInjectedPrompt(prompt) {
  if (typeof prompt !== 'string') return false;
  const start = prompt.trimStart();
  if (!INJECTED_PROMPT.test(start)) return false;
  if (!start.startsWith('<system-reminder>')) return true;
  const rest = ownWords(prompt);
  return !rest || INJECTED_PROMPT.test(rest);
}

/**
 * Read cached session locale. Returns one of SUPPORTED, defaulting to
 * DEFAULT_LOCALE when no cache exists or the cached value is invalid.
 */
function getLocale(sessionId) {
  const result = readSessionFile(SESSION_PREFIX, sessionId);
  if (!result) return DEFAULT_LOCALE;
  const lang = result.content.trim();
  return SUPPORTED.includes(lang) ? lang : DEFAULT_LOCALE;
}

/**
 * Persist session locale. No-op for invalid values.
 */
function setLocale(sessionId, lang) {
  if (!SUPPORTED.includes(lang)) return;
  try {
    writeSessionFile(sessionFile(SESSION_PREFIX, sessionId), lang);
  } catch {}
}

// Claude Code's own language setting: the `language` key of settings.json
// (free-form, e.g. "german", "Deutsch", "de"). Precedence of the locale:
// configured language > remembered session language > per-prompt heuristic.
const LANGUAGE_ALIASES = {
  de: 'de', german: 'de', deutsch: 'de',
  en: 'en', english: 'en', englisch: 'en',
};

/** Map a settings `language` value to a SUPPORTED locale, or null. */
function normalizeLanguage(value) {
  if (typeof value !== 'string') return null;
  const key = value.trim().toLowerCase().split(/[-_\s]/)[0];
  return LANGUAGE_ALIASES[key] || null;
}

/**
 * Claude Code's configured language as a SUPPORTED locale, or null when unset
 * or unsupported (then the remembered/heuristic locale decides). Reads
 * project `.claude/settings.local.json`, `.claude/settings.json`, then
 * `~/.claude/settings.json`; the first file that sets `language` wins.
 */
function configuredLocale({ cwd, home } = {}) {
  const dirs = [];
  if (cwd) dirs.push(projectClaudeDir(cwd));
  dirs.push(path.join(home || os.homedir(), '.claude'));
  for (const dir of dirs) {
    for (const name of ['settings.local.json', 'settings.json']) {
      try {
        const lang = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')).language;
        if (typeof lang === 'string' && lang.trim()) return normalizeLanguage(lang);
      } catch {}
    }
  }
  return null;
}

let osLocaleCache;

/**
 * The OS UI locale as a SUPPORTED locale, or null. Cached per process; never
 * spawns a shell. `DOTCLAUDE_OS_LOCALE` overrides detection ("none" = none; Windows drops empty env values).
 * Order: env override, LC_ALL/LC_MESSAGES/LANG, then Intl (the Windows UI
 * language). C/POSIX values are skipped.
 */
function osLocale() {
  const override = process.env.DOTCLAUDE_OS_LOCALE;
  if (override !== undefined) return normalizeLanguage(override);
  // A cloud container carries its image's locale, not the person's: their prompt decides.
  if (require('./environment').isCloud()) return null;
  if (osLocaleCache !== undefined) return osLocaleCache;
  let found = null;
  for (const v of [process.env.LC_ALL, process.env.LC_MESSAGES, process.env.LANG]) {
    if (v && !/^(C|POSIX)(\.|$)/.test(v)) { found = normalizeLanguage(v); break; }
  }
  if (!found) {
    try { found = normalizeLanguage(Intl.DateTimeFormat().resolvedOptions().locale); } catch {}
  }
  osLocaleCache = found;
  return found;
}

/**
 * The language at session start, before a prompt says anything: the configured
 * language, else the remembered one, else the OS's, else the default.
 */
function startLocale(sessionId, opts) {
  return configuredLocale(opts) || (sessionId ? peekLocale(sessionId) : null) || osLocale() || DEFAULT_LOCALE;
}

/**
 * The language this prompt will be answered in, by ensureLocale's rules but
 * without writing: hooks of one event run side by side, and only the one that
 * announces the locale may consume "first call of the session".
 */
function promptLocale(sessionId, prompt, opts) {
  const own = typeof prompt === 'string' && !isInjectedPrompt(prompt) ? ownWords(prompt) : null;
  return configuredLocale(opts) || osLocale() || (own ? detectSignal(own) : null)
    || (sessionId ? peekLocale(sessionId) : null) || cloudLanguage(opts) || (own ? detectFromPrompt(own) : DEFAULT_LOCALE);
}

/** The language of the repo's cloud profile (lib/cloud-profile.js), null on the person's computer. */
function cloudLanguage({ cwd } = {}) {
  try { return require('./cloud-profile').readProfile({ cwd }).language || null; } catch { return null; }
}

/**
 * First call per session: detect from `prompt` and persist. Later calls
 * follow the language of the latest prompt, but only when it carries a clear
 * signal (detectSignal); otherwise the cached value stands. Locking the
 * locale to the first prompt made a session that opened with "/do-ship" or an
 * English sentence answer in English for its whole lifetime.
 * Returns `{ lang, isFresh }` — `isFresh` is true only on the first call
 * per session, so callers can announce the locale to Claude exactly once.
 */
function ensureLocale(sessionId, prompt, opts) {
  const cached = readSessionFile(SESSION_PREFIX, sessionId);
  // Claude Code's `language` setting, else the OS UI locale (the user's German
  // may come from the desktop app / OS rather than a settings key).
  const configured = configuredLocale(opts) || osLocale();
  if (configured) {
    // Claude Code's language wins over remembered and heuristic locale — also
    // for generated prompts: it is the user's setting, not a prompt signal.
    const was = cached && cached.content.trim();
    if (was !== configured) setLocale(sessionId, configured);
    return { lang: configured, isFresh: !cached && !isInjectedPrompt(prompt) };
  }
  if (isInjectedPrompt(prompt)) {
    // Never detect from, cache from or announce on a generated prompt.
    const lang = cached && cached.content.trim();
    return { lang: SUPPORTED.includes(lang) ? lang : DEFAULT_LOCALE, isFresh: false };
  }
  if (typeof prompt === 'string') prompt = ownWords(prompt);
  if (cached) {
    const lang = cached.content.trim();
    if (SUPPORTED.includes(lang)) {
      const signal = detectSignal(prompt);
      if (signal && signal !== lang) {
        setLocale(sessionId, signal);
        return { lang: signal, isFresh: false };
      }
      return { lang, isFresh: false };
    }
  }
  // Cloud container: a prompt without a clear signal ("ok") takes the repo's cloud profile.
  const detected = detectSignal(prompt) || cloudLanguage(opts) || detectFromPrompt(prompt);
  setLocale(sessionId, detected);
  return { lang: detected, isFresh: true };
}

/**
 * The cached session locale, or null when none was set yet. Never detects —
 * for turns that are not the user's own words (task notifications, ticks).
 */
function peekLocale(sessionId) {
  const cached = readSessionFile(SESSION_PREFIX, sessionId, { exact: true });
  const lang = cached && cached.content.trim();
  return SUPPORTED.includes(lang) ? lang : null;
}

/**
 * Lookup a translation key in a dict shaped { en: { key: '...' }, de: { ... } }.
 * Falls back to English, then to the key itself, so a missing translation
 * never crashes a caller.
 */
function t(key, lang, dict) {
  const bucket = (dict && dict[lang]) || (dict && dict.en) || {};
  return bucket[key] != null ? bucket[key] : key;
}

module.exports = {
  startLocale,
  promptLocale,
  DEFAULT_LOCALE,
  SUPPORTED,
  detectFromPrompt,
  detectSignal,
  configuredLocale,
  osLocale,
  normalizeLanguage,
  getLocale,
  setLocale,
  ensureLocale,
  peekLocale,
  isInjectedPrompt,
  t,
};
