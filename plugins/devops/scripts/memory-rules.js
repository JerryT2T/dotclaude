#!/usr/bin/env node
'use strict';
/**
 * @script memory-rules
 * @version 0.1.0
 * @plugin devops
 * @description Lists rules about devops behaviour that lie in memory, so they can move into issues once (#1481).
 *   Read only: it changes and removes nothing.
 *
 *   memory-rules.js               auto-memory of every project on this computer
 *   memory-rules.js --stdin       a text piped in, e.g. the memory of a Claude Project a thread has read
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { findRules } = require('../hooks/lib/memory-rule');

/** @returns {{file:string, rules:string[]}[]} */
function scan(home = os.homedir()) {
  const root = path.join(home, '.claude', 'projects');
  const out = [];
  let projects = [];
  try { projects = fs.readdirSync(root); } catch { return out; }
  for (const project of projects) {
    const dir = path.join(root, project, 'memory');
    let files = [];
    try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.md')); } catch { continue; }
    for (const f of files) {
      let text = '';
      try { text = fs.readFileSync(path.join(dir, f), 'utf8'); } catch { continue; }
      const rules = [...new Set(findRules(text))];
      if (rules.length) out.push({ file: path.join(dir, f), rules });
    }
  }
  return out;
}

const render = (hits) => (hits.length
  ? hits.map((h) => `${h.file}\n${h.rules.map((r) => `  - ${r.slice(0, 200)}`).join('\n')}`).join('\n')
  : 'no devops rule found in memory');

if (require.main === module) {
  const hits = process.argv.includes('--stdin')
    ? [{ file: '(stdin)', rules: findRules(fs.readFileSync(0, 'utf8')) }].filter((h) => h.rules.length)
    : scan();
  process.stdout.write(`${render(hits)}\n`);
}

module.exports = { scan, render };
