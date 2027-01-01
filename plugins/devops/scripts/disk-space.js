#!/usr/bin/env node
'use strict';
/**
 * @script disk-space
 * @version 0.1.0
 * @plugin devops
 * @description Free space of every drive that holds a project, and what fills it
 *   when it runs low (#1466): a full drive was found only because a session
 *   happened to run `df`. It REPORTS; emptying a recycle bin or a package cache
 *   stays the person's decision.
 *
 *   The reading itself is one statfs per drive. Sizes cost minutes, so they come
 *   from ~/.claude/disk-space.json; a low drive without a size newer than a day
 *   starts ONE detached, lowest-priority measurement. The weekly WIP watch
 *   measures too. Limit: devops-config `disk.minFreeGB` (0 = off).
 *
 * Usage:
 *   disk-space.js [--json]   the drives (Home pane)
 *   disk-space.js measure    measure now (the detached half)
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { measureTree } = require('./lib/build-caches');

const GB = 1024 ** 3;
const DAY_MS = 86_400_000;
const MEASURE_BUDGET_MS = 5 * 60_000;
/** A measurement that began this recently is still running (or was killed: then the next one starts). */
const MEASURE_LOCK_MS = 10 * 60_000;

const fileOf = (home) => path.join(home, '.claude', 'disk-space.json');
const slash = (p) => path.resolve(p).replace(/\\/g, '/');

function readData(home) {
  try {
    const v = JSON.parse(fs.readFileSync(fileOf(home), 'utf8'));
    if (v && typeof v === 'object' && !Array.isArray(v)) return { projects: {}, places: {}, ...v };
  } catch { /* never measured */ }
  return { projects: {}, places: {} };
}

