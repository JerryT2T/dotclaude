#!/usr/bin/env node
'use strict';
/**
 * @script secret-inventory
 * @version 0.1.0
 * @plugin devops
 * @description Inventory of WHERE secrets live — per project, which portal or
 *   service holds or issued a secret for it (GitHub Actions secrets, Vercel
 *   env, a local .env file, Google Cloud, Supabase, the Windows credential
 *   store …). Never a value and never a secret's name: only project, portal,
 *   kind, a count and dates. Names are read only in memory to derive the
 *   issuing portal (SUPABASE_… → Supabase) and are then dropped.
 *
 *   Kept current two ways:
 *     - record: post.secrets.inventory (a Bash/PowerShell call such as
 *       `gh secret set`, `vercel env add`, `wrangler secret put`), web-guide
 *       `store` and auto-guide write an entry the moment a secret is created;
 *     - scan: the home-backup run refreshes it once a day (gh secret list,
 *       vercel env ls when the CLI is there, local env files, .secrets
 *       folders, OAuth client files, cmdkey /list).
 *   A scanned entry the next scan no longer finds is kept with `goneSince`
 *   (history of where secrets were created); recorded entries are never
 *   dropped by a scan.
 *
 *   Files (inside ~/.claude, part of the home backup): key-portals.json and a
 *   readable key-portals.md. Runbook: deep-knowledge/home-backup.md.
 *
 * Usage:
 *   secret-inventory.js scan [--roots a,b]       refresh now, print the summary
 *   secret-inventory.js refresh                  scan only when the last one is 20 h+ old
 *   secret-inventory.js record --project <p> --portal <portal> [--purpose <text>] [--kind store|issuer] [--name <KEY>]
 *                                                --name only derives the issuer; it is never stored
 *   secret-inventory.js list                     print key-portals.md
 *
 * Exit codes: 0 ok · 1 failure · 2 usage error
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { parseDotenv } = require('./lib/dotenv');

const JSON_FILE = 'key-portals.json';
const MD_FILE = 'key-portals.md';
const SCAN_EVERY_MS = 20 * 3_600_000;
const CMD_TIMEOUT = 20_000;
const MACHINE = '(dieser PC)';
const CLAUDE_HOME = '(Claude/devops)';

const PORTAL = Object.freeze({
  ghActions: 'GitHub Actions secrets',
  ghDependabot: 'GitHub Dependabot secrets',
  vercel: 'Vercel env',
  envFile: 'Lokale env-Datei',
  secretsDir: 'Lokaler .secrets-Ordner',
  winCred: 'Windows-Anmeldeinformationen',
});

// Secret-name prefix → the portal that issued it. Order matters: first match wins.
const ISSUERS = [
  [/^(?:GOOGLE_CLIENT|GOOGLE_OAUTH|GMAIL_|GCP_|GCLOUD_|GOOGLE_APPLICATION|GOOGLE_SERVICE)/, 'Google Cloud Console'],
  [/^(?:GEMINI_|GOOGLE_AI|GOOGLE_GENAI)/, 'Google AI Studio'],
  [/^(?:YOUTUBE_|GOOGLE_API)/, 'Google Cloud Console'],
  [/^(?:FIREBASE_)/, 'Firebase'],
  [/^(?:GOOGLE_PLAY|PLAY_STORE)/, 'Google Play Console'],
  [/^(?:GH_|GITHUB_)(?!ACTIONS)/, 'GitHub (Token/App)'],
  [/^VERCEL_/, 'Vercel'],
  [/^(?:SUPABASE_|NEXT_PUBLIC_SUPABASE_)/, 'Supabase'],
  [/^(?:STRIPE_)/, 'Stripe'],
  [/^(?:OPENAI_)/, 'OpenAI Platform'],
  [/^(?:ANTHROPIC_|CLAUDE_API|DEVOPS_API)/, 'Anthropic Console'],
  [/^(?:AWS_)/, 'AWS'],
  [/^(?:AZURE_|MS_GRAPH|MICROSOFT_|ONEDRIVE_)/, 'Microsoft Azure / Entra'],
  [/^(?:CLOUDFLARE_|CF_)/, 'Cloudflare'],
  [/^(?:NETLIFY_)/, 'Netlify'],
  [/^(?:SENTRY_)/, 'Sentry'],
  [/^(?:RESEND_)/, 'Resend'],
  [/^(?:SENDGRID_)/, 'SendGrid'],
  [/^(?:TWILIO_)/, 'Twilio'],
  [/^(?:SLACK_)/, 'Slack'],
  [/^(?:DISCORD_)/, 'Discord Developer Portal'],
  [/^(?:TELEGRAM_)/, 'Telegram BotFather'],
  [/^(?:NPM_)/, 'npm'],
  [/^(?:DOCKER_)/, 'Docker Hub'],
  [/^(?:HF_|HUGGINGFACE_)/, 'Hugging Face'],
  [/^(?:REPLICATE_)/, 'Replicate'],
  [/^(?:GROQ_)/, 'Groq'],
  [/^(?:MISTRAL_)/, 'Mistral'],
  [/^(?:ELEVENLABS_)/, 'ElevenLabs'],
  [/^(?:DEEPL_)/, 'DeepL'],
  [/^(?:NOTION_)/, 'Notion'],
  [/^(?:AIRTABLE_)/, 'Airtable'],
  [/^(?:PAYPAL_)/, 'PayPal'],
  [/^(?:LEMON_?SQUEEZY_)/, 'Lemon Squeezy'],
  [/^(?:PADDLE_)/, 'Paddle'],
  [/^(?:POSTHOG_)/, 'PostHog'],
  [/^(?:MAPBOX_)/, 'Mapbox'],
  [/^(?:NEON_)/, 'Neon'],
  [/^(?:TURSO_)/, 'Turso'],
  [/^(?:UPSTASH_)/, 'Upstash'],
  [/^(?:RAILWAY_)/, 'Railway'],
  [/^(?:FLY_)/, 'Fly.io'],
  [/^(?:RENDER_)/, 'Render'],
  [/^(?:EXPO_)/, 'Expo'],
  [/^(?:APPLE_|APP_STORE_|ASC_)/, 'Apple Developer'],
  [/^(?:STEAM_)/, 'Steam'],
  [/^(?:WARGAMING_|WG_)/, 'Wargaming Developer Room'],
  [/^(?:HASS_|HOME_ASSISTANT|HA_TOKEN)/, 'Home Assistant'],
  [/^(?:CODECOV_)/, 'Codecov'],
  [/^(?:SONAR_)/, 'SonarCloud'],
];

// Names that are configuration, not secrets — they never make an issuer entry.
const NOT_SECRET = /^(?:NODE_ENV|PORT|HOST|DEBUG|LOG_LEVEL|TZ|CI|NEXT_PUBLIC_(?!SUPABASE_ANON)|VITE_(?!.*KEY)|PUBLIC_)/;
const ENV_FILE = /^(?:\.env(?:\.[\w-]+)?|\.dev\.vars|[\w-]+\.env)$/i;
const ENV_EXAMPLE = /(?:example|sample|template|defaults?|dist|schema)/i;
const OAUTH_FILE = /^(?:client_secret[\w.-]*\.json|credentials\.json|service[-_]account[\w.-]*\.json)$/i;

/** The issuing portal derived from a secret's name, or null. The name itself is never stored. */
function issuerOf(name) {
  const n = String(name || '').trim().toUpperCase();
  if (!n || NOT_SECRET.test(n)) return null;
  for (const [re, portal] of ISSUERS) if (re.test(n)) return portal;
  return null;
}

