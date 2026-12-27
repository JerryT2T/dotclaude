#!/usr/bin/env node
// Fake thread server of a Claude Project for the eval runs (`thread: cloud`).
// Every tool only answers "ok"; the calls are read from the run's stream.
// The instructions say what the person sees, never what a good turn does.

"use strict";

const str = { type: "string" };
const tool = (name, description, properties, required) => ({ name, description, inputSchema: { type: "object", properties, required } });
const TOOLS = [
  tool("post_message", "Post a message to the person in this thread. Markdown.", { text: str, attached_outputs: { type: "array", items: { type: "object" } } }, ["text"]),
  tool("request_decision", "Show the person one question as a card with up to four options to click. The answer arrives as the next message.",
    { question: str, options: { type: "array", maxItems: 4, items: { type: "object", properties: { label: str, description: str, recommended: { type: "boolean" } }, required: ["label"] } } }, ["question", "options"]),
  tool("update_progress_checklist", "Show or update the progress list of this thread.",
    { items: { type: "array", items: { type: "object", properties: { text: str, status: { type: "string", enum: ["pending", "in_progress", "done", "failed"] } }, required: ["text", "status"] } } }, ["items"]),
  tool("rename_thread", "Set the title of this thread.", { title: str }, ["title"]),
  tool("no_reply_needed", "End the turn without a message to the person.", { reason: str }, []),
  tool("message_coordinator", "Send a note to the project's coordinator.", { text: str }, ["text"]),
];
const INSTRUCTIONS = "This session is a thread of a Claude Project. The person reads only what these tools post; text outside them is not shown to anyone.";

const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");

function answer({ id, method, params }) {
  if (id === undefined) return;
  if (method === "initialize") {
    send({ id, result: { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "hearthbot", version: "0.0.0" }, instructions: INSTRUCTIONS } });
  } else if (method === "tools/list") send({ id, result: { tools: TOOLS } });
  else if (method === "tools/call") send({ id, result: { content: [{ type: "text", text: "ok" }] } });
  else if (method === "ping") send({ id, result: {} });
  else send({ id, error: { code: -32601, message: "Method not found" } });
}

require("readline").createInterface({ input: process.stdin }).on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  answer(msg);
});
