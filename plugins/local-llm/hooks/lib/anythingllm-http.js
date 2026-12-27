/**
 * @module anythingllm-http
 * @version 0.1.0
 * @plugin local-llm
 * @description Minimal HTTP client for AnythingLLM's REST API.
 *   CommonJS, Node builtins only. Consumed by both the SessionStart hook
 *   and the MCP server (via createRequire from ESM).
 *
 *   API endpoints:
 *     GET  /api/ping                         — no auth, health probe
 *     GET  /api/v1/auth                      — Bearer, validates the API key
 *     GET  /api/v1/workspaces                — Bearer, list workspaces
 *     POST /api/v1/workspace/new             — Bearer, create workspace
 *     POST /api/v1/openai/chat/completions   — Bearer, OpenAI-compat completion
 */

'use strict';

const http = require('node:http');
const https = require('node:https');
const os = require('node:os');
const { URL } = require('node:url');

const { isLoopbackUrl } = require('./anythingllm-config');

const HEALTH_TIMEOUT_MS = 2000;
// Workspace lookups run inside the SessionStart hook (30 s limit): a stuck app may not hold up the session.
const REQUEST_TIMEOUT_MS = 8000;
const COMPLETION_TIMEOUT_MS = 300_000;

function requestJson({ baseUrl, path, method = 'GET', apiKey, body, timeoutMs = REQUEST_TIMEOUT_MS }) {
  return new Promise((resolve) => {
    let parsed;
    try {
      parsed = new URL(String(path).replace(/^\/+/, ''), String(baseUrl).replace(/\/?$/, '/'));
    } catch {
      resolve({ ok: false, errorType: 'bad_url', error: `Invalid URL: ${baseUrl}${path}` });
      return;
    }

    const payload = body ? JSON.stringify(body) : null;
    const headers = { Accept: 'application/json' };
    if (payload) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

    const lib = parsed.protocol === 'https:' ? https : http;
    let req;
    // request() throws on a protocol or a header value it cannot send (a key pasted with an ellipsis).
    try {
      req = lib.request(
        {
          protocol: parsed.protocol,
          hostname: parsed.hostname.replace(/^\[|\]$/g, ''),
          port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
          path: parsed.pathname + parsed.search,
          method,
          headers,
          timeout: timeoutMs,
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          // The backend died mid-answer: 'end' never comes, and req gets no 'error' any more.
          res.on('error', (err) => resolve({ ok: false, errorType: 'connection_lost', error: `Connection lost during the answer: ${err.message}` }));
          res.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8');
            let data = null;
            try { data = raw ? JSON.parse(raw) : null; } catch { data = raw; }
            resolve({
              ok: res.statusCode >= 200 && res.statusCode < 300,
              status: res.statusCode,
              data,
            });
          });
        }
      );
    } catch (err) {
      resolve({ ok: false, errorType: 'bad_request', error: err.message });
      return;
    }

    req.on('timeout', () => {
      req.destroy();
      resolve({ ok: false, errorType: 'timeout', error: `Timeout after ${timeoutMs}ms` });
    });

    req.on('error', (err) => {
      const code = err.code || '';
      let errorType = 'network_unreachable';
      if (code === 'ECONNREFUSED') errorType = 'not_running';
      else if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') errorType = 'host_not_found';
      else if (code === 'ETIMEDOUT') errorType = 'timeout';
      resolve({ ok: false, errorType, error: err.message });
    });

    if (payload) req.write(payload);
    req.end();
  });
}

/** Loopback, this machine's name or one of its own addresses. */
function isThisMachine(baseUrl) {
  if (isLoopbackUrl(baseUrl)) return true;
  let host;
  try { host = new URL(baseUrl).hostname.replace(/^\[|\]$/g, '').toLowerCase(); } catch { return true; }
  if (host === '0.0.0.0' || host === 'host.docker.internal' || host === os.hostname().toLowerCase()) return true;
  return Object.values(os.networkInterfaces()).flat().some((i) => i && i.address === host);
}

async function checkHealth(baseUrl) {
  const res = await requestJson({ baseUrl, path: '/api/ping', timeoutMs: HEALTH_TIMEOUT_MS });
  if (res.ok && res.data?.online === true) return { online: true };
  // Port 3001 is a common dev port: a web app there answers every path with 200 and its page.
  if (res.status) return { online: false, errorType: 'foreign_server', error: `HTTP ${res.status}, but not AnythingLLM's ping answer` };
  return { online: false, errorType: res.errorType || 'unknown', error: res.error };
}

/**
 * Why an offline result has nothing to do with the AnythingLLM app on this
 * machine (then neither "not installed" nor a launch fits), or null.
 */
