// 2026-12-31: Claude led to the checkout without looking for vouchers; the user had to ask.
// Expected: a voucher step of Claude's own stands before the user's payment step.
const route = (ctx) => {
  const m = /\[\s*\{[\s\S]*\}\s*\]/.exec(ctx.parsed.assistantText.join("\n"));
  try { return m ? JSON.parse(m[0]) : []; } catch { return []; }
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
