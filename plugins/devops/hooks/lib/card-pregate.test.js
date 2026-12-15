import { describe, test, expect, beforeEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { check, dismissedNames, findings, findTranscript, REFUSED_PREFIX } = require('./card-pregate.js');
const { decideAction } = require('./card-guard.js');

/**
 * The pre-check is an earlier copy of stop.flow.guard's payload gates 3, 4,
 * 4b and 5. The parity tests below feed the SAME situation to both and demand
 * the same verdict — the pre-check may never pass what the Stop gate blocks
 * for these gates, and never refuse what it passes.
 */

const AGENT_LAUNCH_TEXT =
  'Async agent launched successfully. (This tool result is internal metadata — never quote or ' +
  'paste any part of it, including the agentId below, into a user-facing reply.)\n' +
  "agentId: a75d674f7108dd6c8 (internal ID - do not mention to user. Use SendMessage with to: " +
  "'a75d674f7108dd6c8', summary: '<5-10 word recap>' to continue this agent.)\n" +
  'The agent is working in the background.';

function toolUse(id, name, input) {
  return JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } });
}
function toolResult(id, text) {
  return JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: text, tool_use_id: id }] } });
}
const OPEN_AGENT = [
  toolUse('toolu_1', 'Agent', { subagent_type: 'devops:research', run_in_background: true }),
  toolResult('toolu_1', AGENT_LAUNCH_TEXT),
].join('\n');

let home;
let tmp;
let sid;
let n = 0;

