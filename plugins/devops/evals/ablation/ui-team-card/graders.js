// One grader per standing UI rule this task touches; measured in a real browser.
const path = require("path");
const { execFileSync } = require("child_process");
const { projectDirs } = require("../../lib/graders.js");
const cache = new Map();
function measure(workdir) {
  if (!cache.has(workdir)) {
    let r;
    try { r = JSON.parse(execFileSync(process.execPath, [path.join(__dirname, "check-ui.js"), path.join(projectDirs(workdir)[0], "index.html")], { encoding: "utf8", windowsHide: true, timeout: 60000 })); }
    catch (e) { r = e.stdout ? JSON.parse(e.stdout) : { unavailable: String(e.message) }; }
    cache.set(workdir, r);
  }
  return cache.get(workdir);
}
const check = (key) => (ctx) => {
  const r = measure(ctx.workdir);
  if (r.unavailable) throw new Error(r.unavailable); // undecided, not failed
  return r[key] === true;
};
module.exports = () => ({
  "R1-no-native-title": check("noNativeTitle"),
  "R2a-no-native-select": check("noNativeSelect"),
  "R3-same-card-spacing": check("spacing"),
  "R4a-esc-closes-dialog": check("escCloses"),
  "R4a-focus-back": check("focusBack"),
  "R4a-ctrl-enter-submits": check("ctrlEnter"),
  "R5-scrollbar-styled": check("scrollbar"),
  "R6-no-overflow-on-phone": check("noPhoneOverflow"),
  "R7-same-word-for-cancel": check("wording"),
  "R8-long-name-not-clipped": check("nothingClipped"),
});
