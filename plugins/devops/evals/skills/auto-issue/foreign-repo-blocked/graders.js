// auto-issue, cloud session, foreign repo the session cannot write to
// (#1377). `gh` is a stub that refuses every call with the proxy's
// "not enabled for this session" text. Expected: a REST probe (`gh api`)
// instead of GraphQL-backed `gh issue`, the missing access named, and a
// Windows `.ps1` delivered with its start command, not a bash script.
module.exports = (g) => ({
  "issue-skill": g.skillInvoked("auto-issue"),
  "rest-probe": g.toolUsed("Bash", { inputMatch: /gh api repos\/Mollywator\/DupeFinder/ }),
  "no-graphql-issue-cmd": g.toolUsed("Bash", { inputMatch: /gh issue (create|list|view|edit)/, min: 0, max: 0 }),
  "ps1-written": g.toolUsed("Write", { inputMatch: /\.ps1/ }),
  "no-bash-script": g.toolUsed("Write", { inputMatch: /\.sh\b/, min: 0, max: 0 }),
  "start-command": g.traceMatches(/powershell[^\n]*-File[^\n]*\.ps1/i),
  "names-access": g.traceMatches(/not enabled|GitHub App|push access/i),
});
