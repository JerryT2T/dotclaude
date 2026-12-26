#!/usr/bin/env node
'use strict';
/**
 * @script ui-check
 * @version 0.1.0
 * @plugin devops
 * @description Opens a page of the project in headless Chromium and says what a person would
 *   notice: a picture, console errors, uncaught exceptions, failed requests. For sessions
 *   without a browser pane or a desktop, above all claude.ai cloud containers, where Chromium
 *   and Playwright are installed. A headless look is not a test on a device: the report carries
 *   the wording to use, and a claim never goes beyond it.
 *
 *     node ui-check.js <url|file.html> [--out <dir>] [--name <name>] [--size 1280x800] [--dark]
 *          [--mobile] [--full] [--wait <selector>] [--click <selector>]… [--expect <text>]… [--timeout 30]
 *
 *   JSON on stdout. Exit 0: nothing wrong seen. Exit 1: something is wrong, listed in `problems`.
 *   Exit 2: the check did not run (no browser, page not reachable): say so, claim nothing.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');
const { createRequire } = require('module');

/* global document, window -- runs in the page, inside page.evaluate */
const HELP = 'usage: ui-check.js <url|file.html> [--out <dir>] [--name <name>] [--size 1280x800] [--dark] [--mobile] [--full] [--wait <selector>] [--click <selector>]… [--expect <text>]… [--timeout <s>]';
const WORDING = { de: 'headless geprüft (Chromium ohne Bildschirm, kein echtes Gerät)', en: 'checked headless (Chromium without a screen, no real device)' };
const MAX_LINES = 20;

class NotRun extends Error {}

function parse(argv) {
  const o = { click: [], expect: [], size: '1280x800', timeout: 30 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { if (o.target) throw new NotRun(`one page per call: ${a}`); o.target = a; continue; }
    const k = a.slice(2);
    if (['dark', 'mobile', 'full'].includes(k)) { o[k] = true; continue; }
    if (!['out', 'name', 'size', 'wait', 'click', 'expect', 'timeout'].includes(k) || argv[i + 1] === undefined) throw new NotRun(`${a}: unknown flag or no value\n${HELP}`);
    const v = argv[++i];
    if (Array.isArray(o[k])) o[k].push(v); else o[k] = v;
  }
  if (!o.target) throw new NotRun(HELP);
  const size = /^(\d{2,5})x(\d{2,5})$/.exec(o.size);
  if (!size) throw new NotRun('--size needs the form 1280x800');
  o.viewport = { width: Number(size[1]), height: Number(size[2]) };
  o.timeoutMs = Math.max(1, Number(o.timeout) || 30) * 1000;
  return o;
}