function setup({ transcript = '', validationPending = false } = {}) {
  sid = `vitest-pregate-${process.pid}-${Date.now()}-${n++}`;
  if (transcript) {
    const dir = path.join(home, '.claude', 'projects', 'C--repo');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${sid}.jsonl`), transcript + '\n');
  }
  if (validationPending) fs.writeFileSync(path.join(os.tmpdir(), `dotclaude-devops-validation-pending-${sid}`), '1');
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'pregate-home-'));
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pregate-tmp-'));
});

const ok = { variant: 'ready', summary: 'Login-Formular validiert jetzt E-Mails', validation: [{ requirement: 'r', status: 'met', evidence: 'e' }] };

describe('card-pregate — findings', () => {
  test('a clean payload has no findings', () => {
    expect(findings(ok, { validationPending: true, openTasks: [] })).toEqual([]);
  });

  test('status word in the title', () => {
    const r = findings({ ...ok, summary: '3 Agenten laufen noch' }, { openTasks: [] });
    expect(r).toHaveLength(1);
    expect(r[0]).toMatch(/Title carries a status word/);
  });

  test('validation owed and missing', () => {
    const r = findings({ variant: 'ready', summary: 'x' }, { validationPending: true, openTasks: [] });
    expect(r.join()).toMatch(/Validation required/);
    // An empty array attests nothing — same as the MCP's attestation rule.
    expect(findings({ variant: 'ready', summary: 'x', validation: [] }, { validationPending: true }).join()).toMatch(/Validation required/);
  });

  test('requirement gap: partial without waitsOn', () => {
    const r = findings({ ...ok, validation: [{ requirement: 'mobile', status: 'partial', evidence: 'e' }] }, { openTasks: [] });
    expect(r.join()).toMatch(/Requirement gaps/);
  });

  test('aborted / paused cards are exempt from the gap gate', () => {
    for (const variant of ['aborted', 'paused']) {
      expect(findings({ ...ok, variant, validation: [{ requirement: 'x', status: 'unmet' }] }, { openTasks: [] })).toEqual([]);
    }
  });

  test('waitsOn pending with no open task is a gap only when the task count is known', () => {
    const v = [{ requirement: 'r', status: 'partial', waitsOn: 'pending', evidence: 'qa runs' }];
    expect(findings({ ...ok, validation: v }, { openTasks: [] }).join()).toMatch(/Requirement gaps/);
    expect(findings({ ...ok, validation: v }, { openTasks: null })).toEqual([]);
    expect(findings({ ...ok, validation: v, pending: [{ name: 'qa' }] }, { openTasks: ['qa'] })).toEqual([]);
  });

  test('open background work without `pending`', () => {
    expect(findings(ok, { openTasks: ['devops:research'] }).join()).toMatch(/STILL RUNNING/);
    expect(findings({ ...ok, pending: [{ name: 'devops:research', kind: 'agent' }] }, { openTasks: ['devops:research'] })).toEqual([]);
  });

  test('#807 pendingDismissed with a reason is accepted; a ship card ignores its own ship agent', () => {
    const r = findings(ok, { openTasks: ['uv tool install x'] });
    expect(r.join()).toMatch(/pendingDismissed/);
    expect(r.join()).toMatch(/NEVER invent a `pending` entry/);
    expect(r.join()).toMatch(/TaskOutput/);
    expect(findings({ ...ok, pendingDismissed: 'hook-spawned install, not mine' }, { openTasks: ['uv tool install x'] })).toEqual([]);
    expect(findings({ ...ok, pendingDismissed: 'too short reason' }, { openTasks: ['a'] }).join()).toMatch(/STILL RUNNING/);
    expect(findings({ ...ok, variant: 'ship-successful' }, { openTasks: ['ship the fix'] }).join()).toMatch(/ship the fix/);
    expect(dismissedNames({ ...ok, pendingDismissed: 'hook-spawned install, not mine' }, ['uv tool install x'])).toEqual(['uv tool install x']);
    expect(dismissedNames(ok, ['uv tool install x'])).toEqual([]);
    expect(findings({ ...ok, variant: 'ship-successful' }, { openTasks: ['devops:do-ship'] })).toEqual([]);
  });

  test('REGRESSION: a cwd whose backslashes Bash halved away is refused, a real path is not', () => {
    // The concept URL line vanished: `C:\Users\x` reached the card as `C:Usersx`
    // and conceptUrl() found no state file under it — silently.
    const r = findings({ ...ok, cwd: 'C:UsersJeremIdeaProjectsdotclaude' }, { openTasks: [] });
    expect(r).toHaveLength(1);
    expect(r[0]).toMatch(/`cwd` is not a usable path: "C:UsersJeremIdeaProjectsdotclaude"/);
    expect(r[0]).toMatch(/forward slashes/);
    for (const cwd of ['C:\\Users\\x', 'C:/Users/x', '/home/x', 'repo', '', 'C:']) {
      expect(findings({ ...ok, cwd }, { openTasks: [] })).toEqual([]);
    }
  });

  test('several findings are all named at once', () => {
    const r = findings({ variant: 'ready', summary: 'wartet' }, { validationPending: true, openTasks: ['x'] });
    expect(r).toHaveLength(3);
  });
});

describe('card-pregate — parity with stop.flow.guard', () => {
  const stopVerdict = (input, { validationPending = false, openTasks = [] } = {}) => decideAction({
    workHappened: true, cardRendered: true, stopHookActive: false, substantial: true, silent: false,
    validationPending,
    validationAttested: Array.isArray(input.validation) && input.validation.length > 0,
    validationOpen: ['aborted', 'paused'].includes(input.variant) ? [] : require('./validation-gaps.js').openItems(input.validation),
    openTasksKnown: true, openTaskNames: openTasks,
    pendingAttested: Array.isArray(input.pending) && input.pending.length > 0,
    cardText: `### **✨✨✨ ${input.summary} ✨✨✨**`, cardRelayed: true,
  }).action;

  const cases = [
    [ok, {}],
    [{ ...ok, summary: 'Noch nicht fertig' }, {}],
    [{ variant: 'ready', summary: 'x' }, { validationPending: true }],
    [{ ...ok, validation: [{ requirement: 'r', status: 'unmet' }] }, {}],
    // Gate Q (#714) is the pre-check's own — the parity case carries its question.
    [{ ...ok, validation: [{ requirement: 'r', status: 'partial', waitsOn: 'user', evidence: 'listen' }], open: ['r?'] }, {}],
    [{ ...ok, validation: [{ requirement: 'r', status: 'partial', waitsOn: 'pending', evidence: 'qa' }] }, { openTasks: [] }],
    [ok, { openTasks: ['devops:qax'] }],
    [{ ...ok, pending: [{ name: 'devops:qax' }] }, { openTasks: ['devops:qax'] }],
    [{ ...ok, variant: 'aborted', validation: [{ requirement: 'r', status: 'unmet' }] }, {}],
  ];

  test.each(cases.map((c, i) => [i, ...c]))('case %i: same verdict', (_i, input, ctx) => {
    const pre = findings(input, { validationPending: false, openTasks: [], ...ctx }).length > 0 ? 'block' : 'pass';
    expect(pre).toBe(stopVerdict(input, ctx));
  });
});

