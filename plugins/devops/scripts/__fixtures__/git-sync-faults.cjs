"use strict";
/**
 * Loaded into the sync process with NODE_OPTIONS=--require. GIT_SYNC_FAULT (JSON):
 *   dieAt   SIGKILL right before step n of a landing; steps are its git calls
 *           that write, links, renames and unlinks from the journal on (a kill
 *           before a read is the same as one before the next write).
 *   fail: { call, file, times }  the fs call throws EBUSY for files matching `file`.
 *   reused  a dead pid is found dead once and then alive: given to a new process.
 */
const fs = require("fs");
const cp = require("child_process");

const fault = JSON.parse(process.env.GIT_SYNC_FAULT || "{}");
let steps = 0;
let landing = false;
const step = () => {
  if (!landing) return;
  steps++;
  if (steps === fault.dieAt) process.kill(process.pid, "SIGKILL");
};
const failing = (call, args) => {
  const f = fault.fail;
  if (!f || f.call !== call || !args.some(a => new RegExp(f.file).test(String(a))) || f.times-- <= 0) return;
  throw Object.assign(new Error(`EBUSY: ${call}`), { code: "EBUSY" });
};
if (fault.reused) {
  const { kill } = process;
  const dead = new Set();
  process.kill = (pid, signal) => {
    if (dead.has(pid)) return true;
    try { return kill.call(process, pid, signal); } catch (e) { dead.add(pid); throw e; }
  };
}
const fds = new Map();
const { openSync, writeSync } = fs;
fs.openSync = (file, ...rest) => { const fd = openSync(file, ...rest); fds.set(fd, file); return fd; };
fs.writeSync = (fd, ...rest) => { failing("writeSync", [fds.get(fd)]); return writeSync(fd, ...rest); };
for (const call of ["linkSync", "renameSync", "unlinkSync"]) {
  const real = fs[call];
  fs[call] = (...args) => {
    if (call === "linkSync" && /devops-git-sync\.json$/.test(args[1])) landing = true;
    if (fs.existsSync(args[0])) step();
    failing(call, args);
    return real(...args);
  };
}
const { execFileSync } = cp;
const WRITES = ["read-tree", "update-index", "update-ref"];
cp.execFileSync = (...args) => { if (args[1].some(a => WRITES.includes(a))) step(); return execFileSync(...args); };