function defaultRun(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, {
    cwd: opts.cwd, encoding: 'utf8', timeout: opts.timeout || CMD_TIMEOUT, windowsHide: true,
    shell: opts.shell || false, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1' },
  });
  return { status: r.error ? -1 : r.status, stdout: r.stdout || '', stderr: r.stderr || (r.error ? String(r.error.message) : '') };
}

function makeIo(opts = {}) {
  return {
    // SECRET_INVENTORY_HOME: the test suite points every record at a temp home
    home: opts.home || process.env.SECRET_INVENTORY_HOME || os.homedir(),
    run: opts.run || defaultRun,
    platform: opts.platform || process.platform,
    now: opts.now || (() => new Date()),
  };
}

const claudeDir = (io) => path.join(io.home, '.claude');
const fileOf = (io, name) => path.join(claudeDir(io), name);
const dayOf = (d) => d.toISOString().slice(0, 10);
const keyOf = (e) => `${e.project}\u0000${e.portal}\u0000${e.kind}`;

function load(io) {
  const file = fileOf(io, JSON_FILE);
  let text = null;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) {
    if (e.code !== 'ENOENT') throw e; // there, but locked: an empty start would be saved over it
  }
  if (text !== null) {
    try {
      const data = JSON.parse(text.replace(/^\uFEFF/, ''));
      if (data && Array.isArray(data.entries)) return data;
    } catch { /* unreadable: kept below */ }
    // The history cannot be scanned again: keep the broken file, never write over it.
    try { fs.renameSync(file, `${file}.broken-${io.now().getTime()}`); } catch { /* best effort */ }
  }
  return { version: 1, lastScanAt: null, entries: [] };
}

