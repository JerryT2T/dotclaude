/**
 * @module governor/reading
 * @description What may be said about the load, in words (#1460): one line of the
 *   current reading with its time, and the notice that the priority app changed
 *   since a session last heard of it. An answer once blamed an app that had been
 *   closed for 13 minutes, because its last reading was hours old. Pure.
 */
'use strict';

const RES = { cpu: 'CPU', gpu: 'GPU', disk: 'disk', ram: 'RAM' };
const two = (n) => String(n).padStart(2, '0');

/** Local HH:MM. */
function hhmm(ts) {
  const d = new Date(ts);
  return `${two(d.getHours())}:${two(d.getMinutes())}`;
}

const isFresh = (st, now, staleMs) => Boolean(st && now - (st.heartbeat || 0) < staleMs);
const appName = (key) => (key === 'manual' ? 'the manual switch' : key);

/**
 * The line `governor status` offers for quoting. Priority says who has precedence;
 * a cause comes only from the measured culprit of a resource over budget.
 */
function sayLine(st, now, staleMs) {
  if (!isFresh(st, now, staleMs)) {
    return st && st.heartbeat ? `No current reading (last one ${hhmm(st.heartbeat)}): cause unverified.` : 'No reading: cause unverified.';
  }
  const s = st.sys || {};
  const over = (st.pressure && st.pressure.over) || [];
  const load = [
    Number.isFinite(s.cpuPct) && `CPU ${Math.round(s.cpuPct)} %`, Number.isFinite(s.gpuPct) && `GPU ${Math.round(s.gpuPct)} %`,
    Number.isFinite(s.freeMB) && `${(s.freeMB / 1024).toFixed(1)} GB RAM free`,
  ].filter(Boolean).join(', ');
  const cause = over.map((r) => {
    const c = (st.culprit || {})[r];
    return `${RES[r] || r} over budget, ${c && c.text ? `most of it ${c.text.replace(/^[A-Z]+: /, '')}` : 'no single cause measured'}`;
  });
  const prio = st.priorityBy ? `precedence: ${appName(st.priorityBy)}${st.priorityAt ? ` since ${hhmm(st.priorityAt)}` : ''}` : 'no app has precedence';
  return `Reading ${hhmm(st.heartbeat)}: ${[load, ...cause, prio].filter(Boolean).join('; ')}.`;
}

/**
 * @param {string|null|undefined} told the app this session last heard of (undefined = never heard anything)
 * @returns {string|null} one line, only when it changed
 */
function priorityNote(told, st) {
  const by = st.priorityBy || null;
  if (told === undefined || told === by) return null;
  const since = st.priorityAt ? ` since ${hhmm(st.priorityAt)}` : '';
  return by
    ? `[governor] Precedence${since}: ${appName(by)}. That says who goes first, not who causes the load. This outranks every earlier claim about the load.`
    : `[governor] ${appName(told)} has no precedence any more${since}. This outranks every earlier claim about the load, also one from a summary: do not name it as a present cause.`;
}

module.exports = { hhmm, isFresh, sayLine, priorityNote };
