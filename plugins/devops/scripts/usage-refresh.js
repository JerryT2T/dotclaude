#!/usr/bin/env node
/**
 * @script usage-refresh
 * @version 0.1.0
 * @plugin devops
 * @description Starts one detached, login-free usage scrape when
 *   ~/.claude/usage-live.json is older than --max-age-min (hooks/lib/budget.js
 *   maybeRefreshUsage: the machine-wide cooldown, the failure backoff and the
 *   "scraper ran here before" check still hold). Never waits for the scrape.
 *   The devops Home pane calls it on open, on ↻ and while it stays open, so the
 *   figures follow an out-of-cycle reset and other sessions' use.
 *
 *   Usage:
 *     node usage-refresh.js [--max-age-min <n>] [--json]
 *
 *   Prints `{"started":bool,"ageMinutes":n|null}` with --json, else one line.
 */
'use strict';

const path = require('path');
const { readBudget, maybeRefreshUsage } = require('../hooks/lib/budget');

function parseMaxAge(argv) {
  const i = argv.indexOf('--max-age-min');
  const n = i >= 0 ? Number(argv[i + 1]) : 2;
  return Number.isFinite(n) && n >= 0 ? n : 2;
}

function run(argv = process.argv.slice(2), opts = {}) {
  const maxAgeMinutes = parseMaxAge(argv);
  const b = readBudget(opts);
  const started = maybeRefreshUsage(b, {
    ...opts,
    pluginRoot: opts.pluginRoot || path.resolve(__dirname, '..'),
    unattended: true,
    maxAgeMinutes,
  });
  return { started, ageMinutes: b ? b.ageMinutes : null };
}

if (require.main === module) {
  const out = run();
  const json = process.argv.includes('--json');
  process.stdout.write(json ? `${JSON.stringify(out)}\n` : `${out.started ? 'usage refresh started' : 'usage fresh enough or refresh not possible'}\n`);
}

module.exports = { run, parseMaxAge };