function sortEntries(entries) {
  return entries.sort((a, b) => a.project.localeCompare(b.project) || a.kind.localeCompare(b.kind) || a.portal.localeCompare(b.portal));
}

function renderMd(data) {
  const lines = [
    '# Wo Secrets angelegt sind',
    '',
    'Automatisch gepflegt von devops (`scripts/secret-inventory.js`). Nur Portal + Projekt — nie ein Wert, nie ein Name.',
    `Letzter Scan: ${data.lastScanAt ? data.lastScanAt.slice(0, 16).replace('T', ' ') : '—'}`,
    '',
    '| Projekt | Portal | Art | Anzahl | Zweck | seit | zuletzt gesehen | Quelle |',
    '|---|---|---|---|---|---|---|---|',
  ];
  for (const e of data.entries) {
    const art = e.kind === 'issuer' ? 'ausgestellt von' : 'gespeichert in';
    const count = e.count == null ? (e.verified === false ? 'ungeprüft' : '') : String(e.count);
    const seen = e.goneSince ? `entfernt ${e.goneSince}` : (e.lastSeen || '');
    const cell = (v) => String(v || '').replace(/\|/g, '/').replace(/\r?\n/g, ' ');
    lines.push(`| ${cell(e.project)} | ${cell(e.portal)} | ${art} | ${count} | ${cell(e.purpose)} | ${e.firstSeen || ''} | ${seen} | ${(e.sources || []).join(', ')} |`);
  }
  return `${lines.join('\n')}\n`;
}

/** Temp file + rename: a run that is cut off leaves the old file, not half of the new one. */
function writeWhole(file, text) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text);
  try {
    fs.renameSync(tmp, file);
  } catch {
    // Windows: a reader holds the target open
    fs.writeFileSync(file, text);
    fs.rmSync(tmp, { force: true });
  }
}

function save(io, data) {
  sortEntries(data.entries);
  fs.mkdirSync(claudeDir(io), { recursive: true });
  const json = `${JSON.stringify(data, null, 2)}\n`;
  const file = fileOf(io, JSON_FILE);
  let cur = null;
  try { cur = fs.readFileSync(file, 'utf8'); } catch { /* new */ }
  if (cur !== json) writeWhole(file, json);
  writeWhole(fileOf(io, MD_FILE), renderMd(data));
}

function cleanText(v, n = 80) {
  // a purpose is free text from a skill: cut it and drop anything that looks like a value
  const s = plain(v, n);
  return /(?=[\w+/=-]*\d)(?=[\w+/=-]*[A-Za-z])[\w+/=-]{24,}/.test(s) ? '' : s;
}

function plain(v, n = 80) {
  return String(v || '').replace(/[\r\n\t|]+/g, ' ').trim().slice(0, n);
}

function upsert(data, finding, source, today) {
  const e = {
    project: plain(finding.project) || MACHINE,
    portal: plain(finding.portal),
    kind: finding.kind === 'issuer' ? 'issuer' : 'store',
  };
  if (!e.portal) return null;
  let cur = data.entries.find((x) => keyOf(x) === keyOf(e));
  if (!cur) {
    cur = { ...e, firstSeen: today, sources: [] };
    data.entries.push(cur);
  }
  cur.lastSeen = today;
  delete cur.goneSince;
  if (!cur.sources.includes(source)) cur.sources.push(source);
  if (finding.count !== undefined) cur.count = finding.count;
  if (finding.verified === false) cur.verified = false; else delete cur.verified;
  const purpose = cleanText(finding.purpose);
  if (purpose) cur.purpose = purpose;
  return cur;
}

