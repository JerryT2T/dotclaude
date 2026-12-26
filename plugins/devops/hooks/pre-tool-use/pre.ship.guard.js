#!/usr/bin/env node
/**
 * @hook pre.ship.guard
 * @version 0.6.0
 * @event PreToolUse
 * @plugin devops
 * @description Block manual PR creation/merging via Bash or PowerShell.
 *   These operations MUST go through /do-ship MCP tools.
 *   Detects: gh pr create, gh pr merge, a writing gh api .../pulls/.../merge,
 *   also as gh.exe, behind a path, env prefix or global flag (lib/ship-guard-match).
 *   Does NOT block: git push (needed for branch work before shipping).
 *   Does NOT block: MCP tool calls (only the shell tools are guarded).
 *
 *   #198 fixes:
 *     - Matching is delegated to lib/ship-guard-match, which strips quoted text
 *       and anchors to command position — so the guard no longer false-positives
 *       on "gh pr create" appearing inside an issue body / commit message.
 *     - The block message no longer unconditionally asserts "likely DEFERRED".
 *       It probes the ship server's heartbeat: if alive → the tools are merely
 *       deferred (ToolSearch them); if not alive → it may be genuinely
 *       unregistered, so it points at the recovery path (restart / cache rebuild).
 *     - Escape hatch: when the ship server is confirmed NOT alive, setting
 *       DOTCLAUDE_ALLOW_MANUAL_SHIP=1 allows a one-off manual ship so a missing
 *       server can no longer hard-deadlock the session. The escape is ignored
 *       when the server IS alive (then there is no deadlock — use the tools).
 */

require('../lib/plugin-guard');

const { isManualShipCommand } = require('../lib/ship-guard-match');
const { shellOfTool } = require('../lib/shell-scan');
const { isServerAlive } = require('../lib/mcp-status');
const { deepKnowledgePath } = require('../lib/plugin-root');

let inputData = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', d => { inputData += d; });
process.stdin.on('end', () => {
  let hook;
  try { hook = JSON.parse(inputData); }
  catch { process.exit(0); }

  // Only guard the shell tools — MCP tools (ship_release etc.) are pipeline-internal
  if (hook.tool_name !== 'Bash' && hook.tool_name !== 'PowerShell') process.exit(0);

  const cmd = (hook.tool_input || {}).command || '';
  if (!isManualShipCommand(cmd, { shell: shellOfTool(hook.tool_name) })) process.exit(0);

  const shipAlive = isServerAlive('dotclaude');

  // Escape hatch — only when the pipeline server is confirmed absent. Never when
  // it is up: then there is no deadlock to escape, the tools are simply deferred.
  if (!shipAlive && process.env.DOTCLAUDE_ALLOW_MANUAL_SHIP === '1') {
    process.stderr.write(
      'NOTE: dotclaude MCP server is not reporting alive and ' +
      'DOTCLAUDE_ALLOW_MANUAL_SHIP=1 is set — allowing this manual PR command ' +
      'as an explicit, user-authorized recovery escape.\n'
    );
    process.exit(0);
  }

  // Parseable rule tag (plugin-audit splits blocked ship attempts by it); the
  // human text and the session-grader signal 'BLOCKED: Manual PR creation' stay.
  const tag = shipAlive ? '[ship-guard:manual-pr-tools-deferred]' : '[ship-guard:manual-pr-server-down]';
  const lines = [
    tag + ' BLOCKED: Manual PR creation/merging detected. Use /do-ship for shipping.',
    'Direct way, so the next attempt does not fail again: invoke the skill devops:do-ship, or call mcp__plugin_devops_dotclaude__ship_run {cwd} (load it first via ToolSearch).',
    'The ship pipeline ensures build-ID, safety checks, version bumps, and proper completion cards.',
    '',
  ];

  if (/\bpr\s+create\b/i.test(cmd)) {
    lines.splice(1, 0, 'The push is fine: the PR comes from the ship step. End on the completion card (`ready`), or run do-ship when asked to ship.',
      'Only a PR for review (no merge, no release)? Call mcp__plugin_devops_dotclaude__ship_open_pr {cwd, title, body, ready, assignees, reviewers} (#1320).');
  }

  if (shipAlive) {
    lines.push(
      'The dotclaude MCP server IS running — its tools are just DEFERRED, not unregistered.',
      'Load their schemas via ToolSearch before calling:',
    );
  } else {
    lines.push(
      'The dotclaude MCP server is NOT reporting alive (no heartbeat PID).',
      'First try loading the tools via ToolSearch — if it returns matches, they were only deferred:',
    );
  }

  lines.push(
    '  ToolSearch({ query: "select:mcp__plugin_devops_dotclaude__ship_preflight,' +
    'mcp__plugin_devops_dotclaude__ship_build,' +
    'mcp__plugin_devops_dotclaude__ship_version_bump,' +
    'mcp__plugin_devops_dotclaude__ship_release,' +
    'mcp__plugin_devops_dotclaude__ship_run,' +
    'mcp__plugin_devops_dotclaude__ship_cleanup,' +
    'mcp__plugin_devops_dotclaude__ship_hygiene", max_results: 7 })',
  );

  if (!shipAlive) {
    lines.push(
      '',
      'If ToolSearch returns NO matches, the ship server genuinely failed to register.',
      ...(require('../lib/environment').isCloud() ? [
        'This cloud session cannot restart its MCP servers: ship from a new session or thread, and tell the person so.',
      ] : [
      'Recovery: restart Claude Code (MCP servers spawn only at session init; ss.plugin.update',
      'self-heals the cache on the next start). If it persists, ask Claude "devops update" (runs the hidden auto-update skill).',
      'Last resort: set DOTCLAUDE_ALLOW_MANUAL_SHIP=1 to allow a one-off manual ship this session.',
      ]),
    );
  }

  lines.push(`See ${deepKnowledgePath('mcp-deferred-tools.md')} for details.`);

  process.stderr.write(lines.join('\n') + '\n');
  process.exit(2);
});
