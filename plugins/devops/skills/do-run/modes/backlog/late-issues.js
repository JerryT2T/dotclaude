'use strict';
/**
 * @module backlog/late-issues
 * @description Which issues arrived while a backlog run was working (#1442). The run asks once its queue is empty
 *   and before its last ship; what passes the gates of the start (trusted author, not in progress elsewhere) goes
 *   to the END of the queue. The rounds are bounded, so a run ends although issues keep coming in. Whether an
 *   issue is ready is the run's triage, not decided here. Pure: input is the JSON of
 *   `gh issue list --json number,title,labels,assignees,author,createdAt,milestone`.
 *
 *   CLI:  gh issue list … --json … | node late-issues.js --since <ISO> --trusted <a,b> --round <n>
 *           [--queued <n,n>] [--me <login>]
 *         prints {"late":[…],"skipped":[{number,title,why}],"round":n,"lastRound":bool}, or {"error"} and exit 1.
 */
const { filterInProgress } = require('./in-progress.js');

/** So often a run looks again. Issues that arrive after the last look wait for the next run. */
const MAX_LATE_ROUNDS = 2;

const loginOf = (issue) => String((issue && issue.author && issue.author.login) || '').toLowerCase();

/**
 * @param {object[]} issues open issues
 * @param {{since: string, trusted: string[], queued?: number[], me?: string|null, round?: number}} o
 * @returns {{late: object[], skipped: {number: number, title: string, why: string}[], round: number, lastRound: boolean}}
 */
function lateIssues(issues, { since, trusted, queued = [], me = null, round = 1 }) {
  const from = Date.parse(since);
  const known = new Set(queued.map(Number));
  const allowed = new Set((trusted || []).map((t) => String(t).trim().toLowerCase()).filter(Boolean));
  const fresh = (Array.isArray(issues) ? issues : [])
    .filter((i) => i && !known.has(Number(i.number)) && Date.parse(i.createdAt) > from)
    .sort((a, b) => a.number - b.number);
  const lastRound = round >= MAX_LATE_ROUNDS;
  const skip = (i, why) => ({ number: i.number, title: i.title || '', why });
  if (round > MAX_LATE_ROUNDS) return { late: [], skipped: fresh.map((i) => skip(i, 'arrived after the last look')), round, lastRound };
  const foreign = fresh.filter((i) => !allowed.has(loginOf(i)));
  const { queue, skipped } = filterInProgress(fresh.filter((i) => allowed.has(loginOf(i))), { me });
  return { late: queue, skipped: [...foreign.map((i) => skip(i, `untrusted author ${loginOf(i) || 'unknown'}`)), ...skipped], round, lastRound };
}

module.exports = { MAX_LATE_ROUNDS, lateIssues };

if (require.main === module) {
  const val = (flag) => { const i = process.argv.indexOf(flag); return i > 0 ? process.argv[i + 1] : undefined; };
  const list = (flag) => String(val(flag) || '').split(',').map((s) => s.trim().replace(/^#/, '')).filter(Boolean);
  const fail = (error) => { process.stdout.write(`${JSON.stringify({ error })}\n`); process.exitCode = 1; };
  let raw = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (c) => { raw += c; });
  process.stdin.on('end', () => {
    const since = val('--since');
    const round = Number(val('--round'));
    // Without a start or an author list the filter would let everything through or nothing.
    if (!Number.isFinite(Date.parse(since))) return fail('--since needs the time the queue was built (ISO)');
    if (!list('--trusted').length) return fail('--trusted needs the logins of the trust gate');
    if (!Number.isInteger(round) || round < 1) return fail('--round needs the number of this look, from 1');
    let issues = null;
    try { issues = JSON.parse(raw); } catch { /* gh failed upstream of the pipe */ }
    if (!Array.isArray(issues)) return fail('no issue list on stdin: the gh call before the pipe failed');
    process.stdout.write(`${JSON.stringify(lateIssues(issues, { since, trusted: list('--trusted'), queued: list('--queued').map(Number), me: val('--me') || null, round }))}\n`);
  });
}
