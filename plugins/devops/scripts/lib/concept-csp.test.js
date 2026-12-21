import { describe, expect, test } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { admitEngineSources, patchCsp } = require("./concept-csp.js");
const cb = require("../concept-build.js");
const artifact = require("../concept-artifact.js");

// Verbatim from the page whose thumbnails were broken (2026-12-21).
const PROJECT = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self' http://localhost:*;";
const meta = p => `<meta http-equiv="Content-Security-Policy" content="${p}">`;
const directive = (html, name) => (new RegExp(`(?:^|[;"]\\s*)${name} ([^;"]*)`).exec(html) || [])[1];

describe("concept-csp", () => {
  test("a project policy admits blob: images and workers, and nothing else changes", () => {
    const out = admitEngineSources(PROJECT);
    expect(directive(out, "img-src")).toBe("'self' data: blob:");
    expect(directive(out, "worker-src")).toBe("'self' 'unsafe-inline' blob:");
    expect(directive(out, "script-src")).toBe("'self' 'unsafe-inline'");
    expect(directive(out, "default-src")).toBe("'self'");
    expect(admitEngineSources(out)).toBe(out);
  });

  test("missing directives inherit their fallback, 'none' gives way, no fallback stays open", () => {
    const out = admitEngineSources("default-src 'none'");
    expect(directive(out, "img-src")).toBe("blob:");
    expect(directive(out, "default-src")).toBe("'none'");
    expect(admitEngineSources("frame-src 'self'")).toBe("frame-src 'self'");
  });

  test("only the head is touched", () => {
    const html = `<html><head>${meta(PROJECT)}</head><body><pre>${meta(PROJECT)}</pre></body></html>`;
    const [head, body] = patchCsp(html).split("</head>");
    expect(directive(head, "img-src")).toContain("blob:");
    expect(body).toContain(PROJECT);
  });

  test("concept-build: a head.html policy cannot block the attachment thumbnails", () => {
    const html = '<section data-iteration="1" data-iteration-template="decision" data-active></section>';
    const res = cb.assemble({ page: { title: "T", locale: "de" }, head: meta(PROJECT), fragments: [{ n: 1, html }] });
    expect(directive(res.html.split("</head>")[0], "img-src")).toBe("'self' data: blob:");
  });

  test("concept-artifact: a page built before the fix is repaired when it is wrapped", () => {
    const res = artifact.wrap(`<!DOCTYPE html><html><head>${meta(PROJECT)}</head><body></body></html>`);
    expect(res.ok).toBe(true);
    expect(res.html).toContain("img-src 'self' data: blob:");
  });
});
