#!/usr/bin/env node
/**
 * @hook ss.tokens.scan
 * @version 0.5.0
 * @event SessionStart
 * @plugin devops
 * @description Scan project for expensive files and update config for the
 *   pre.tokens.guard hook. Detects the user's Claude plan and writes
 *   plan-specific thresholds. Identifies the top 20 largest source files.
 *   Runs detached (lib/deferred-results): the repo walk never holds SessionStart;
 *   its only output was a stderr note, so nothing is delivered later.
 */

require('../lib/plugin-guard');

const fs = require('fs');
const path = require('path');
const os = require('os');

// The repo root, not the raw cwd: a session sitting in a subdirectory must not
// scatter `<subdir>/.claude/token-config.json` files (lib/project-root.js).
const { projectRoot, stateClaudeDir } = require('../lib/project-root');
const cwd = projectRoot(process.cwd());
// A folder that is no work tree gets no `.claude/` — its state lives under ~/.claude/devops-state.
const CONFIG_DIR = stateClaudeDir(cwd);
const CONFIG_PATH = path.join(CONFIG_DIR, 'token-config.json');

const PLAN_DEFAULTS = require('../lib/plan-defaults');

const SKIP_DIRS = new Set([
  'node_modules', 'dist', '.angular', '.git', '.claude', 'out-tsc',
  'coverage', 'runtime', '.venv', '__pycache__', 'wheels', 'models',
  'logs', '.next', '.nuxt', 'target', 'bin', 'obj', 'vendor', 'build',
]);

const SKIP_EXT = new Set([
  '.whl', '.exe', '.bin', '.dll', '.so', '.dylib', '.pyc',
  '.zip', '.tar', '.gz', '.png', '.jpg', '.ico', '.svg',
  '.woff', '.woff2', '.ttf', '.eot', '.lock', '.map',
]);

// Generated trees whose names are ordinary words elsewhere: only next to their marker.
const UNITY_DIRS = new Set(['Library', 'Temp', 'Logs', 'UserSettings', 'MemoryCaptures']);
const VENV_MARKER = 'pyvenv.cfg';

/** A NUL in the first bytes: an asset, whose size says nothing about context cost. */
function isBinary(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(4096);
    return buf.subarray(0, fs.readSync(fd, buf, 0, buf.length, 0)).includes(0);
  } catch {
    return false; // unreadable: keep it listed, as before
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch { /* gone */ }
  }
}

function loadConfig() {
  try {
    return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  } catch (e) {
    // A typo or a locked file is not a missing one: saving over it would drop the chosen plan.
    return e.code === 'ENOENT' ? { tokensPerByte: 0.25, expensiveFiles: [] } : null;
  }
}

/**
 * Detect the Claude plan from available sources.
 *   1. CLAUDE_PLUGIN_CONFIG_claude_plan env var (set by Claude Code plugin system)
 *   2. Existing plan field in token-config.json (persisted from previous session)
 *   3. Plugin settings in global or project settings.json
 *   4. Default: max_20 (matches plugin.json default)
 */
function detectPlan(existingCfg) {
  const envPlan = process.env.CLAUDE_PLUGIN_CONFIG_claude_plan;
  if (envPlan && PLAN_DEFAULTS[envPlan]) return envPlan;

  if (existingCfg.plan && PLAN_DEFAULTS[existingCfg.plan]) return existingCfg.plan;

  // Check plugin config in settings.json
  const settingsPaths = [
    path.join(cwd, '.claude', 'settings.json'),
    path.join(os.homedir(), '.claude', 'settings.json'),
  ];
  for (const sp of settingsPaths) {
    try {
      const settings = JSON.parse(fs.readFileSync(sp, 'utf8'));
      const pluginCfg = settings.enabledPlugins?.['devops@dotclaude'] || settings.enabledPlugins?.['dotclaude-dev-ops@dotclaude-dev-ops'];
      if (pluginCfg?.config?.claude_plan && PLAN_DEFAULTS[pluginCfg.config.claude_plan]) {
        return pluginCfg.config.claude_plan;
      }
    } catch {}
  }

  return 'max_20';
}

function saveConfig(cfg) {
  try {
    if (!fs.existsSync(CONFIG_DIR)) fs.mkdirSync(CONFIG_DIR, { recursive: true });
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2));
  } catch {}
}

function scanFiles(dir, results = []) {
  if (!fs.existsSync(dir)) return results;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return results; }
  if (entries.some(e => e.name === VENV_MARKER)) return results; // a virtualenv, whatever its name
  const unity = entries.some(e => e.name === 'ProjectSettings') && entries.some(e => e.name === 'Assets');
  for (const e of entries) {
    if (SKIP_DIRS.has(e.name) || (unity && UNITY_DIRS.has(e.name))) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      scanFiles(full, results);
    } else {
      if (SKIP_EXT.has(path.extname(e.name).toLowerCase())) continue;
      try {
        const stat = fs.statSync(full);
        results.push({
          path: path.relative(cwd, full).replace(/\\/g, '/'),
          size: stat.size,
          estimatedTokens: Math.ceil(stat.size * 0.25),
        });
      } catch {}
    }
  }
  return results;
}

// Cooldown: skip if token-config.json was updated < 10 min ago
const COOLDOWN_MS = 10 * 60 * 1000;
try {
  const stat = fs.statSync(CONFIG_PATH);
  if (Date.now() - stat.mtimeMs < COOLDOWN_MS) process.exit(0);
} catch {}

// Off the critical path: the walk timed out 22x in the 2026-10 audit and its
// output (stderr only) is informational. The worker re-runs this script.
if (require.main === module && require('../lib/deferred-results').deferOrRun({ name: 'tokens-scan', script: __filename })) process.exit(0);

// Main
const cfg = loadConfig();
if (!cfg || typeof cfg !== 'object') {
  process.stderr.write(`[ss.tokens.scan] ${CONFIG_PATH} cannot be read as JSON, left as it is\n`);
  process.exit(0);
}
const plan = detectPlan(cfg);
const planDefaults = PLAN_DEFAULTS[plan] || PLAN_DEFAULTS.max_20;

const allFiles = scanFiles(cwd);
allFiles.sort((a, b) => b.estimatedTokens - a.estimatedTokens);

cfg.plan = plan;
cfg.estimatedLimitTokens = planDefaults.estimatedLimitTokens;
cfg.confirmThresholdPct = planDefaults.confirmThresholdPct;
cfg.tokensPerByte = 0.25;
// Binaries would fill all 20 places in a game or media repo and leave its big text files unguarded.
const costly = [];
for (const f of allFiles) {
  if (costly.length === 20) break;
  if (!isBinary(path.join(cwd, f.path))) costly.push(f);
}
cfg.expensiveFiles = costly.map(f => ({
  path: f.path,
  estimatedTokens: f.estimatedTokens,
}));

saveConfig(cfg);

const threshold = Math.round(planDefaults.estimatedLimitTokens * planDefaults.confirmThresholdPct);
const topFile = cfg.expensiveFiles[0];
if (topFile) {
  process.stderr.write(
    `[ss.tokens.scan] plan=${plan} threshold=${threshold.toLocaleString('en-US')} tokens ` +
    `(${(planDefaults.confirmThresholdPct * 100).toFixed(0)}% of 200K). ` +
    `Scanned ${allFiles.length} files. ` +
    `Largest: ${topFile.path} (~${topFile.estimatedTokens.toLocaleString('en-US')} tokens)\n`
  );
}