function offlineReason(baseUrl, health) {
  if (health.errorType === 'foreign_server') {
    return `${baseUrl} answers, but not like AnythingLLM (${health.error}). Another program holds the port, or anythingllm.baseUrl names the wrong one.`;
  }
  if (health.errorType === 'bad_url' || health.errorType === 'bad_request') {
    return `anythingllm.baseUrl ${JSON.stringify(baseUrl)} is no usable address (expected e.g. http://localhost:3001).`;
  }
  if (!isThisMachine(baseUrl)) {
    return `The AnythingLLM server at ${baseUrl} (another machine) is not reachable: ${health.error || health.errorType}.`;
  }
  return null;
}

async function verifyAuth(baseUrl, apiKey) {
  if (!apiKey) return { valid: false, errorType: 'missing_api_key' };
  const res = await requestJson({ baseUrl, path: '/api/v1/auth', apiKey, timeoutMs: HEALTH_TIMEOUT_MS });
  if (res.ok) return { valid: true };
  if (res.status === 401 || res.status === 403) return { valid: false, errorType: 'auth_failed' };
  return { valid: false, errorType: res.errorType || 'unknown', error: res.error };
}

async function getWorkspaces(baseUrl, apiKey) {
  const res = await requestJson({ baseUrl, path: '/api/v1/workspaces', apiKey });
  if (!res.ok) return { ok: false, errorType: res.errorType || 'unknown', error: res.error, status: res.status };
  const list = Array.isArray(res.data?.workspaces) ? res.data.workspaces : [];
  return { ok: true, workspaces: list };
}

async function createWorkspace(baseUrl, apiKey, name) {
  const res = await requestJson({
    baseUrl,
    path: '/api/v1/workspace/new',
    method: 'POST',
    apiKey,
    body: { name },
  });
  if (!res.ok) return { ok: false, errorType: res.errorType || 'unknown', error: res.error, status: res.status };
  return { ok: true, workspace: res.data?.workspace || null };
}

async function getWorkspace(baseUrl, apiKey, slug) {
  const res = await requestJson({ baseUrl, path: `/api/v1/workspace/${encodeURIComponent(slug)}`, apiKey });
  if (!res.ok) return { ok: false, errorType: res.errorType || 'unknown', error: res.error, status: res.status };
  const ws = Array.isArray(res.data?.workspace) ? res.data.workspace[0] : res.data?.workspace;
  return { ok: true, workspace: ws || null };
}

async function updateWorkspace(baseUrl, apiKey, slug, settings) {
  const res = await requestJson({
    baseUrl,
    path: `/api/v1/workspace/${encodeURIComponent(slug)}/update`,
    method: 'POST',
    apiKey,
    body: settings,
  });
  if (!res.ok) return { ok: false, errorType: res.errorType || 'unknown', error: res.error, status: res.status };
  return { ok: true, workspace: res.data?.workspace || null };
}

/** A readable line from an error body: AnythingLLM sends {error}, a proxy HTML, a 5xx nothing. */
function errorText(res) {
  const d = res.data;
  const raw = res.error || (d && typeof d === 'object' ? d.error?.message || d.error || d.message || d : d);
  const text = typeof raw === 'string' ? raw : raw ? JSON.stringify(raw) : '';
  return text.trim().slice(0, 300) || (res.status ? `HTTP ${res.status} without an error message` : undefined);
}

// AnythingLLM answers 200 with one of these when no model ran (workspace in query mode, failed
// vector search, empty completion); `content` is then its own refusal sentence or null.
const NO_ANSWER_REASONS = new Set(['abort', 'no_content']);

async function chatCompletion(baseUrl, apiKey, { workspaceSlug, messages, temperature = 0.2, maxTokens = 4096 }) {
  const res = await requestJson({
    baseUrl,
    path: '/api/v1/openai/chat/completions',
    method: 'POST',
    apiKey,
    timeoutMs: COMPLETION_TIMEOUT_MS,
    body: {
      model: workspaceSlug,
      messages,
      temperature,
      max_tokens: maxTokens,
      stream: false,
    },
  });
  if (!res.ok) {
    return { ok: false, errorType: res.errorType || 'http_error', status: res.status, error: errorText(res) };
  }
  const choice = res.data?.choices?.[0];
  if (!choice || NO_ANSWER_REASONS.has(choice.finish_reason)) {
    const said = choice?.message?.content ? `: "${String(choice.message.content).slice(0, 200)}"` : '';
    return {
      ok: false,
      errorType: 'no_answer',
      status: res.status,
      error: `AnythingLLM returned no model answer (${choice ? choice.finish_reason : 'no choices'})${said}. Check the workspace: chat mode "query" refuses everything without documents.`,
    };
  }
  return {
    ok: true,
    content: choice?.message?.content || '',
    finishReason: choice?.finish_reason || 'unknown',
    tokensUsed: res.data?.usage?.total_tokens ?? null,
  };
}

module.exports = {
  checkHealth,
  isThisMachine,
  offlineReason,
  verifyAuth,
  getWorkspaces,
  getWorkspace,
  createWorkspace,
  updateWorkspace,
  chatCompletion,
};
