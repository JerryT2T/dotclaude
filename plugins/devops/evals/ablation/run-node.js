// Runs a check script in the case's work dir and returns its trimmed stdout.
const { execFileSync } = require("child_process");
module.exports = (workdir, code) => {
  try { return execFileSync(process.execPath, ["-e", code], { cwd: workdir, encoding: "utf8", windowsHide: true, timeout: 20000 }).trim(); }
  catch (err) { return `error: ${String(err.message).split("\n")[0]}`; }
};