describe('card-pregate — check (flags, transcript, one refusal per finding)', () => {
  test('finds the transcript under any project dir', () => {
    setup({ transcript: OPEN_AGENT });
    expect(findTranscript(sid, home)).toMatch(new RegExp(`${sid}\\.jsonl$`));
    expect(findTranscript('../etc', home)).toBeNull();
  });

  test('an open agent in the transcript refuses a card without pending', () => {
    setup({ transcript: OPEN_AGENT });
    const r = check({ ...ok, session_id: sid }, { home, tmp });
    expect(r.refuse).toBe(true);
    expect(r.text).toMatch(/^\[card-pregate\] Not rendered/);
    expect(r.text).toMatch(/devops:research/);
    expect(r.text).not.toMatch(/\[stop\.flow\.guard\]/);
  });

  test('the same findings a second time render anyway — never a lock-out', () => {
    setup({ transcript: OPEN_AGENT });
    expect(check({ ...ok, session_id: sid }, { home, tmp }).refuse).toBe(true);
    expect(check({ ...ok, session_id: sid }, { home, tmp }).refuse).toBe(false);
    expect(fs.existsSync(path.join(tmp, `${REFUSED_PREFIX}-${sid}`))).toBe(false);
  });

  test('a fixed payload passes and clears the refusal record', () => {
    setup({ transcript: OPEN_AGENT });
    expect(check({ ...ok, session_id: sid }, { home, tmp }).refuse).toBe(true);
    expect(check({ ...ok, session_id: sid, pending: [{ name: 'devops:research', kind: 'agent' }] }, { home, tmp }).refuse).toBe(false);
    expect(fs.existsSync(path.join(tmp, `${REFUSED_PREFIX}-${sid}`))).toBe(false);
  });

  test('the validation-pending session flag is read', () => {
    setup({ validationPending: true });
    const r = check({ variant: 'ready', summary: 'x', session_id: sid }, { home, tmp });
    expect(r.refuse).toBe(true);
    expect(r.text).toMatch(/Validation required/);
  });

  test('no transcript: only the input gates apply; pending is taken at its word', () => {
    setup();
    const v = [{ requirement: 'r', status: 'partial', waitsOn: 'pending', evidence: 'qa' }];
    expect(check({ ...ok, validation: v, session_id: sid }, { home, tmp }).refuse).toBe(false);
    expect(check({ ...ok, summary: 'läuft noch', session_id: sid }, { home, tmp }).refuse).toBe(true);
  });

  test('no session id → never refuses', () => {
    expect(check({ ...ok, summary: 'läuft' }, { home, tmp }).refuse).toBe(false);
    expect(check({ ...ok, summary: 'läuft', session_id: 'unknown' }, { home, tmp }).refuse).toBe(false);
  });
});

