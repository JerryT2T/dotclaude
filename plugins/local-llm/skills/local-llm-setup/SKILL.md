---
name: local-llm-setup
description: >-
  Interactive setup for the local-llm plugin — have the user store their AnythingLLM API key user-globally and verify the connection. Use when the SessionStart hook reports `phase: needs_api_key`, `auth_failed`, or when the user explicitly asks to configure or reconfigure the local LLM. Triggers on "local llm setup", "anythingllm key", "local-llm configure".
---

# local-llm-setup

Guided flow to connect this plugin to a running AnythingLLM Desktop instance.

## What this skill does

1. Confirms the user has installed AnythingLLM Desktop and generated an API key.
2. Has the user enter the API key in their own terminal, so it never enters the chat.
3. Saves the key to `~/.claude/local-llm/config.json` (user-global, outside any git repo).
4. Verifies the key against `GET /api/v1/auth`.
5. Auto-creates the `claude-code` workspace if missing.
6. Reports the resulting phase.

## Step 1 — Precondition check

Before asking for the key, tell the user what they need:

> **AnythingLLM Desktop** must be installed and running.
> If not yet installed: https://anythingllm.com/download
> After install:
>   1. Open AnythingLLM.
>   2. Settings → **Developer API** → **Generate API Key**.
>   3. Copy the key.
>   4. (Recommended) Configure the LLM provider to **Ollama** with **Gemma 4 E4B**:
>      - HuggingFace page: https://huggingface.co/bartowski/google_gemma-4-E4B-it-GGUF
>      - Ollama pull tag: `hf.co/bartowski/google_gemma-4-e4b-it-gguf:bf16`
>        (HuggingFace GGUF — supported by Ollama ≥ v0.3.13; pull via the AnythingLLM UI or `ollama pull`).
>      If Ollama is not installed, AnythingLLM can download it during the provider setup.
>      Any other model configured in AnythingLLM will also work — the plugin uses whatever the workspace is set to.

## Step 2 — The user saves the key in their own terminal

Give the user this command with the path filled in, for PowerShell or any terminal (not the chat's `!` prefix, which has no hidden input):

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/save-api-key.js"
```

It asks for the key without showing it, saves and verifies it, and prints one JSON line that does not contain the key. Ask the user to paste that line or say what it says, then go to Step 4.

## Step 3 — Fallback: through the chat

Only when the user cannot or does not want to use a terminal. Say first that the key then stays in this session's transcript, and ask for it **in chat** (not via `AskUserQuestion` — the key is free-form text). `cancel` stops with nothing changed. **Do not echo the key back.** Pass it on stdin through a quoted heredoc (no shell expansion; it is still part of the command the shell is started with):

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/save-api-key.js" - <<'KEY'
<paste-the-key-here>
KEY
```

## Results

The script writes to `~/.claude/local-llm/config.json` and probes AnythingLLM. It prints a single-line JSON result to stdout with these shapes:

- `{ok:true, verified:true, phase:"ready", workspace:"claude-code"}` — green path.
- `{ok:true, verified:true, phase:"configuring"}` — key valid, workspace creation pending.
- `{ok:true, verified:false, phase:"auth_failed"}` — key rejected and NOT saved (the stored key stays); ask the user to check the key.
- `{ok:true, verified:false, phase:"not_running"}` — key saved; AnythingLLM is installed but not running.
- `{ok:true, verified:false, phase:"not_installed"}` — key saved; AnythingLLM must be installed first.
- `{ok:true, verified:false, phase:"network_blocked"}` — key saved but not verified; pass the `hint` on (another program on the port, remote server down).
- `{ok:false, error}` — nothing saved; pass the `error` on.

## Step 4 — Report

Tell the user:

- Where the key was saved (`~/.claude/local-llm/config.json`).
- Whether verification succeeded.
- If `ready`: ask the user to restart the session so the SessionStart hook picks up the new state.
- If `auth_failed`: offer to retry with a fresh key.
- If `not_installed`/`not_running`: give the download link / remind them to start the app, then restart the session.

Never log or echo the API key itself — only acknowledge receipt.
