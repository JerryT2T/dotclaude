#!/usr/bin/env node
/**
 * @hook post.secrets.inventory
 * @version 0.1.0
 * @event PostToolUse
 * @plugin devops
 * @matcher Bash|PowerShell
 * @description Keeps the secret inventory (scripts/secret-inventory.js,
 *   ~/.claude/key-portals.json) current the moment a secret is created on a
 *   portal: `gh secret set`, `vercel env add`, `wrangler secret put`,
 *   `supabase secrets set`, `fly secrets set`, `firebase functions:secrets:set`,
 *   `gcloud secrets create`, `netlify env:set`, `railway variables --set`,
 *   `heroku config:set`, `cmdkey /add`. Records project + portal only — the
 *   secret's name is used in memory to derive the issuing portal and is never
 *   stored; values never reach this hook's output. Silent; fail open.
 */

require('../lib/plugin-guard');

const path = require('path');
const { spawnSync } = require('child_process');

// [regex, portal, index of the capture group holding the secret name (0 = none)]
const RULES = [
  [/\bgh\s+secret\s+set\s+([A-Za-z_][\w-]*)/, 'GitHub Actions secrets', 1],
  [/\bvercel(?:\.cmd)?\s+env\s+add\s+([A-Za-z_][\w-]*)/, 'Vercel env', 1],
  [/\bwrangler\s+secret\s+put\s+([A-Za-z_][\w-]*)/, 'Cloudflare Workers secrets', 1],
  [/\bsupabase\s+secrets\s+set\s+([A-Za-z_][\w-]*)?/, 'Supabase Edge-Function-Secrets', 1],
  [/\b(?:fly|flyctl)\s+secrets\s+set\s+([A-Za-z_][\w-]*)?/, 'Fly.io secrets', 1],
  [/\bfirebase\s+functions:secrets:set\s+([A-Za-z_][\w-]*)/, 'Google Secret Manager', 1],
  [/\bgcloud\s+secrets\s+(?:create|versions\s+add)\s+([A-Za-z_][\w-]*)/, 'Google Secret Manager', 1],
  [/\bnetlify\s+env:set\s+([A-Za-z_][\w-]*)/, 'Netlify env', 1],
  [/\brailway\s+variables\s+(?:--set|-s)\s+["']?([A-Za-z_][\w-]*)/, 'Railway variables', 1],
  [/\bheroku\s+config:set\s+([A-Za-z_][\w-]*)/, 'Heroku config vars', 1],
  [/\bcmdkey(?:\.exe)?\s+\/(?:add|generic):/i, 'Windows-Anmeldeinformationen', 0],
  [/\bNew-StoredCredential\b/i, 'Windows-Anmeldeinformationen', 0],
];

/** `[{portal, name, repo}]` for every secret-creating command in `cmd`. */
function classify(cmd) {
  const text = String(cmd || '');
  const out = [];
  for (const [re, portal, group] of RULES) {
    const g = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
    let m;
    while ((m = g.exec(text))) {
      const tail = text.slice(m.index, m.index + 400).split(/[;&|\n]/)[0];
      const repo = portal === 'GitHub Actions secrets' ? (/\s(?:-R|--repo)[\s=]+["']?([\w.-]+\/[\w.-]+)/.exec(tail) || [])[1] : undefined;
      out.push({ portal, name: group ? m[group] : undefined, repo });
    }
  }
  return out;
}

function projectOf(cwd, repo) {
  if (repo) return repo.split('/')[1];
  if (!cwd) return null;
  const r = spawnSync('git', ['-C', cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
  const common = r.status === 0 ? r.stdout.trim() : '';
  if (common && path.basename(common) === '.git') return path.basename(path.dirname(common));
  return path.basename(cwd);
}

function main(hook, opts = {}) {
  const cmd = hook && hook.tool_input && hook.tool_input.command;
  const hits = classify(cmd);
  if (!hits.length) return null;
  const inv = require('../../scripts/secret-inventory.js');
  for (const h of hits) {
    const project = (opts.projectOf || projectOf)(hook.cwd, h.repo);
    const isWin = h.portal === 'Windows-Anmeldeinformationen';
    inv.record({ project: isWin && !project ? inv.MACHINE : project, portal: h.portal, kind: 'store', name: h.name, source: 'hook' }, { home: opts.home });
  }
  return null;
}

if (require.main === module) {
  try { require('../lib/hook-input').runHook(main, { event: 'PostToolUse' }); } catch { /* fail open */ }
}

module.exports = { main, classify, projectOf };