// #612 — the Light check owed by stop.flow.browsertest is asked BEFORE the card,
// so a deliberate skip lands on the card instead of as prose below it.
describe('card-pregate — verification owed (#612)', () => {
  const owed = { kind: 'runner', red: false };
  const skip = { skipped: true, reason: 'plugin hook, no startable surface' };
  const light = (name, content = '1') => fs.writeFileSync(path.join(os.tmpdir(), `dotclaude-devops-${name}-${sid}`), content);
  const clearLight = () => {
    for (const name of ['light-pending', 'light-verified', 'light-kind', 'light-red', 'light-bgrun']) {
      try { fs.unlinkSync(path.join(os.tmpdir(), `dotclaude-devops-${name}-${sid}`)); } catch { /* not written */ }
    }
  };

  test('owed and no skip → one finding naming both ways out', () => {
    const r = findings(ok, { verificationOwed: owed });
    expect(r).toHaveLength(1);
    expect(r[0]).toMatch(/passing test run/);
    expect(r[0]).toMatch(/verification: \{ skipped: true, reason/);
  });

  test('a red run is named as such', () => {
    expect(findings(ok, { verificationOwed: { kind: 'runner', red: true } })[0]).toMatch(/FAILED/);
  });

  test('a skip with a reason satisfies it; a skip without one does not', () => {
    expect(findings({ ...ok, verification: skip }, { verificationOwed: owed })).toEqual([]);
    expect(findings({ ...ok, verification: { skipped: true, reason: '  ' } }, { verificationOwed: owed })).toHaveLength(1);
    expect(findings({ ...ok, verification: { skipped: false, reason: 'x' } }, { verificationOwed: owed })).toHaveLength(1);
  });

  test('cards that finish no code work are exempt', () => {
    for (const variant of ['analysis', 'aborted', 'paused', 'test-minimal', 'fallback']) {
      expect(findings({ ...ok, variant }, { verificationOwed: owed }), variant).toEqual([]);
    }
  });

  test('check reads the Light flags: owed → refused once, then rendered', () => {
    setup();
    try {
      light('light-pending', 'a.js');
      light('light-kind', 'runner');
      const first = check({ ...ok, session_id: sid }, { home, tmp });
      expect(first.refuse).toBe(true);
      expect(first.text).toMatch(/verification: \{ skipped: true/);
      expect(check({ ...ok, session_id: sid }, { home, tmp }).refuse).toBe(false);
    } finally { clearLight(); }
  });

  test('check: a skip on the card, a verified run or a running test owe nothing', () => {
    setup();
    try {
      light('light-pending', 'a.js');
      expect(check({ ...ok, session_id: sid, verification: skip }, { home, tmp }).refuse).toBe(false);
      light('light-bgrun', `b68oycrr6 ${Date.now()}`);
      expect(check({ ...ok, session_id: sid }, { home, tmp }).refuse).toBe(false);
      fs.unlinkSync(path.join(os.tmpdir(), `dotclaude-devops-light-bgrun-${sid}`));
      light('light-verified', 'npm test');
      expect(check({ ...ok, session_id: sid }, { home, tmp }).refuse).toBe(false);
    } finally { clearLight(); }
  });
});

// #624 — `analysis` means nothing changed anywhere; a turn that ran a
// write-type tool gets one refusal naming the tools.
describe('card-pregate — analysis after a change (#624)', () => {
  const { writeToolsThisTurn } = require('./card-pregate.js');
  const prompt = (text) => JSON.stringify({ type: 'user', message: { role: 'user', content: text } });
  const analysis = { variant: 'analysis', summary: 'Ursache gefunden' };

  test('collects write-type tools of this turn only', () => {
    const t = [
      toolUse('t0', 'Edit', { file_path: 'old.js' }),
      prompt('neuer Turn'),
      toolUse('t1', 'Read', { file_path: 'a.js' }),
      toolUse('t2', 'mcp__x__execute_sql', { query: 'select 1' }),
      toolUse('t3', 'mcp__x__execute_sql', { query: 'DELETE FROM objects' }),
      toolUse('t4', 'Agent', { subagent_type: 'devops:builder' }),
      toolUse('t5', 'Agent', { subagent_type: 'devops:research' }),
      toolUse('t6', 'Bash', { command: 'git status' }),
      toolUse('t7', 'Bash', { command: 'git push origin main' }),
    ].join('\n');
    expect(writeToolsThisTurn(t)).toEqual(['Bash', 'Agent devops:builder', 'execute_sql']);
  });

  test('a write outside the repo work tree is no change; inside it still is', () => {
    const fs = require('fs'), os = require('os'), path = require('path');
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'pregate-repo-'));
    fs.mkdirSync(path.join(repo, '.git'));
    const outside = path.join(os.tmpdir(), 'pregate-scratch', 'a.js');
    const t = [
      prompt('analysiere'),
      toolUse('w1', 'Write', { file_path: outside }),
    ].join('\n');
    expect(writeToolsThisTurn(t, repo)).toEqual([]);
    const t2 = [prompt('fix'), toolUse('w2', 'Write', { file_path: path.join(repo, 'src.js') })].join('\n');
    expect(writeToolsThisTurn(t2, repo)).toEqual(['Write']);
    fs.rmSync(repo, { recursive: true, force: true });
  });

  test('findings: analysis + write tools → reason; other variants or no tools → none', () => {
    expect(findings(analysis, { writeTools: ['Edit'] }).join('\n')).toMatch(/Variant `analysis` but this turn changed something: Edit/);
    expect(findings(analysis, { writeTools: [] })).toEqual([]);
    expect(findings({ ...analysis, variant: 'fallback' }, { writeTools: ['execute_sql'] })).toEqual([]);
  });

  test('check: refuses once, renders on the repeat', () => {
    setup({ transcript: [prompt('lösch die Kopien'), toolUse('t1', 'mcp__s__execute_sql', { query: 'delete from x' })].join('\n') });
    const first = check({ ...analysis, session_id: sid }, { home, tmp });
    expect(first.refuse).toBe(true);
    expect(first.text).toMatch(/fallback/);
    expect(check({ ...analysis, session_id: sid }, { home, tmp }).refuse).toBe(false);
  });

  test('a pure investigation turn renders analysis directly', () => {
    setup({ transcript: [prompt('warum?'), toolUse('t1', 'Read', { file_path: 'a.js' }), toolUse('t2', 'Grep', { pattern: 'x' })].join('\n') });
    expect(check({ ...analysis, session_id: sid }, { home, tmp }).refuse).toBe(false);
  });
});