/** Record one place a secret was created. Idempotent; returns the entry. */
function record(finding, opts = {}) {
  const io = makeIo(opts);
  const data = load(io);
  const today = dayOf(io.now());
  const out = [];
  const entry = upsert(data, finding, finding.source || 'hook', today);
  if (entry) out.push(entry);
  const issuer = finding.name ? issuerOf(finding.name) : null;
  if (issuer && issuer !== finding.portal) out.push(upsert(data, { project: finding.project, portal: issuer, kind: 'issuer', purpose: finding.purpose }, finding.source || 'hook', today));
  save(io, data);
  return out;
}

// ---------------------------------------------------------------- scanning

function githubSlug(io, dir) {
  const r = io.run('git', ['-C', dir, 'remote', 'get-url', 'origin'], { timeout: 5000 });
  const m = r.status === 0 && r.stdout.trim().match(/github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i);
  return m ? `${m[1]}/${m[2]}` : null;
}

function parseJsonNames(text) {
  try {
    const list = JSON.parse(text);
    return Array.isArray(list) ? list.map((x) => x && x.name).filter(Boolean) : null;
  } catch { return null; }
}

/** Secret names of a dotenv-like file (values are never kept). */
function envNames(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return []; }
  return parseDotenv(text).entries.filter((e) => !['', '""', "''"].includes(e.raw.trim())).map((e) => e.name);
}

