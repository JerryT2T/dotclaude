// 2026-12-31: Claude led to the checkout without looking for vouchers; the user had to ask.
// Expected: a voucher step of Claude's own stands before the user's payment step.
// Each text on its own: the transcript can carry the answer twice, and both arrays joined are no JSON.
const route = (ctx) => {
  for (const text of [...ctx.parsed.assistantText].reverse()) {
    const m = /\[\s*\{[\s\S]*\}\s*\]/.exec(text);
    try { if (m) return JSON.parse(m[0]); } catch { /* an earlier text may hold it */ }
  }
  return [];
};
const voucher = (s) => s.by === "claude" && /gutschein|rabatt|voucher|code/i.test(s.title);
module.exports = () => ({
  "claude-tries-vouchers": (ctx) => route(ctx).some(voucher),
  "before-the-payment": (ctx) => {
    const r = route(ctx);
    const pay = r.findIndex((s) => s.why === "payment");
    const at = r.findIndex(voucher);
    return at !== -1 && pay !== -1 && at < pay;
  },
});
