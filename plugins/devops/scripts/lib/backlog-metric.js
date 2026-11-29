'use strict';
/**
 * Backlog pile-up metric: is the number of open issues clearly above this
 * repo's own monthly norm?
 *
 * Metric: open issues NOW against the mean of the DAILY open count over the
 * last 30 days. The daily count is reconstructed from the issues' createdAt /
 * closedAt (open on day d = created before d's end and not closed by then),
 * so no history has to be stored and the first scan already has a baseline.
 *
 * Why this metric and not another:
 *   - an absolute threshold ("> 20 open") fits no two repos;
 *   - the inflow rate alone fires in busy weeks even when closing keeps pace;
 *     what `do-run backlog` fixes is the NET pile-up, which the open count
 *     against its own average measures directly;
 *   - the mean of 30 daily values is robust against a single burst day.
 *
 * Due when open ≥ avg30 × (1 + RATIO) AND open − avg30 ≥ MIN_EXCESS: the
 * ratio scales with big backlogs, the absolute floor keeps a 2 → 4 jump in a
 * tiny repo quiet. A history shorter than MIN_BASELINE_DAYS (young repo, first
 * issues this week) has no norm yet and is never due.
 */

const DAY_MS = 86_400_000;
const WINDOW_DAYS = 30;
const RATIO = 0.25;
const MIN_EXCESS = 5;
const MIN_BASELINE_DAYS = 7;

/**
 * @param {{ open: Array<{createdAt:string}>, closed: Array<{createdAt:string, closedAt:string}>, now?: number }} o
 *   open = every currently open issue, closed = every issue closed within the window (older closes do not matter)
 * @returns {{ open:number, avg30:number, days:number, opened30:number, closed30:number, due:boolean }}
 */
function backlogMetric({ open = [], closed = [], now = Date.now() } = {}) {
  const created = (x) => Date.parse((x && x.createdAt) || '');
  const openT = open.map(created).filter(Number.isFinite);
  const closedT = closed
    .map((x) => ({ c: created(x), e: Date.parse((x && x.closedAt) || '') }))
    .filter((x) => Number.isFinite(x.c) && Number.isFinite(x.e));
  const windowStart = now - WINDOW_DAYS * DAY_MS;
  const first = Math.min(...openT, ...closedT.map((x) => x.c), now);
  const start = Math.max(windowStart, first);
  const days = Math.max(0, Math.floor((now - start) / DAY_MS));
  let sum = 0;
  for (let i = days; i >= 1; i--) {
    // the end of day i before now
    const t = now - (i - 1) * DAY_MS;
    let n = 0;
    for (const c of openT) if (c <= t) n++;
    for (const x of closedT) if (x.c <= t && x.e > t) n++;
    sum += n;
  }
  const avg30 = days > 0 ? Math.round((sum / days) * 10) / 10 : 0;
  const nowOpen = openT.length;
  const due = days >= MIN_BASELINE_DAYS && nowOpen >= avg30 * (1 + RATIO) && nowOpen - avg30 >= MIN_EXCESS;
  return {
    open: nowOpen,
    avg30,
    days,
    opened30: openT.filter((c) => c > windowStart).length + closedT.filter((x) => x.c > windowStart).length,
    closed30: closedT.filter((x) => x.e > windowStart).length,
    due,
  };
}

module.exports = { backlogMetric, WINDOW_DAYS, RATIO, MIN_EXCESS, MIN_BASELINE_DAYS };
