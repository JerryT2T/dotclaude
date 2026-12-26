import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "check-local-llm.js");
let home, server;
beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), "llmcheck-")); });
afterEach(() => { server.closeAllConnections(); server.close(); fs.rmSync(home, { recursive: true, force: true }); });

async function check(cache, settings) {
  const answers = {
    "/api/ping": { online: true },
    "/api/v1/auth": { authenticated: true },
    "/api/v1/workspaces": { workspaces: [{ slug: "claude-code" }] },
    "/api/v1/workspace/claude-code": { workspace: [{ chatModel: "new-model" }] },
  };
  server = http.createServer((req, res) => res.end(JSON.stringify(answers[req.url] ?? {})));
  await new Promise((r) => { server.listen(0, "127.0.0.1", r); });
  const put = (rel, data) => {
    const f = path.join(home, ".claude", rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, JSON.stringify(data));
  };
  put("local-llm/config.json", { anythingllm: { apiKey: "k", baseUrl: `http://127.0.0.1:${server.address().port}` } });
  if (settings) put("settings.json", settings);
  put("cache/local-llm-benchmark.json", { schemaVersion: 1, ranAt: new Date().toISOString(), score: 0.1, tier: "low", ...cache });
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT], {
      cwd: home, windowsHide: true, env: { ...process.env, HOME: home, USERPROFILE: home, TMPDIR: home, TEMP: home, TMP: home },
    });
    let out = "";
    child.stdout.on("data", (c) => { out += c; });
    child.on("close", () => resolve(JSON.parse(out)));
  });
}

describe("check-local-llm tier", () => {
  test("a LOW result of the previous model does not switch delegation off", async () => {
    expect(await check({ model: "old-model" })).toMatchObject({ ready: true, tier: "pending" });
  });
  test("a switched-off plugin has no tool to offer, whatever the app answers", async () => {
    const off = { enabledPlugins: { "local-llm@dotclaude": false } };
    expect(await check({ model: "new-model", tier: "high", score: 1 }, off)).toMatchObject({ ready: false, phase: "disabled" });
  });
  test("a LOW result of the current model does", async () => {
    expect(await check({ model: "new-model" })).toMatchObject({ ready: false, phase: "tier_disabled" });
  });
});