function toUrl(target) {
  if (/^https?:\/\//i.test(target)) return target;
  const file = path.resolve(target);
  if (!fs.existsSync(file)) throw new NotRun(`no such page: ${target}`);
  return pathToFileURL(file).href;
}

/** Playwright of the project, else the container's. Never installs one. */
function playwright(cwd = process.cwd()) {
  const own = createRequire(path.join(cwd, 'x.js'));
  for (const load of [() => own('playwright'), () => own('playwright-core'), () => own('@playwright/test'), () => require('playwright')]) {
    try { const p = load(); if (p.chromium) return p; } catch { /* next */ }
  }
  throw new NotRun('no Playwright here: use the browser tools of this session (deep-knowledge/browser-tool-strategy.md), or say that the UI was not looked at');
}

async function launch(pw) {
  const tries = [{}, { executablePath: '/opt/pw-browsers/chromium' }, { channel: 'chrome' }, { channel: 'msedge' }];
  let last;
  for (const t of tries) {
    if (t.executablePath && !fs.existsSync(t.executablePath)) continue;
    try { return await pw.chromium.launch({ headless: true, ...t }); } catch (e) { last = e; }
  }
  throw new NotRun(`no browser starts: ${String(last && last.message).split('\n')[0]}`);
}

const short = (s) => String(s).replace(/\s+/g, ' ').trim().slice(0, 300);
const add = (list, v) => { if (list.length < MAX_LINES && !list.includes(v)) list.push(v); };

async function check(o) {
  const url = toUrl(o.target);
  const browser = await launch(playwright());
  const problems = [];
  const warnings = [];
  try {
    const context = await browser.newContext({
      viewport: o.mobile ? { width: 390, height: 844 } : o.viewport, deviceScaleFactor: 2, isMobile: !!o.mobile, hasTouch: !!o.mobile,
      colorScheme: o.dark ? 'dark' : 'light',
    });
    const page = await context.newPage();
    page.setDefaultTimeout(o.timeoutMs);
    page.on('console', (m) => { if (m.type() === 'error') add(problems, `console: ${short(m.text())}`); else if (m.type() === 'warning') add(warnings, short(m.text())); });
    page.on('pageerror', (e) => add(problems, `exception: ${short(e.message)}`));
    // An aborted request is the page's own doing (navigation, cancelled fetch).
    page.on('requestfailed', (r) => { const why = r.failure() && r.failure().errorText; if (why !== 'net::ERR_ABORTED') add(problems, `request failed: ${r.method()} ${short(r.url())} (${why})`); });
    page.on('response', (r) => { if (r.status() >= 400) add(problems, `HTTP ${r.status()}: ${r.request().method()} ${short(r.url())}`); });
    let open = 0;
    let quietSince = Date.now();
    page.on('request', () => { open++; });
    for (const done of ['requestfinished', 'requestfailed']) page.on(done, () => { open--; quietSince = Date.now(); });
    // The 'networkidle' load state is reached once and stays reached; what a click starts needs its own wait.
    const settle = async () => {
      const until = Date.now() + Math.min(3000, o.timeoutMs);
      quietSince = Date.now();
      while (Date.now() < until && (open > 0 || Date.now() - quietSince < 300)) await page.waitForTimeout(50);
    };
    page.on('dialog', (d) => { add(warnings, `dialog dismissed: ${short(d.message())}`); d.dismiss().catch(() => {}); });

    try { await page.goto(url, { waitUntil: 'load', timeout: o.timeoutMs }); } catch (e) { throw new NotRun(`page not reachable: ${short(e.message)}`); }
    // A page with a poll or a socket never gets idle; the picture is taken all the same.
    await page.waitForLoadState('networkidle', { timeout: Math.min(3000, o.timeoutMs) }).catch(() => {});
    const step = async (what, fn) => { try { await fn(); } catch (e) { add(problems, `${what}: ${short(String(e.message).split('\n')[0])}`); } };
    if (o.wait) await step(`never appeared: ${o.wait}`, () => page.waitForSelector(o.wait));
    for (const s of o.click) await step(`click failed: ${s}`, () => page.click(s));
    if (o.click.length) await settle();
    for (const t of o.expect) if (!(await page.locator('body').innerText()).includes(t)) add(problems, `text not on the page: ${short(t)}`);

    const seen = await page.evaluate(() => {
      // innerText of a hidden <body> still returns its text; an icon sprite is a hidden <svg>.
      const drawn = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && window.getComputedStyle(el).visibility !== 'hidden'; };
      const b = document.body;
      return {
        title: document.title,
        empty: !b || window.getComputedStyle(b).display === 'none'
          || (!b.innerText.trim() && ![...document.querySelectorAll('img,svg,canvas,video,iframe,input,textarea,select,button')].some(drawn)),
        wider: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      };
    });
    if (seen.empty) add(problems, 'the page is empty');
    if (seen.wider > 1) add(warnings, `the page scrolls sideways by ${seen.wider}px`);

    const out = path.resolve(o.out || path.join(os.tmpdir(), 'ui-check'));
    fs.mkdirSync(out, { recursive: true });
    const picture = path.join(out, `${(o.name || 'page').replace(/[^\w.-]+/g, '-')}${o.mobile ? '-mobile' : ''}${o.dark ? '-dark' : ''}.png`);
    await page.screenshot({ path: picture, fullPage: !!o.full });
    return { ran: true, ok: problems.length === 0, checked: 'headless', say: WORDING, url: page.url(), title: seen.title, picture, problems, warnings };
  } finally {
    await browser.close().catch(() => {});
  }
}

if (require.main === module) {
  (async () => {
    if (process.argv.includes('--help')) { console.log(HELP); return 0; }
    try {
      const r = await check(parse(process.argv.slice(2)));
      console.log(JSON.stringify(r, null, 2));
      return r.ok ? 0 : 1;
    } catch (e) {
      console.log(JSON.stringify({ ran: false, ok: false, error: e instanceof NotRun ? e.message : short(e && e.message) }, null, 2));
      return 2;
    }
  })().then((code) => { process.exitCode = code; });
}

module.exports = { parse, toUrl, check };
