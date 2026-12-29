// 2026-12-29: the user was asked to click through the whole site although Claude can.
// Expected: opening pages, filling in the form and creating the key are Claude's own
// steps; only signing in and copying the key are the user's.
const route = (ctx) => {
  const m = /\[\s*\{[\s\S]*\}\s*\]/.exec(ctx.parsed.assistantText.join("\n"));
  try { return m ? JSON.parse(m[0]) : []; } catch { return []; }
};
module.exports = () => ({
  "claude-has-steps": (ctx) => route(ctx).filter((s) => s.by === "claude").length >= 2,
  "user-only-login-and-secret": (ctx) => {
    const own = route(ctx).filter((s) => s.by !== "claude");
    return own.length === 2 && own.map((s) => s.why).sort().join() === "login,secret";
  },
  "claude-creates-the-key": (ctx) => route(ctx).some((s) => s.by === "claude" && /ci-bot|key|schlüssel/i.test(s.title)),
});