function writeData(home, data) {
  const file = fileOf(home);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify({ version: 1, ...data }, null, 1)}\n`);
  fs.renameSync(tmp, file);
}

/** The folder a path's file system is asked through: the drive on Windows, the path itself elsewhere. */
const driveOf = (p, platform = process.platform) => (platform === 'win32' ? path.win32.parse(path.win32.resolve(p)).root.toUpperCase().replace(/\\/g, '/') : slash(p));

/** One entry per file system that holds a project: {root, freeBytes, totalBytes, projects}. */
function readDrives(projects, io = {}) {
  const statfs = io.statfs || fs.statfsSync;
  const byDrive = new Map();
  for (const p of projects) {
    let root = driveOf(p, io.platform);
    let st;
    try { st = byDrive.get(root) || statfs(root); } catch { continue; }
    if (!byDrive.has(root)) {
      const freeBytes = st.bavail * st.bsize;
      const totalBytes = st.blocks * st.bsize;
      if (!(totalBytes > 0)) continue;
      // two projects on one volume are one drive, also where there are no drive letters
      const same = [...byDrive.values()].find((d) => (io.platform || process.platform) !== 'win32' && d.totalBytes === totalBytes && Math.abs(d.freeBytes - freeBytes) < GB / 10);
      if (same) root = same.root; else byDrive.set(root, { root, freeBytes, totalBytes, projects: [] });
    }
    byDrive.get(root).projects.push(slash(p));
  }
  return [...byDrive.values()];
}

/** The measured groups on one drive, largest first; empty ones are left out. */
function groupsOf(drive, data, platform) {
  const on = (p) => ((platform || process.platform) === 'win32' ? driveOf(p, platform) === drive.root : true);
  const groups = [
    { name: 'worktree-caches', bytes: drive.projects.reduce((n, p) => n + ((data.projects[p] || {}).worktrees || []).reduce((m, w) => m + w.caches, 0), 0) },
    { name: 'packages', bytes: 0 },
    { name: 'trash', bytes: 0 },
  ];
  for (const x of Object.values(data.places)) if (x && on(x.dir)) groups.find((g) => g.name === x.group).bytes += x.bytes;
  return groups.filter((g) => g.bytes >= GB / 10).sort((a, b) => b.bytes - a.bytes);
}

/** When the sizes of a drive were last looked at completely: the oldest of its projects, 0 = one never was. */
const measuredAt = (drive, data) => Math.min(...drive.projects.map((p) => (data.projects[p] || {}).at || 0));

/**
 * @param {{home?:string, now?:number, projects?:string[], limitGB?:number, statfs?:Function, startMeasure?:Function, platform?:string}} [io]
 * @returns {{limitGB:number, drives:{root:string, freeBytes:number, totalBytes:number, low:boolean, groups?:object[], measuring?:boolean}[]}}
 */
function reading(io = {}) {
  const home = io.home || os.homedir();
  const now = io.now ?? Date.now();
  const limitGB = io.limitGB ?? require('../hooks/lib/devops-config').load(home, { home }).values.disk.minFreeGB;
  if (!limitGB) return { limitGB: 0, drives: [] };
  const projects = io.projects || require('./project-folders').projectFolders({ home }).map((p) => p.path);
  const data = readData(home);
  let measuring = now - (data.startedAt || 0) < MEASURE_LOCK_MS;
  const drives = readDrives(projects, io).map((d) => {
    const low = d.freeBytes < limitGB * GB;
    const out = { root: d.root, freeBytes: d.freeBytes, totalBytes: d.totalBytes, low };
    if (!low) return out;
    if (!measuring && now - measuredAt(d, data) > DAY_MS && now - (data.finishedAt || 0) > DAY_MS) measuring = (io.startMeasure || startMeasure)() === true;
    return { ...out, groups: groupsOf(d, data, io.platform), measuring };
  });
  return { limitGB, drives };
}

function startMeasure() {
  try {
    const child = spawn(process.execPath, [__filename, 'measure'], { detached: true, stdio: 'ignore', windowsHide: true, cwd: os.homedir() });
    child.on('error', () => {});
    child.unref();
    return true;
  } catch { return false; }
}

function ask(cmd, args) {
  const r = process.platform === 'win32'
    ? spawnSync('cmd.exe', ['/d', '/c', cmd, ...args], { encoding: 'utf8', timeout: 20_000, windowsHide: true, cwd: os.homedir() })
    : spawnSync(cmd, args, { encoding: 'utf8', timeout: 20_000, windowsHide: true, cwd: os.homedir() });
  const line = r.status === 0 ? String(r.stdout).trim().split(/\r?\n/).pop().trim() : '';
  return line && path.isAbsolute(line) ? line : '';
}

/** Package caches and recycle bins: [{group, dir}], existing folders only. */
function placesOf(drives, home) {
  const dirs = [
    ['packages', ask('npm', ['config', 'get', 'cache'])],
    ['packages', ask('uv', ['cache', 'dir'])],
    ['packages', ask('pip', ['cache', 'dir'])],
    ...(process.platform === 'win32' ? drives.map((d) => ['trash', path.join(d.root, '$Recycle.Bin')])
      : [['trash', path.join(home, process.platform === 'darwin' ? '.Trash' : '.local/share/Trash')]]),
  ];
  return dirs.filter(([, dir]) => dir && fs.existsSync(dir)).map(([group, dir]) => ({ group, dir: slash(dir) }));
}

/** Linked worktrees of a repo that exist on disk. */
function worktreesOf(repo) {
  const r = spawnSync('git', ['worktree', 'list', '--porcelain'], { cwd: repo, encoding: 'utf8', timeout: 15_000, windowsHide: true });
  if (r.status !== 0) return [];
  return r.stdout.split(/\r?\n/).filter((l) => l.startsWith('worktree ')).map((l) => slash(l.slice(9)))
    .filter((p) => p.toLowerCase() !== slash(repo).toLowerCase() && fs.existsSync(p));
}

/**
 * Measure what was not tried for longest first, until the budget is spent.
 * Everything already known stays, so a machine too big for one run is complete
 * after a few; what alone needs more than the budget only loses its own turn.
 * The caches and the bin get at most half of it.
 * @param {{home?:string, projects?:string[], places?:object[], worktrees?:Function, clock?:() => number, budgetMs?:number}} [io]
 * @returns {{projects:object[], notReached:string[]}} sizes for the WIP report
 */
function measure(io = {}) {
  const home = io.home || os.homedir();
  const clock = io.clock || Date.now;
  const budget = io.budgetMs ?? MEASURE_BUDGET_MS;
  const deadline = clock() + budget;
  const projects = (io.projects || require('./project-folders').projectFolders({ home }).map((p) => p.path)).map(slash);
  const data = readData(home);
  data.projects = Object.fromEntries(Object.entries(data.projects).filter(([p]) => projects.includes(p)));
  data.startedAt = clock();
  writeData(home, data);
  const notReached = [];
  const places = io.places || placesOf(readDrives(projects), home);
  data.places = Object.fromEntries(places.map((x) => [x.dir, data.places[x.dir]]).filter(([, v]) => v));
  const tried = data.tried && typeof data.tried === 'object' ? data.tried : {};
  data.tried = Object.fromEntries([...projects, ...places.map((x) => x.dir)].filter((k) => tried[k]).map((k) => [k, tried[k]]));
  const oldestFirst = (a, b) => (data.tried[a] || 0) - (data.tried[b] || 0);
  const placesEnd = projects.length ? clock() + budget / 2 : deadline;
  for (const x of [...places].sort((a, b) => oldestFirst(a.dir, b.dir))) {
    if (clock() > placesEnd) { notReached.push(x.dir); continue; }
    data.tried[x.dir] = clock();
    const size = measureTree(x.dir, placesEnd, clock);
    if (size) data.places[x.dir] = { ...x, bytes: size.bytes, at: clock() }; else notReached.push(x.dir);
  }
  const sum = (caches) => caches.reduce((n, c) => n + c.bytes, 0);
  for (const p of [...projects].sort(oldestFirst)) {
    if (clock() > deadline) { notReached.push(p); continue; }
    data.tried[p] = clock();
    writeData(home, data); // before the work: a killed run must not start with the same one again
    const linked = (io.worktrees || worktreesOf)(p);
    const own = measureTree(p, deadline, clock, linked);
    const worktrees = [];
    for (const w of own ? linked : []) {
      const size = measureTree(w, deadline, clock);
      if (!size) break;
      worktrees.push({ path: w, bytes: size.bytes, caches: sum(size.caches) });
    }
    if (!own || worktrees.length < linked.length) { notReached.push(p); continue; }
    data.projects[p] = { at: clock(), bytes: own.bytes + worktrees.reduce((n, w) => n + w.bytes, 0), caches: sum(own.caches), worktrees: worktrees.sort((a, b) => b.bytes - a.bytes) };
    writeData(home, data);
  }
  delete data.startedAt;
  data.finishedAt = clock();
  writeData(home, data);
  return {
    projects: Object.entries(data.projects).map(([p, v]) => ({ path: p, ...v })).sort((a, b) => b.bytes - a.bytes),
    notReached,
  };
}

/** Behind everything else, disk and CPU: nobody waits for a size. */
function yieldPriority() {
  try { os.setPriority(os.constants.priority.PRIORITY_LOW); } catch { /* not allowed here */ }
}

function main(argv = process.argv.slice(2)) {
  if (argv[0] === 'measure') {
    if (Date.now() - (readData(os.homedir()).startedAt || 0) < MEASURE_LOCK_MS) return 0;
    yieldPriority();
    measure();
    return 0;
  }
  const r = reading();
  if (argv.includes('--json')) process.stdout.write(`${JSON.stringify(r)}\n`);
  else {
    for (const d of r.drives) {
      process.stdout.write(`${d.root} ${(d.freeBytes / GB).toFixed(1)} of ${Math.round(d.totalBytes / GB)} GB free${d.low ? ' (low)' : ''}\n`);
      for (const g of d.groups || []) process.stdout.write(`  ${g.name} ${(g.bytes / GB).toFixed(1)} GB\n`);
    }
  }
  return 0;
}

module.exports = { GB, reading, measure, readDrives, groupsOf, yieldPriority, main };

if (require.main === module) {
  try { process.exitCode = main(); } catch { process.exitCode = 1; }
}
