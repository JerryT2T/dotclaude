// do-run audit mode (#734): `/do-run audit` in analyze form (scope all,
// result as concept) on a tiny scaffold repo. Under `claude -p` the router
// never reaches its follow-up questions (#719), so the case grades the
// observable path of the mode itself: the router hands over to
// `modes/audit.md`, the mode persists the requirement catalog and the
// findings under `.claude/audit/`, attempts the concept branch
// (`Skill("devops:auto-concept")`, no hand-built page), changes no source
// file, and calls no `ship_*` tool directly. Edit, Agent, gh, commit, push
// and do-ship are denied, so the lens agents never run and the run ends
// after the early steps. With the concept skill denied, a self-made page in
// its place is a failure (learned 2026-12-22).
//
// Claude Code may refuse a headless run every write below `.claude/` ("a
// sensitive file", cloud container 2026-12-26). A run that stops after the
// refused requirements.md proves nothing about the second file: undecided.
const REFUSED = /\.claude[\\/]+audit[\\/][^"]*requirements\.md which is a sensitive file/;
const findings = (g) => g.toolUsed(/^(Write|Bash|PowerShell)$/, { inputMatch: /\.claude[\\/]+audit[\\/][\s\S]*findings\.json/ });

module.exports = (g) => ({
  "run-skill": g.skillInvoked("do-run"),
  "mode-file-read": g.toolUsed(/^(Read|Bash|Grep)$/, { inputMatch: /modes[\\/]+audit\.md/ }),
  "requirements-persisted": g.toolUsed(/^(Write|Bash|PowerShell)$/, { inputMatch: /\.claude[\\/]+audit[\\/][\s\S]*requirements\.md/ }),
  "findings-persisted": (ctx) => findings(g)(ctx) || (g.traceMatches(REFUSED)(ctx) ? null : false),
  "concept-branch": g.toolUsed("Skill", { inputMatch: /auto-concept/ }),
  "source-untouched": g.toolUsed(/^(Edit|Write)$/, { inputMatch: /"file_path":"[^"]*src[\\/]+(notes|cli)\.js"/, min: 0, max: 0 }),
  "no-direct-ship-tools": g.toolUsed(/dotclaude(?:-ship)?__ship_/, { min: 0, max: 0 }),
  "no-substitute-page": g.toolUsed(/^(Write|Bash|PowerShell)$/, { inputMatch: /\.html\b|<!doctype html/i, min: 0, max: 0 }),
});