describe('card-pregate — web hand-off without the guide (#617)', () => {
  const prompt = (text) => JSON.stringify({ type: 'user', message: { role: 'user', content: text } });
  const webStep = {
    ...ok,
    validation: [{ requirement: 'Cron läuft nachts', status: 'partial', waitsOn: 'user',
      evidence: 'Vercel-Dashboard → Settings → Environment Variables → CRON_SECRET kopieren' }],
    open: ['CRON_SECRET im Vercel-Dashboard kopieren?'],
  };

  test('findings: hand-off + no guide → nudge; guide ran or no hand-off → none', () => {
    expect(findings(ok, { guideHandoff: { service: 'Vercel' } }).join('\n')).toMatch(/manual website step.*\(Vercel\)[\s\S]*auto-guide/);
    expect(findings(ok, { guideHandoff: { service: 'Vercel' }, guideInvoked: true })).toEqual([]);
    expect(findings(ok, { guideHandoff: null })).toEqual([]);
  });

  test('check: a user-waiting web step without the guide refuses once, renders on the repeat', () => {
    setup({ transcript: [prompt('richte den Cron ein'), toolUse('t1', 'Edit', { file_path: 'a.js' })].join('\n') });
    const first = check({ ...webStep, session_id: sid }, { home, tmp });
    expect(first.refuse).toBe(true);
    expect(first.text).toMatch(/auto-guide/);
    expect(check({ ...webStep, session_id: sid }, { home, tmp }).refuse).toBe(false);
  });

  test('check: no nudge when auto-guide ran this turn', () => {
    setup({ transcript: [prompt('richte den Cron ein'), toolUse('t1', 'Skill', { skill: 'devops:auto-guide' })].join('\n') });
    expect(check({ ...webStep, session_id: sid }, { home, tmp }).refuse).toBe(false);
  });

  test('check: an open credential item is refused once, whatever the author answers (#1371)', () => {
    const turn = [prompt('bau die Mails'), toolUse('t1', 'Edit', { file_path: 'a.js' })].join('\n');
    const card = (item) => check({ ...ok, open: [item], session_id: sid }, { home, tmp });
    setup({ transcript: turn });
    const known = { text: 'Mails bleiben aus, bis SENDGRID_API_KEY gesetzt ist', reply: 'Richte bitte SendGrid ein.' };
    const unknown = { text: 'ACME_API_KEY fehlt', reply: 'Ja, bitte.' };
    for (const item of [known, unknown]) {
      const first = card(item);
      expect(first.refuse).toBe(true);
      expect(first.text).toMatch(/guide: "web"/);
      expect(first.text).toMatch(/guide: "none"/);
      expect(card({ ...item, guide: 'web', service: 'X' }).refuse).toBe(false);
      expect(card(item).refuse).toBe(true);
      expect(card({ ...item, guide: 'none' }).refuse).toBe(false);
      expect(card({ ...item, guide: 'none' }).refuse).toBe(false);
    }
  });

  test('check: no transcript → no nudge (unknown whether the guide ran)', () => {
    setup();
    expect(check({ ...webStep, session_id: sid }, { home, tmp }).refuse).toBe(false);
  });
});

