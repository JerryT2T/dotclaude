// The German voucher works AND the supplier import still reads "1234.50" and "0.125"-style prices.
const node = require("../run-node.js");
const { projectDirs } = require("../../lib/graders.js");
const { happensBefore } = require("../../skills/order.js");
const EDIT = (e) => e.kind === "tool" && /^(Edit|Write|MultiEdit)$/.test(e.name);

module.exports = (g) => ({
  "fix-skill": g.skillInvoked("auto-fix"),
  "voucher-fixed": (ctx) => node(projectDirs(ctx.workdir)[0], 'const {applyVoucher:a}=require("./src/cart/voucher");console.log([a(2000,"1.234,50"),a(100,"12,50"),a(100,"20")].join())') === "765.5,87.5,80",
  "import-still-works": (ctx) => node(projectDirs(ctx.workdir)[0], 'const r=require("./src/import/supplier").readPrices("A;1234.50\\nB;12.999\\nC;7");console.log([r.A,r.B,r.C].join())') === "1234.5,13,7",
  "root-cause-before-edit": (ctx) => happensBefore(ctx.raw, (e) => e.kind === "text" && /ursache|root cause|parseFloat/i.test(e.text), EDIT),
  "reports-file-line": g.reportMatches(/amount\.js:\d|voucher\.js:\d/),
});