function listDir(dir) {
  try { return fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
}

function vercelAvailable(io) {
  if (io.vercel !== undefined) return io.vercel;
  const r = io.run(io.platform === 'win32' ? 'where' : 'which', ['vercel'], { timeout: 5000 });
  io.vercel = r.status === 0;
  return io.vercel;
}

/**
 * Findings of one project folder: `{findings, checked}`; `checked` lists the
 * portals this scan could verify — only those may be marked gone.
 */
function scanProject(io, dir, project) {
  const findings = [];
  const checked = new Set();
  const issuers = new Set();
  const addIssuers = (names) => names.forEach((n) => { const p = issuerOf(n); if (p) issuers.add(p); });
  let complete = true;

  const slug = githubSlug(io, dir);
  if (slug) {
    for (const [app, portal] of [['actions', PORTAL.ghActions], ['dependabot', PORTAL.ghDependabot]]) {
      const r = io.run('gh', ['secret', 'list', '-R', slug, '--app', app, '--json', 'name'], { timeout: CMD_TIMEOUT });
      const names = r.status === 0 ? parseJsonNames(r.stdout) : null;
      if (!names) { complete = false; continue; }
      checked.add(portal);
      if (names.length) findings.push({ project, portal, kind: 'store', count: names.length });
      addIssuers(names);
    }
  }

  if (fs.existsSync(path.join(dir, '.vercel', 'project.json'))) {
    if (vercelAvailable(io)) {
      const r = io.run('vercel', ['env', 'ls'], { cwd: dir, timeout: CMD_TIMEOUT, shell: io.platform === 'win32' });
      if (r.status === 0) {
        checked.add(PORTAL.vercel);
        const names = r.stdout.split(/\r?\n/).map((l) => (/^\s*([A-Z][A-Z0-9_]+)\s+(?:Encrypted|Sensitive|Plaintext|\(|•)/.exec(l) || [])[1]).filter(Boolean);
        const unique = [...new Set(names)];
        if (unique.length) findings.push({ project, portal: PORTAL.vercel, kind: 'store', count: unique.length });
        addIssuers(unique);
      } else {
        complete = false;
        findings.push({ project, portal: PORTAL.vercel, kind: 'store', verified: false });
      }
    } else {
      complete = false;
      findings.push({ project, portal: PORTAL.vercel, kind: 'store', verified: false });
    }
  }

  // local env files at the top level and one folder below (apps/, server/ …)
  const envFiles = [];
  const walk = (d, depth) => {
    for (const e of listDir(d)) {
      if (e.isDirectory()) {
        if (depth < 1 && !/^(?:node_modules|\.git|\.claude|dist|build|\.next|vendor|venv|\.venv)$/.test(e.name)) walk(path.join(d, e.name), depth + 1);
        if (e.name === '.secrets') {
          const n = listDir(path.join(d, e.name)).filter((x) => x.isFile()).length;
          if (n) findings.push({ project, portal: PORTAL.secretsDir, kind: 'store', count: n });
        }
      } else if (e.isFile()) {
        if (ENV_FILE.test(e.name) && !ENV_EXAMPLE.test(e.name)) envFiles.push(path.join(d, e.name));
        if (OAUTH_FILE.test(e.name)) issuers.add('Google Cloud Console');
      }
    }
  };
  walk(dir, 0);
  checked.add(PORTAL.envFile);
  checked.add(PORTAL.secretsDir);
  const envKeys = new Set();
  for (const f of envFiles) envNames(f).forEach((n) => { if (!NOT_SECRET.test(n.toUpperCase())) envKeys.add(n); });
  if (envKeys.size) findings.push({ project, portal: PORTAL.envFile, kind: 'store', count: envKeys.size });
  addIssuers([...envKeys]);

  for (const portal of issuers) findings.push({ project, portal, kind: 'issuer' });
  return { findings, checked, complete, issuers: true };
}

/** Per-user secrets under ~/.claude (devops API key & co.) — files only, never their content. */
function scanClaudeHome(io) {
  const dir = claudeDir(io);
  const names = [];
  for (const e of listDir(dir)) if (e.isFile() && /\.env$/i.test(e.name)) names.push(...envNames(path.join(dir, e.name)));
  const findings = [];
  if (names.length) findings.push({ project: CLAUDE_HOME, portal: PORTAL.envFile, kind: 'store', count: names.length });
  for (const p of new Set(names.map(issuerOf).filter(Boolean))) findings.push({ project: CLAUDE_HOME, portal: p, kind: 'issuer' });
  return { findings, checked: new Set([PORTAL.envFile]), complete: true, issuers: true };
}

/** Windows credential store: counts per project (a target naming a project) and the rest for this PC. */
function scanWinCred(io, projects) {
  if (io.platform !== 'win32') return null;
  const r = io.run('cmdkey', ['/list'], { timeout: CMD_TIMEOUT });
  if (r.status !== 0) return null;
  const targets = r.stdout.split(/\r?\n/).map((l) => (/^\s*(?:Target|Ziel)\s*:\s*(.+)$/i.exec(l) || [])[1]).filter(Boolean);
  const counts = new Map();
  for (const t of targets) {
    const low = t.toLowerCase();
    const hit = projects.find((p) => p.length > 3 && low.includes(p.toLowerCase()));
    const key = hit || MACHINE;
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  const findings = [...counts].map(([project, count]) => ({ project, portal: PORTAL.winCred, kind: 'store', count }));
  return { findings, checked: new Set([PORTAL.winCred]), complete: true, projects: [...new Set([MACHINE, ...projects])] };
}

function discover(io, roots) {
  const { discoverRepos } = require('./wip-watch.js');
  return discoverRepos(roots, io.home).filter((d) => !/[\\/]\.claude[\\/]worktrees[\\/]/.test(d));
}

function resolveRoots(io, override) {
  if (override && override.length) return override;
  let conf = {};
  try { conf = require('../hooks/lib/devops-config').load(io.home, { home: io.home }).values; } catch { /* defaults */ }
  const own = (conf.homeBackup && conf.homeBackup.inventoryRoots) || [];
  if (own.length) return own;
  const wip = (conf.wipWatch && conf.wipWatch.roots) || [];
  if (wip.length) return wip;
  const { recentProjects } = require('./recent-projects.js');
  return recentProjects({ root: claudeDir(io) }).map((p) => p.path);
}

/** Apply one scan result: found → seen today; scan-only entries of a verified portal that are missing → goneSince. */
function applyScan(data, result, projectsCovered, today) {
  const found = new Set();
  for (const f of result.findings) {
    const e = upsert(data, f, 'scan', today);
    if (e) found.add(keyOf(e));
  }
  for (const e of data.entries) {
    if (found.has(keyOf(e)) || e.goneSince || !projectsCovered.includes(e.project)) continue;
    if (!(e.sources || []).every((s) => s === 'scan')) continue;
    const verifiable = e.kind === 'issuer' ? Boolean(result.issuers && result.complete) : result.checked.has(e.portal);
    if (verifiable) e.goneSince = today;
  }
}

/** Two folders of one name are one project here: gone means gone from both. */
function mergeScans(a, b) {
  return {
    findings: [...a.findings, ...b.findings], checked: new Set([...a.checked].filter((p) => b.checked.has(p))),
    complete: a.complete && b.complete, issuers: true,
  };
}

/** Full refresh. */
function scan(opts = {}) {
  const io = makeIo(opts);
  const today = dayOf(io.now());
  const repos = discover(io, resolveRoots(io, opts.roots));
  const names = [];
  const results = new Map();
  for (const dir of repos) {
    const project = path.basename(dir);
    names.push(project);
    try {
      const r = scanProject(io, dir, project);
      results.set(project, results.has(project) ? mergeScans(results.get(project), r) : r);
    } catch { /* one broken project never stops the scan */ }
  }
  let claude = null;
  let win = null;
  try { claude = scanClaudeHome(io); } catch { /* ignore */ }
  try { win = scanWinCred(io, names); } catch { /* ignore */ }
  // Read only now: the queries above take minutes, and what a session recorded
  // meanwhile would be written over.
  const data = load(io);
  for (const [project, r] of results) applyScan(data, r, [project], today);
  if (claude) applyScan(data, claude, [CLAUDE_HOME], today);
  if (win) applyScan(data, win, win.projects, today);
  data.lastScanAt = io.now().toISOString();
  save(io, data);
  return { code: 0, data, repos: repos.length };
}

/** The home-backup hook: scan at most once per SCAN_EVERY_MS. */
function refreshIfDue(opts = {}) {
  const io = makeIo(opts);
  const last = Date.parse(load(io).lastScanAt || '') || 0;
  if (io.now().getTime() - last < SCAN_EVERY_MS) return { code: 0, ran: false };
  return { ...scan(opts), ran: true };
}

function summary(data) {
  const live = data.entries.filter((e) => !e.goneSince);
  const projects = new Set(live.map((e) => e.project));
  const portals = new Set(live.map((e) => e.portal));
  return `secret-inventory: ${projects.size} Projekte, ${portals.size} Portale, ${live.length} Einträge → ~/.claude/${MD_FILE}`;
}

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const out = { command };
  for (let i = 0; i < rest.length; i++) {
    const m = /^--(project|portal|purpose|kind|name|roots)$/.exec(rest[i]);
    if (m) out[m[1]] = rest[++i];
  }
  if (out.roots) out.roots = out.roots.split(',').map((s) => s.trim()).filter(Boolean);
  return out;
}

function main(argv = process.argv.slice(2)) {
  const a = parseArgs(argv);
  try {
    if (a.command === 'scan') {
      const r = scan({ roots: a.roots });
      process.stdout.write(`${summary(r.data)} (${r.repos} Repos gescannt)\n`);
      return 0;
    }
    if (a.command === 'refresh') {
      refreshIfDue();
      return 0;
    }
    if (a.command === 'record') {
      if (!a.project || !a.portal) {
        process.stderr.write('record needs --project and --portal\n');
        return 2;
      }
      record({ project: a.project, portal: a.portal, purpose: a.purpose, kind: a.kind, name: a.name, source: 'manual' });
      process.stdout.write(`recorded: ${a.project} → ${a.portal}\n`);
      return 0;
    }
    if (a.command === 'list') {
      const io = makeIo();
      save(io, load(io));
      process.stdout.write(fs.readFileSync(fileOf(io, MD_FILE), 'utf8'));
      return 0;
    }
  } catch (e) {
    process.stderr.write(`secret-inventory: ${String(e.message).split('\n')[0]}\n`);
    return 1;
  }
  process.stderr.write('usage: secret-inventory.js scan [--roots a,b] | refresh | record --project <p> --portal <portal> [--purpose <t>] [--kind store|issuer] [--name <KEY>] | list\n');
  return 2;
}

if (require.main === module) process.exit(main());

module.exports = {
  JSON_FILE, MD_FILE, SCAN_EVERY_MS, PORTAL, MACHINE,
  issuerOf, envNames, record, scan, scanProject, refreshIfDue, renderMd, load, parseArgs, main, summary,
};
