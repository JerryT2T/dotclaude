#!/usr/bin/env node
'use strict';
/**
 * @script cloud-status
 * @version 0.1.0
 * @plugin devops
 * @description "devops status" in a cloud container: five lines that say why something is
 *   missing here. Version, channel, repository, wake-up, GitHub. Reads only.
 *     node cloud-status.js [--session <id>] [--lang de|en]
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { isCloud, cloudRepo } = require('../hooks/lib/environment');

const ROOT = path.resolve(__dirname, '..');
const PLUGIN_REPO = 'https://github.com/JerryT2T/dotclaude';
const run = (cmd, args, cwd, timeout = 10000) => {
  try { return execFileSync(cmd, args, { cwd, encoding: 'utf8', timeout, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return null; }
};
const newer = (a, b) => { const [x, y] = [a, b].map((v) => v.split('.').map(Number)); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i]; return false; };

/** The plugin's own newest version on `channel`; null when the tags are not readable from here. */
function newest(channel) {
  const out = run('git', ['ls-remote', '--tags', '--refs', PLUGIN_REPO, `refs/tags/${channel}/v*`]);
  return out ? out.split('\n').map((l) => /\/v(\d+\.\d+\.\d+)$/.exec(l)).filter(Boolean).map((m) => m[1]).reduce((a, b) => (newer(b, a) ? b : a), '0.0.0') : null;
}

function collect({ cwd = process.cwd(), session = process.env.CLAUDE_CODE_SESSION_ID } = {}) {
  const { root, candidates } = cloudRepo({ cwd });
  const profile = require('../hooks/lib/cloud-profile').readProfile({ cwd });
  const channel = require('../hooks/lib/features').currentChannel({ cwd });
  const repo = root && {
    root, branch: run('git', ['branch', '--show-current'], root) || '(detached)',
    unpushed: Number(run('git', ['rev-list', '--count', 'HEAD', '--not', '--remotes'], root) || 0),
    dirty: (run('git', ['status', '--porcelain'], root) || '').split('\n').filter(Boolean).length,
  };
  const rights = root && run('gh', ['api', 'repos/{owner}/{repo}', '--jq', '[.full_name, .permissions.push] | @tsv'], root);
  return {
    version: JSON.parse(fs.readFileSync(path.join(ROOT, '.claude-plugin', 'plugin.json'), 'utf8')).version,
    newest: newest(channel), channel, profile: Boolean(profile.channel), repo, candidates,
    sendLaterRefused: Boolean(session) && require('../hooks/lib/cloud-wake').sendLaterRefused(session),
    github: rights ? { repo: rights.split('\t')[0], push: rights.split('\t')[1] === 'true' } : null,
  };
}

function lines(s, lang = 'de') {
  const de = lang !== 'en';
  const behind = s.newest && newer(s.newest, s.version);
  const r = s.repo;
  return [
    `Version: ${s.version}${behind ? (de ? `, neu ist ${s.newest} (Kopie im claude.ai-Konto aktualisieren: „Cloud updaten“)` : `, newest is ${s.newest} (update the claude.ai copy: "update cloud")`) : s.newest ? (de ? ', aktuell' : ', up to date') : (de ? ', neueste Version nicht lesbar' : ', newest version not readable')}`,
    `Channel: ${s.channel}${s.profile ? (de ? ' (aus dem Repo)' : ' (from the repo)') : (de ? ' (Vorgabe, das Repo nennt keinen: scripts/cloud-profile.js write am Computer)' : ' (default, the repo names none: scripts/cloud-profile.js write on the computer)')}`,
    r ? `Repo: ${r.root}, Branch ${r.branch}, ${de ? `${r.dirty} Datei(en) nicht committet, ${r.unpushed} Commit(s) nicht gepusht` : `${r.dirty} file(s) not committed, ${r.unpushed} commit(s) not pushed`}`
      : `Repo: ${s.candidates.length ? (de ? `mehrere (${s.candidates.join(', ')}), Pfad angeben` : `several (${s.candidates.join(', ')}), name the path`) : (de ? 'keins im Container' : 'none in the container')}`,
    de ? `Wecker: ${s.sendLaterRefused ? 'keiner, send_later wurde hier abgelehnt. Nur eine Nachricht weckt den Thread' : 'send_later, noch nicht versucht oder erlaubt. Ein Cron hält nur etwa 10 Minuten'}`
      : `Wake-up: ${s.sendLaterRefused ? 'none, send_later was refused here. Only a message wakes the thread' : 'send_later, not tried yet or allowed. A cron lasts only about 10 minutes'}`,
    `GitHub: ${s.github ? `${s.github.repo}, ${s.github.push ? (de ? 'Lesen und Schreiben' : 'read and write') : (de ? 'nur Lesen' : 'read only')}` : (de ? 'kein Zugriff (claude.ai/connect-github)' : 'no access (claude.ai/connect-github)')}`,
  ];
}

if (require.main === module) {
  const arg = (n) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : undefined; };
  if (!isCloud()) { console.log('cloud-status: only in a claude.ai cloud container'); process.exit(0); }
  const profile = require('../hooks/lib/cloud-profile').readProfile({});
  console.log(lines(collect({ session: arg('--session') || process.env.CLAUDE_CODE_SESSION_ID }), arg('--lang') || profile.language || 'de').join('\n'));
}

module.exports = { collect, lines };
