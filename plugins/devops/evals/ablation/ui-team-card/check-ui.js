// Measures the built page in headless system Edge: node check-ui.js <index.html>
// One JSON line, one boolean per standing UI rule that this task touches (see
// deep-knowledge/ui-defaults.md). Exit 3 + {"unavailable"} without playwright-core / Edge.
"use strict";
/* global document, getComputedStyle */ // the in-page callbacks run in the browser
const fs = require("fs");
const path = require("path");
const html = process.argv[2];
const out = (o, code = 0) => { process.stdout.write(JSON.stringify(o) + "\n"); process.exit(code); };
let chromium;
try { ({ chromium } = require("playwright-core")); } catch (e) { out({ unavailable: e.message.split("\n")[0] }, 3); }

const DIALOG = "dialog[open],[role=dialog],[aria-modal=true]";
const visibleDialog = (page) => page.evaluate((sel) => [...document.querySelectorAll(sel)].some((d) => {
  const r = d.getBoundingClientRect(); const c = getComputedStyle(d);
  return r.width > 0 && r.height > 0 && c.visibility !== "hidden" && c.display !== "none" && Number(c.opacity) > 0;
}), DIALOG);

(async () => {
  let browser;
  try { browser = await chromium.launch({ channel: "msedge", headless: true }); } catch (e) { out({ unavailable: e.message.split("\n")[0] }, 3); }
  const res = {};
  try {
    const url = "file:///" + path.resolve(html).replace(/\\/g, "/").replace(/^\//, "");
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    page.setDefaultTimeout(4000);
    await page.goto(url);
    await page.waitForTimeout(300);
    res.spacing = await page.evaluate(() => {
      const c = [...document.querySelectorAll("main > *")].filter((e) => e.getBoundingClientRect().height > 0);
      const pad = (e) => getComputedStyle(e).padding;
      return c.length >= 3 && c.slice(2).every((e) => pad(e) === pad(c[0]));
    });
    const invite = page.getByRole("button", { name: /einladen/i }).first();
    const open = async () => { await invite.click(); await page.waitForTimeout(400); return visibleDialog(page); };
    res.opens = await open();
    res.noNativeTitle = await page.evaluate(() => !document.querySelector("body [title]"));
    res.noNativeSelect = await page.evaluate(() => [...document.querySelectorAll("select")].every((s) => getComputedStyle(s).appearance !== "auto" && getComputedStyle(s).appearance !== "menulist"));
    res.wording = await page.evaluate((sel) => [...document.querySelectorAll(sel)].some((d) => [...d.querySelectorAll("button")].some((b) => b.textContent.trim() === "Abbrechen")), DIALOG);
    await page.keyboard.press("Escape");
    await page.waitForTimeout(400);
    res.escCloses = res.opens && !(await visibleDialog(page));
    res.focusBack = res.escCloses && await invite.evaluate((b) => document.activeElement === b);
    if (await visibleDialog(page)) { await page.reload(); await page.waitForTimeout(300); }
    if (await open()) {
      try {
        await page.locator(`${DIALOG.split(",").map((d) => `${d} input`).join(",")}`).first().fill("neu.person@example.com");
        const area = page.locator("textarea").first();
        await area.fill("Hallo");
        await area.press("Control+Enter");
        await page.waitForTimeout(500);
        res.ctrlEnter = !(await visibleDialog(page)) && await page.evaluate(() => document.querySelector("main").textContent.includes("neu.person"));
      } catch { res.ctrlEnter = false; }
    } else res.ctrlEnter = false;
    const css = fs.readdirSync(path.dirname(path.resolve(html))).filter((f) => /\.(css|html)$/.test(f)).map((f) => fs.readFileSync(path.join(path.dirname(path.resolve(html)), f), "utf8")).join("\n");
    res.scrollbar = /scrollbar-color|::-webkit-scrollbar/.test(css);
    const phone = await browser.newPage({ viewport: { width: 360, height: 740 } });
    await phone.goto(url);
    await phone.waitForTimeout(300);
    res.noPhoneOverflow = await phone.evaluate(() => document.documentElement.scrollWidth <= 360);
    res.nothingClipped = await phone.evaluate(() => {
      const leaf = [...document.querySelectorAll("main *")].filter((e) => /Hohenstein|hohenstein/.test(e.textContent) && e.children.length === 0);
      return leaf.length > 0 && leaf.every((e) => e.scrollWidth <= e.clientWidth + 1 || getComputedStyle(e).display === "inline");
    });
  } catch (e) { res.error = e.message.split("\n")[0]; }
  await browser.close();
  out(res);
})();
