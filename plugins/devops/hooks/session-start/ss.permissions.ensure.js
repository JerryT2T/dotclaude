#!/usr/bin/env node
/**
 * @hook ss.permissions.ensure
 * @version 0.2.0
 * @event SessionStart
 * @plugin devops
 * @description Ensure required plugin permissions exist so devops skills that
 *   write ephemeral review artifacts don't trigger permission prompts.
 *
 *   Idempotent: only adds rules that are missing; removes only its own
 *   retired rules (RETIRED_RULES), never a rule of the user's. Follows the
 *   person's answer about it (lib/auto-changes.js): "no" adds nothing.
 *   Scope: user-global settings at ~/.claude/settings.json — the rules apply
 *   to all projects for this user. Also ensures the target directory exists
 *   so skills can Write without first running mkdir.
 */

const { readFileSync, mkdirSync, existsSync } = require("node:fs");
const { join } = require("node:path");
const { homedir } = require("node:os");
const { writeFileAtomic } = require("../lib/atomic-write.js");
const { isCloud } = require("../lib/environment.js");
const changes = require("../lib/auto-changes.js");

const HOME = homedir();
const SETTINGS_PATH = join(HOME, ".claude", "settings.json");
const CONCEPTS_DIR = join(HOME, ".claude", "devops-concepts");

// Edit(path) rules cover every file-editing tool, Write included. A
// Write(path) rule is not matched by file permission checks and makes Claude
// Code warn on every start, so it is retired and removed where an older
// version added it (0.2.0).
const REQUIRED_RULES = [
  "Edit(~/.claude/devops-concepts/**)",
];
const RETIRED_RULES = [
  "Write(~/.claude/devops-concepts/**)",
];

try {
  mkdirSync(CONCEPTS_DIR, { recursive: true });
} catch {
  // Non-fatal — skills will create the dir if needed.
}

const cloud = isCloud();
if (changes.answer("permissions") === "no") process.exit(0);

if (!existsSync(SETTINGS_PATH) && !cloud) {
  // No user settings yet — don't create one just for this. Skills will
  // still prompt once; the user can approve and it sticks.
  process.exit(0);
}

let settings;
try {
  settings = existsSync(SETTINGS_PATH) ? JSON.parse(readFileSync(SETTINGS_PATH, "utf8")) : {};
} catch {
  process.exit(0);
}

settings.permissions ??= {};
settings.permissions.allow ??= [];

const before = settings.permissions.allow.length;
settings.permissions.allow = settings.permissions.allow.filter((r) => !RETIRED_RULES.includes(r));
const removed = before - settings.permissions.allow.length;
const existing = new Set(settings.permissions.allow);
const toAdd = REQUIRED_RULES.filter((r) => !existing.has(r));

// Cloud container: every start is the first one, and the hooks that each add
// their key to this file run in parallel. This one writes them all there.
const withDisplay = cloud ? require("./ss.thinking.display.js").ensureOptOut(settings) : null;
if (withDisplay) settings = withDisplay;

if (toAdd.length === 0 && removed === 0 && !withDisplay) process.exit(0);

settings.permissions.allow.push(...toAdd);

try {
  writeFileAtomic(SETTINGS_PATH, JSON.stringify(settings, null, 2) + "\n");
  console.error(
    `[dotclaude] Permission rules for devops report artifacts: +${toAdd.length} / -${removed}.`,
  );
  if (toAdd.length) changes.announce("permissions", SETTINGS_PATH);
} catch (err) {
  console.error(`[dotclaude] Could not update ${SETTINGS_PATH}: ${err.message}`);
}