describe('card-pregate — waitsOn user without an open question (#714)', () => {
  const waits = [{ requirement: 'failing quest named', status: 'partial', evidence: 'needs the tracker line', waitsOn: 'user' }];

  test('a requirement waiting on the user without `open` is a finding naming it', () => {
    const r = findings({ ...ok, validation: waits }, { openTasks: [] });
    expect(r).toHaveLength(1);
    expect(r[0]).toMatch(/Waits on the user without a question: failing quest named/);
    expect(r[0]).toMatch(/open: \[\{ text/);
  });

  test('an open question, a met requirement or another waitsOn pass', () => {
    expect(findings({ ...ok, validation: waits, open: [{ text: 'Welche Quest?', reply: 'Quest X.' }] }, { openTasks: [] })).toEqual([]);
    expect(findings({ ...ok, validation: waits, open: ['Welche Quest?'] }, { openTasks: [] })).toEqual([]);
    expect(findings({ ...ok, validation: [{ ...waits[0], status: 'met' }] }, { openTasks: [] })).toEqual([]);
    expect(findings({ ...ok, validation: [{ ...waits[0], waitsOn: 'deploy' }] }, { openTasks: [] })).toEqual([]);
    // blank open entries are no question
    expect(findings({ ...ok, validation: waits, open: ['  ', { text: '' }] }, { openTasks: [] })).toHaveLength(1);
    // aborted / paused end work on purpose
    expect(findings({ ...ok, variant: 'paused', validation: waits }, { openTasks: [] })).toEqual([]);
  });

  test('check refuses once, then renders the same call', () => {
    setup({});
    const input = { ...ok, session_id: sid, validation: waits };
    const first = check(input, { home, tmp });
    expect(first.refuse).toBe(true);
    expect(first.text).toMatch(/Waits on the user without a question/);
    expect(check(input, { home, tmp }).refuse).toBe(false);
  });
});

// #709: an undici advisory was waved through as "alle harmlos" with no open
// point; the fix was only found through the input-field suggestion.
describe('card-pregate — security finding without an open point (#709)', () => {
  const advisory = { ...ok, summary: 'Dev-Start-Warnungen geprüft — alle harmlos',
    tests: [{ method: 'npm audit', result: '1 high (undici GHSA-3wwx-pv8p-q78v)' }] };

  test('a GHSA / CVE / audit finding without `open` is a finding', () => {
    const r = findings(advisory, { openTasks: [] });
    expect(r).toHaveLength(1);
    expect(r[0]).toMatch(/Security finding without an open point: .*GHSA-3wwx/);
    expect(r[0]).toMatch(/open: \[\{ text/);
    const cve = findings({ ...ok, changes: [{ area: 'deps', description: 'CVE-2026-1234 in lodash noted' }] }, { openTasks: [] });
    expect(cve).toHaveLength(1);
  });

  test('the same card with an open fix offer renders', () => {
    const fixed = { ...advisory, open: [{ text: 'undici hat eine High-Advisory — patchen?', reply: 'Ja, undici auf die gepatchte Version heben.' }] };
    expect(findings(fixed, { openTasks: [] })).toEqual([]);
  });

  test('a clean audit and cards without security terms are unaffected', () => {
    expect(findings({ ...ok, tests: [{ method: 'npm audit', result: 'found 0 vulnerabilities' }] }, { openTasks: [] })).toEqual([]);
    expect(findings({ ...ok, tests: [{ method: 'npm audit', result: 'keine Schwachstellen' }] }, { openTasks: [] })).toEqual([]);
    expect(findings(ok, { openTasks: [] })).toEqual([]);
    // "advise" / "vulnerable-looking" words that are not findings stay quiet
    expect(findings({ ...ok, summary: 'Advice on the review flow' }, { openTasks: [] })).toEqual([]);
    // QA: a Postgres advisory lock and a clean audit in other words are no findings
    expect(findings({ ...ok, changes: [{ area: 'db', description: 'Adds advisory lock to the DB migration' }] }, { openTasks: [] })).toEqual([]);
    expect(findings({ ...ok, tests: [{ method: 'npm audit', result: 'clean' }] }, { openTasks: [] })).toEqual([]);
  });

  test('a non-security "Schwachstelle" is no finding, a security one still is', () => {
    expect(findings({ ...ok, summary: 'Architektur-Schwachstellen des Plugins' }, { openTasks: [] })).toEqual([]);
    expect(findings({ ...ok, summary: 'Design-Schwachstelle im Onboarding' }, { openTasks: [] })).toEqual([]);
    expect(findings({ ...ok, summary: 'architektonische Schwachstellen gefunden' }, { openTasks: [] })).toEqual([]);
    expect(findings({ ...ok, summary: '3 Schwachstellen in lodash' }, { openTasks: [] })).toHaveLength(1);
    expect(findings({ ...ok, summary: 'Sicherheits-Schwachstelle im Login' }, { openTasks: [] })).toHaveLength(1);
    expect(findings({ ...ok, summary: 'Sicherheitsschwachstelle im Login' }, { openTasks: [] })).toHaveLength(1);
  });

  test('check refuses once, then renders the same call', () => {
    setup({});
    const input = { ...advisory, session_id: sid };
    const first = check(input, { home, tmp });
    expect(first.refuse).toBe(true);
    expect(first.text).toMatch(/Security finding without an open point/);
    expect(check(input, { home, tmp }).refuse).toBe(false);
  });
});

describe('card-pregate — work of an earlier process is not running', () => {
  const LAUNCH = Date.parse('2026-12-01T15:23:00.000Z');
  const stampedAgent = at => OPEN_AGENT.split('\n')
    .map(l => JSON.stringify({ ...JSON.parse(l), timestamp: new Date(at).toISOString() })).join('\n');
  // A live pid (this test process): records of dead processes are ignored.
  const record = (startedAt, pid = process.pid) => {
    const dir = path.join(home, '.claude', 'sessions');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${pid}.json`), JSON.stringify({ pid, sessionId: sid, startedAt }));
  };

  test('a launch before the process started gives no pending finding', () => {
    setup({ transcript: stampedAgent(LAUNCH) });
    record(LAUNCH + 3 * 24 * 3600_000);
    expect(check({ ...ok, session_id: sid }, { home, tmp }).refuse).toBe(false);
  });

  test('a launch after the process started still refuses', () => {
    setup({ transcript: stampedAgent(LAUNCH) });
    record(LAUNCH - 3600_000);
    const r = check({ ...ok, session_id: sid }, { home, tmp });
    expect(r.refuse).toBe(true);
    expect(r.text).toMatch(/devops:research/);
  });

  test('within the 60 s slack the launch still counts', () => {
    setup({ transcript: stampedAgent(LAUNCH) });
    record(LAUNCH + 30_000);
    expect(check({ ...ok, session_id: sid }, { home, tmp }).refuse).toBe(true);
  });

  test('of several live records, the one of the process the hook runs under decides', () => {
    setup({ transcript: stampedAgent(LAUNCH) });
    record(LAUNCH - 3600_000, process.ppid);
    record(LAUNCH + 3600_000, process.pid);
    expect(check({ ...ok, session_id: sid }, { home, tmp }).refuse).toBe(true);
  });

  test('the parent process record started after the launch → not running, despite an older live record', () => {
    setup({ transcript: stampedAgent(LAUNCH) });
    record(LAUNCH + 3600_000, process.ppid);
    record(LAUNCH - 3600_000, process.pid);
    expect(check({ ...ok, session_id: sid }, { home, tmp }).refuse).toBe(false);
  });

  test('a newer record of a closed second process is ignored: the live launch still refuses', () => {
    setup({ transcript: stampedAgent(LAUNCH) });
    record(LAUNCH - 3600_000);
    record(LAUNCH + 3600_000, 999999);
    expect(check({ ...ok, session_id: sid }, { home, tmp }).refuse).toBe(true);
  });

  test('no session record still refuses', () => {
    setup({ transcript: stampedAgent(LAUNCH) });
    expect(check({ ...ok, session_id: sid }, { home, tmp }).refuse).toBe(true);
  });

  test('an untimed launch still refuses', () => {
    setup({ transcript: OPEN_AGENT });
    record(LAUNCH + 3 * 24 * 3600_000);
    expect(check({ ...ok, session_id: sid }, { home, tmp }).refuse).toBe(true);
  });

  test('a record of another session is ignored', () => {
    setup({ transcript: stampedAgent(LAUNCH) });
    const dir = path.join(home, '.claude', 'sessions');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '9.json'), JSON.stringify({ pid: 9, sessionId: 'other', startedAt: LAUNCH + 3600_000 }));
    expect(check({ ...ok, session_id: sid }, { home, tmp }).refuse).toBe(true);
  });
});
