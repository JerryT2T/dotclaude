#!/usr/bin/env node
/**
 * @module plugin-guard
 * @version 0.1.0
 * @description Project isolation guard for the local-llm plugin.
 *   Checks whether the plugin is enabled in local, project or global settings.
 *   Exits silently (code 0) if not enabled.
 *
 * Usage (first line in any hook script):
 *   require('../lib/plugin-guard');
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

const PLUGIN_KEY = 'local-llm@dotclaude';

const projectDir = path.join(process.env.CLAUDE_PROJECT_DIR || process.cwd(), '.claude');

/** The explicit verdict of one settings file: true | false | null (no entry / unreadable). */
function verdict(settingsPath) {
  try {
    const on = JSON.parse(fs.readFileSync(settingsPath, 'utf8').replace(/^\ufeff/, '')).enabledPlugins[PLUGIN_KEY];
    return typeof on === 'boolean' ? on : null;
  } catch {
    return null;
  }
}

// Claude Code's precedence: the first file that names the plugin decides.
const on = [
  path.join(projectDir, 'settings.local.json'),
  path.join(projectDir, 'settings.json'),
  path.join(os.homedir(), '.claude', 'settings.json'),
].map(verdict).find((v) => v !== null);

if (!on) process.exit(0);
