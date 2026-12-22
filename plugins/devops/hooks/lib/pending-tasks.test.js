/**
 * Transcript shapes below are copied from a real session transcript — the exact
 * strings the harness writes for a background Agent launch, a backgrounded Bash
 * call, and the task-notification that reports either one stopping.
 */
import { describe, test, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  scanOpenTasks, scanOpenTasksInFile, openTaskNames, labelFor, withoutOwnShipAgent, isConceptInfra, isDevServer, responseTaskId, isEmptyResponse, isBackgroundCall, responseLaunch, taskEnds, payloadOpenTasks, withPayloadTasks,
  AGENT_LAUNCH_MARKER, BASH_LAUNCH_MARKER, WORKFLOW_LAUNCH_MARKER,
} from './pending-tasks.js';

const AGENT_LAUNCH_TEXT =
  'Async agent launched successfully. (This tool result is internal metadata — never quote or ' +
  'paste any part of it, including the agentId below, into a user-facing reply.)\n' +
  "agentId: a75d674f7108dd6c8 (internal ID - do not mention to user. Use SendMessage with to: " +
  "'a75d674f7108dd6c8', summary: '<5-10 word recap>' to continue this agent.)\n" +
  'The agent is working in the background.';

const BASH_BG_TEXT =
  'Command running in background with ID: b68oycrr6. Output is being written to: ' +
  'C:\\Temp\\tasks\\b68oycrr6.output. You will be notified when it completes.';

/** What a FOREGROUND call gets when the harness moves it to the background at its timeout. */
const AUTO_BG_TEXT =
  'Command did not complete within its 120s timeout and was moved to the background (ID: bad36w5pu). ' +
  'Output is being written to: C:\\Temp\\claude\\s\\tasks\\bad36w5pu.output. You will be notified when ' +
  'it completes. To check interim output, use Read on that file path.\n' +
  'Session cwd remains C:\\repo; directory changes made by the backgrounded command do not apply to ' +
  'subsequent commands.';

/** SendMessage results as the harness writes them (ids swapped for the fixture's). */
const SEND_RESUMED =
  '{"success":true,"message":"Resuming agent a75d674","resumedAgentId":"a75d674f7108dd6c8",' +
  '"pin":{"id":"a75d674f7108dd6c8","name":"a75d674f7108dd6c8","ref":"b0ba1e"}}';
const SEND_QUEUED =
  '{"success":true,"message":"Message queued for delivery to a75d674f7108dd6c8 at its next tool round.",' +
  '"pin":{"id":"a75d674f7108dd6c8","name":"a75d674f7108dd6c8","ref":"b595fe"}}';
const SEND_FAILED =
  '<tool_use_error>Error: No such tool available: SendMessage. SendMessage is disabled for this ' +
  'session, in subagents as well as here.</tool_use_error>';

/** One assistant line carrying a tool_use block. */
function toolUse(id, name, input) {
  return JSON.stringify({
    type: 'assistant',
    message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] },
  });
}

/** One user line carrying the tool_result for that tool_use. */
function toolResult(toolUseId, text) {
  return JSON.stringify({
    type: 'user',
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: toolUseId, content: [{ type: 'text', text }] }],
    },
  });
}

/** A failed tool call's result: plain string content, flagged is_error. */
function toolError(toolUseId, text) {
  return JSON.stringify({
    type: 'user',
    message: {
      role: 'user',
      content: [{ type: 'tool_result', content: text, is_error: true, tool_use_id: toolUseId }],
    },
  });
}

/** A SendMessage call plus the result the harness wrote for it. */
function send(toolUseId, to, text) {
  return [
    toolUse(toolUseId, 'SendMessage', { to, summary: 'Continue the review', message: 'keep going' }),
    toolResult(toolUseId, text),
  ];
}

/** The queue-operation entry the harness writes when a task stops. */
function notification(taskId, status = 'completed') {
  return JSON.stringify({
    type: 'queue-operation',
    operation: 'enqueue',
    content:
      `<task-notification>\n<task-id>${taskId}</task-id>\n<status>${status}</status>\n` +
      '<summary>Agent "x" finished</summary>\n</task-notification>',
  });
}

const AGENT_START = [
  toolUse('toolu_1', 'Agent', { subagent_type: 'devops:builder', run_in_background: true }),
  toolResult('toolu_1', AGENT_LAUNCH_TEXT),
];

describe('scanOpenTasks', () => {
  test('reports a launched background agent as open', () => {
    const open = scanOpenTasks(AGENT_START.join('\n'));
    expect(open).toEqual([{ id: 'a75d674f7108dd6c8', kind: 'agent', name: 'devops:builder' }]);
  });

  test('a task-notification closes it again', () => {
    const open = scanOpenTasks([...AGENT_START, notification('a75d674f7108dd6c8')].join('\n'));
    expect(open).toEqual([]);
  });

  test('reports a backgrounded Bash task, labelled by its description', () => {
    const lines = [
      toolUse('toolu_2', 'Bash', { command: 'npm test', description: 'Run the suite', run_in_background: true }),
      toolResult('toolu_2', BASH_BG_TEXT),
    ];
    expect(scanOpenTasks(lines.join('\n')))
      .toEqual([{ id: 'b68oycrr6', kind: 'task', name: 'Run the suite' }]);
  });

  test('tracks agents and tasks side by side', () => {
    const lines = [
      ...AGENT_START,
      toolUse('toolu_2', 'Bash', { command: 'npm test', run_in_background: true }),
      toolResult('toolu_2', BASH_BG_TEXT),
    ];
    expect(scanOpenTasks(lines.join('\n')).map(t => t.kind)).toEqual(['agent', 'task']);
  });

  test('closes only the task the notification names', () => {
    const lines = [
      ...AGENT_START,
      toolUse('toolu_2', 'Bash', { command: 'npm test', run_in_background: true }),
      toolResult('toolu_2', BASH_BG_TEXT),
      notification('b68oycrr6'),
    ];
    expect(scanOpenTasks(lines.join('\n')).map(t => t.name)).toEqual(['devops:builder']);
  });

  test('a SendMessage resume re-opens a completed agent', () => {
    const lines = [
      ...AGENT_START,
      notification('a75d674f7108dd6c8'),
      ...send('toolu_3', 'a75d674f7108dd6c8', SEND_RESUMED),
    ];
    // Re-opened, and still labelled by its type — never by the internal id.
    expect(scanOpenTasks(lines.join('\n')))
      .toEqual([{ id: 'a75d674f7108dd6c8', kind: 'agent', name: 'devops:builder' }]);
  });

  test('a resumed agent closes again on its next notification', () => {
    const lines = [
      ...AGENT_START,
      notification('a75d674f7108dd6c8'),
      ...send('toolu_3', 'a75d674f7108dd6c8', SEND_RESUMED),
      notification('a75d674f7108dd6c8'),
    ];
    expect(scanOpenTasks(lines.join('\n'))).toEqual([]);
  });

  test('a foreground agent is never reported (no launch marker)', () => {
    const lines = [
      toolUse('toolu_1', 'Agent', { subagent_type: 'devops:qax', run_in_background: false }),
      toolResult('toolu_1', 'Here is what I found: the suite passes.'),
    ];
    expect(scanOpenTasks(lines.join('\n'))).toEqual([]);
  });

  test('survives malformed lines, blank lines and empty input', () => {
    expect(scanOpenTasks('')).toEqual([]);
    expect(scanOpenTasks(undefined)).toEqual([]);
    const lines = ['{ not json', '', ...AGENT_START, 'also not json'];
    expect(scanOpenTasks(lines.join('\n')).length).toBe(1);
  });

  test('a truncated leading line does not lose a later launch', () => {
    const lines = ['ent","message":{"content":[]}}', ...AGENT_START];
    expect(scanOpenTasks(lines.join('\n')).length).toBe(1);
  });

  test('a notification without a matching launch is harmless', () => {
    expect(scanOpenTasks(notification('unknown-id'))).toEqual([]);
  });

  test('falls back to a generic label when the launching tool_use is out of slice', () => {
    // Tail slice starts after the tool_use — the result is still counted.
    const open = scanOpenTasks(toolResult('toolu_gone', AGENT_LAUNCH_TEXT));
    expect(open).toEqual([{ id: 'a75d674f7108dd6c8', kind: 'agent', name: 'agent' }]);
  });
});

/**
 * A SendMessage re-opens only the in-process agent its result says it set
 * running. Found in a real session: one send to a peer Claude SESSION (picked
 * from ListAgents) opened an "agent" no notification could ever close, and
 * every later Stop was blocked demanding a `pending` field.
 */
describe('scanOpenTasks — a SendMessage re-opens only an in-process agent', () => {
  const PEER = '⏳ Refactor the settings page';
  const PEER_PIPE = String.raw`uds:\\.\pipe\LOCAL\cc-msg-5e1f0c2a9b8d7e6f5a4b3c2d1e0f9a8b`;

  /** What a send to a peer session returns: delivered there, no agent pinned. */
  function peerSent(to) {
    return JSON.stringify({
      success: true,
      message: `“Share the migration plan” → ${to} (another Claude session on this machine; it is ` +
        'also connected via Remote Control; queued there — a [Cross-session delivery notice] follows ' +
        'if that session holds it (different permission mode: its user must approve first) or refuses it)',
      msg_id: 'b69c9d8c-e501-42fc-82d3-c9bb86f8a83b',
    });
  }

  /** A finished backgrounded Bash task — its launch marker defeats the fast path. */
  const BASH_DONE = [
    toolUse('toolu_b', 'Bash', { command: 'npm test', description: 'Run the suite', run_in_background: true }),
    toolResult('toolu_b', BASH_BG_TEXT),
    notification('b68oycrr6'),
  ];
  const AGENT_DONE = [...AGENT_START, notification('a75d674f7108dd6c8')];
  const NAMED_DONE = [
    toolUse('toolu_n', 'Agent', { subagent_type: 'devops:qax', name: 'checker', run_in_background: true }),
    toolResult('toolu_n', AGENT_LAUNCH_TEXT),
    notification('a75d674f7108dd6c8'),
  ];
  /** A result shape this module does not know — only the address is left. */
  const UNKNOWN_REPLY = 'Delivered.';

  test('a send to a peer session opens nothing', () => {
    for (const to of [PEER, PEER_PIPE]) {
      expect(scanOpenTasks([...BASH_DONE, ...send('toolu_s', to, peerSent(to))].join('\n'))).toEqual([]);
    }
  });

  test('beside a peer send, a resumed agent is the only thing open until it notifies', () => {
    const lines = [
      ...BASH_DONE,
      ...AGENT_DONE,
      ...send('toolu_p', PEER, peerSent(PEER)),
      ...send('toolu_s', 'a75d674f7108dd6c8', SEND_RESUMED),
    ];
    expect(scanOpenTasks(lines.join('\n')))
      .toEqual([{ id: 'a75d674f7108dd6c8', kind: 'agent', name: 'devops:builder' }]);
    expect(scanOpenTasks([...lines, notification('a75d674f7108dd6c8')].join('\n'))).toEqual([]);
  });

  test('a message queued for a still-running agent keeps it open until it notifies', () => {
    const lines = [...AGENT_START, ...send('toolu_s', 'a75d674f7108dd6c8', SEND_QUEUED)];
    expect(scanOpenTasks(lines.join('\n')).map(o => o.id)).toEqual(['a75d674f7108dd6c8']);
    expect(scanOpenTasks([...lines, notification('a75d674f7108dd6c8')].join('\n'))).toEqual([]);
  });

  test('a resumed agent that stops before the send result is written stays closed', () => {
    // Whatever arrives while a call runs lands before that call's result.
    const open = scanOpenTasks([
      ...AGENT_DONE,
      toolUse('toolu_s', 'SendMessage', { to: 'a75d674f7108dd6c8', message: 'keep going' }),
      notification('a75d674f7108dd6c8'),
      toolResult('toolu_s', SEND_RESUMED),
    ].join('\n'));
    expect(open).toEqual([]);
  });

  test('a failed send re-opens nothing', () => {
    const open = scanOpenTasks([
      ...AGENT_DONE,
      toolUse('toolu_s', 'SendMessage', { to: 'a75d674f7108dd6c8', message: 'keep going' }),
      toolError('toolu_s', SEND_FAILED),
    ].join('\n'));
    expect(open).toEqual([]);
  });

  test('an agent addressed by name re-opens under its agentId, so its notification closes it', () => {
    const byName = SEND_RESUMED.replace('"name":"a75d674f7108dd6c8"', '"name":"checker"');
    const lines = [...NAMED_DONE, ...send('toolu_s', 'checker', byName)];
    expect(scanOpenTasks(lines.join('\n')))
      .toEqual([{ id: 'a75d674f7108dd6c8', kind: 'agent', name: 'devops:qax' }]);
    expect(scanOpenTasks([...lines, notification('a75d674f7108dd6c8')].join('\n'))).toEqual([]);
  });

  test('an agent launched in the foreground is tracked once a send resumes it', () => {
    // A foreground run writes no launch marker — the resume marker alone must
    // get past the fast path, and the id comes from the result, not `known`.
    const foreground =
      'The suite passes; no state is persisted outside the repo.\n' +
      "agentId: a75d674f7108dd6c8 (use SendMessage with to: 'a75d674f7108dd6c8', summary: " +
      "'<5-10 word recap>' to continue this agent)\n<usage>subagent_tokens: 61279</usage>";
    const open = scanOpenTasks([
      toolUse('toolu_f', 'Agent', { subagent_type: 'devops:qax', description: 'Check the suite' }),
      toolResult('toolu_f', foreground),
      ...send('toolu_s', 'a75d674f7108dd6c8', SEND_RESUMED),
    ].join('\n'));
    expect(open).toEqual([{ id: 'a75d674f7108dd6c8', kind: 'agent', name: 'agent' }]);
  });

  test('an unknown result shape falls back to the address — an agent this transcript launched only', () => {
    expect(scanOpenTasks([...AGENT_DONE, ...send('toolu_s', 'a75d674f7108dd6c8', UNKNOWN_REPLY)].join('\n')))
      .toEqual([{ id: 'a75d674f7108dd6c8', kind: 'agent', name: 'devops:builder' }]);
    for (const to of ['main', PEER, 'a0000000000000000']) {
      expect(scanOpenTasks([...AGENT_DONE, ...send('toolu_s', to, UNKNOWN_REPLY)].join('\n'))).toEqual([]);
    }
  });

  test('the fallback maps a launch name to its agentId, with or without a ListAgents ref', () => {
    for (const to of ['checker', 'checker [3fa9c1]']) {
      expect(scanOpenTasks([...NAMED_DONE, ...send('toolu_s', to, UNKNOWN_REPLY)].join('\n')))
        .toEqual([{ id: 'a75d674f7108dd6c8', kind: 'agent', name: 'devops:qax' }]);
    }
  });

  test('a quoted send result is not a resume', () => {
    for (const tool of ['Grep', 'Read', 'Bash']) {
      const open = scanOpenTasks([
        toolUse('toolu_q', tool, { pattern: 'resumedAgentId' }),
        toolResult('toolu_q', SEND_RESUMED),
      ].join('\n'));
      expect(open).toEqual([]);
    }
  });
});

/**
 * A task ended with TaskStop gets no task-notification — the TaskStop result is
 * the only record. Found in a real ship session: a throwaway static server was
 * stopped with TaskStop, nothing listened on its port afterwards, and ten
 * minutes later the Stop guard still blocked the card as "STILL RUNNING".
 */
describe('scanOpenTasks — a TaskStop result ends the task', () => {
  /** The result TaskStop returns — plain-string content, as in real transcripts. */
  function stopped(taskId, command = 'npx http-server dist -p 4288') {
    return JSON.stringify({
      message: `Successfully stopped task: ${taskId} (${command})`,
      task_id: taskId,
      task_type: 'local_bash',
      command,
    });
  }

  /** A TaskStop call plus the result the harness wrote for it. */
  function taskStop(toolUseId, taskId, result = stopped(taskId)) {
    return [
      toolUse(toolUseId, 'TaskStop', { task_id: taskId }),
      JSON.stringify({
        type: 'user',
        message: { role: 'user', content: [{ tool_use_id: toolUseId, type: 'tool_result', content: result }] },
      }),
    ];
  }

  /** A backgrounded Bash launch with its task id swapped in. */
  function serve(toolUseId, taskId, description) {
    return [
      toolUse(toolUseId, 'Bash', { command: 'npx http-server dist -p 4288', description, run_in_background: true }),
      toolResult(toolUseId, BASH_BG_TEXT.replaceAll('b68oycrr6', taskId)),
    ];
  }

  const SERVER = serve('toolu_l', 'b0fag5evq', "Serve this branch's build on port 4288");

  test('a launch followed by a TaskStop result closes the task', () => {
    expect(scanOpenTasks(SERVER.join('\n')))
      .toEqual([{ id: 'b0fag5evq', kind: 'task', name: "Serve this branch's build on port 4288" }]);
    expect(scanOpenTasks([...SERVER, ...taskStop('toolu_x', 'b0fag5evq')].join('\n'))).toEqual([]);
  });

  test('closes only the task it names', () => {
    const open = scanOpenTasks([
      ...AGENT_START,
      ...SERVER,
      ...taskStop('toolu_x', 'b0fag5evq'),
    ].join('\n'));
    expect(open).toEqual([{ id: 'a75d674f7108dd6c8', kind: 'agent', name: 'devops:builder' }]);
  });

  test('a TaskStop result quoted inside another tool\'s output does not close the task', () => {
    const report = stopped('b0fag5evq');
    const quotes = [
      ['Grep', 'transcript.jsonl:594:' + report],
      ['Read', '594\t' + report],
      ['Bash', report],
      ['Bash', 'Shell cwd was reset\n' + report],
      ['PowerShell', report],
    ];
    for (const [tool, text] of quotes) {
      const open = scanOpenTasks([
        ...SERVER,
        toolUse('toolu_q', tool, { pattern: 'Successfully stopped task' }),
        toolResult('toolu_q', text),
      ].join('\n'));
      expect(open.map(o => o.id)).toEqual(['b0fag5evq']);
    }
  });

  test('an assistant message quoting a TaskStop result does not close the task', () => {
    const quoted = JSON.stringify({
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'text', text: stopped('b0fag5evq') }] },
    });
    expect(scanOpenTasks([...SERVER, quoted].join('\n')).map(o => o.id)).toEqual(['b0fag5evq']);
  });

  test('a task stopped, then relaunched under a new id, stays open only for the new id', () => {
    const lines = [
      ...SERVER,
      ...taskStop('toolu_x', 'b0fag5evq'),
      ...serve('toolu_r', 'b7k2m9qzt', "Serve this branch's build on port 4288"),
    ];
    expect(scanOpenTasks(lines.join('\n')))
      .toEqual([{ id: 'b7k2m9qzt', kind: 'task', name: "Serve this branch's build on port 4288" }]);
    // The new run ends the ordinary way — its notification closes it.
    expect(scanOpenTasks([...lines, notification('b7k2m9qzt')].join('\n'))).toEqual([]);
  });

  test('a failed TaskStop stops nothing', () => {
    for (const error of [
      '<tool_use_error>No task found with ID: b0fag5evq</tool_use_error>',
      '<tool_use_error>Task b0fag5evq is not running (status: completed)</tool_use_error>',
    ]) {
      const open = scanOpenTasks([
        ...SERVER,
        toolUse('toolu_x', 'TaskStop', { task_id: 'b0fag5evq' }),
        toolError('toolu_x', error),
      ].join('\n'));
      expect(open.map(o => o.id)).toEqual(['b0fag5evq']);
    }
  });

  test('without task_id the id comes from the report sentence', () => {
    const noField = JSON.stringify({ message: "Successfully stopped task: b0fag5evq (npx http-server dist -p 4288)" });
    for (const result of [noField, 'Successfully stopped task: b0fag5evq (npx http-server dist -p 4288)']) {
      expect(scanOpenTasks([...SERVER, ...taskStop('toolu_x', 'b0fag5evq', result)].join('\n'))).toEqual([]);
    }
  });

  test('a TaskStop result that is not the success report closes nothing', () => {
    const notASuccess = JSON.stringify({ message: 'Stopping task b0fag5evq failed', task_id: 'b0fag5evq' });
    const open = scanOpenTasks([...SERVER, ...taskStop('toolu_x', 'b0fag5evq', notASuccess)].join('\n'));
    expect(open.map(o => o.id)).toEqual(['b0fag5evq']);
  });

  test('a stopped agent is closed too, and a later resume re-opens it', () => {
    const agentStopped = JSON.stringify({
      message: 'Successfully stopped task: a75d674f7108dd6c8 (Review the diff)',
      task_id: 'a75d674f7108dd6c8',
      task_type: 'local_agent',
      command: 'Review the diff',
    });
    const lines = [...AGENT_START, ...taskStop('toolu_x', 'a75d674f7108dd6c8', agentStopped)];
    expect(scanOpenTasks(lines.join('\n'))).toEqual([]);
    expect(scanOpenTasks([...lines, ...send('toolu_s', 'a75d674f7108dd6c8', SEND_RESUMED)].join('\n')))
      .toEqual([{ id: 'a75d674f7108dd6c8', kind: 'agent', name: 'devops:builder' }]);
  });
});

/**
 * A FOREGROUND Bash/PowerShell call that outlives its timeout is moved to the
 * background by the harness and from then on runs like any background task —
 * but its only launch record is the timeout sentence. Found in the local
 * transcripts: 40 of the 64 successful TaskStop calls whose id no launch marker
 * named had stopped such a command, so Gate 5 never saw it running and a card
 * could read "all done" while it still was.
 */
describe('scanOpenTasks — a command moved to the background at its timeout', () => {
  /** A foreground call (no run_in_background) plus the result it got at its timeout. */
  function moved(toolUseId, tool = 'Bash', text = AUTO_BG_TEXT, input = {}) {
    return [
      toolUse(toolUseId, tool, { command: 'npm run build', description: 'Build the bundle', ...input }),
      toolResult(toolUseId, text),
    ];
  }

  /** TaskStop's success report — plain-string content, as in real transcripts. */
  function taskStop(toolUseId, taskId) {
    const result = JSON.stringify({
      message: `Successfully stopped task: ${taskId} (npm run build)`,
      task_id: taskId,
      task_type: 'local_bash',
      command: 'npm run build',
    });
    return [
      toolUse(toolUseId, 'TaskStop', { task_id: taskId }),
      JSON.stringify({
        type: 'user',
        message: { role: 'user', content: [{ tool_use_id: toolUseId, type: 'tool_result', content: result }] },
      }),
    ];
  }

  const MOVED = moved('toolu_m');

  test('the timeout result opens the task, labelled by its description', () => {
    expect(scanOpenTasks(MOVED.join('\n')))
      .toEqual([{ id: 'bad36w5pu', kind: 'task', name: 'Build the bundle' }]);
  });

  test('its marker alone gets past the fast path', () => {
    const slice = MOVED.join('\n');
    for (const other of [AGENT_LAUNCH_MARKER, BASH_LAUNCH_MARKER, WORKFLOW_LAUNCH_MARKER, 'resumedAgentId']) {
      expect(slice).not.toContain(other);
    }
    expect(scanOpenTasks(slice).map(o => o.id)).toEqual(['bad36w5pu']);
  });

  test('any timeout, from PowerShell as from Bash', () => {
    for (const [tool, timeout] of [['Bash', '60s'], ['Bash', '600s'], ['PowerShell', '300s']]) {
      const text = AUTO_BG_TEXT.replace('120s', timeout);
      expect(scanOpenTasks(moved('toolu_m', tool, text).join('\n')).map(o => o.id)).toEqual(['bad36w5pu']);
    }
  });

  test('its task-notification closes it', () => {
    expect(scanOpenTasks([...MOVED, notification('bad36w5pu')].join('\n'))).toEqual([]);
  });

  test('a TaskStop result closes it', () => {
    expect(scanOpenTasks([...MOVED, ...taskStop('toolu_x', 'bad36w5pu')].join('\n'))).toEqual([]);
  });

  test('a Bash stdout that quotes the sentence mid-output opens nothing', () => {
    // A grep over transcripts prints the sentence behind a path and line number.
    const quoted = 'C:\\Users\\x\\.claude\\projects\\p\\s.jsonl:143:' + AUTO_BG_TEXT +
      '\nShell cwd was reset to C:\\repo';
    for (const tool of ['Bash', 'PowerShell']) {
      expect(scanOpenTasks(moved('toolu_q', tool, quoted).join('\n'))).toEqual([]);
    }
  });

  test('the sentence from a tool that cannot launch a task opens nothing', () => {
    for (const tool of ['Read', 'Grep', 'Edit']) {
      expect(scanOpenTasks(moved('toolu_q', tool).join('\n'))).toEqual([]);
    }
  });

  test('a timeout sentence that was not a move to the background opens nothing', () => {
    const killed = 'Command did not complete within its 120s timeout and was killed.';
    expect(scanOpenTasks(moved('toolu_k', 'Bash', killed).join('\n'))).toEqual([]);
  });

  test('concept bridge plumbing moved at its timeout is still not work', () => {
    const open = scanOpenTasks(moved('toolu_s', 'Bash', AUTO_BG_TEXT, {
      command: 'python "$PLUGIN_ROOT/scripts/concept-server.py" 8840 "C:/repo"',
      description: 'Start the concept bridge server on port 8840',
    }).join('\n'));
    expect(open).toEqual([]);
  });

  test('a task whose end was written before its launch result stays closed', () => {
    // A command that finishes as it is moved gets its notification enqueued
    // between the call and the result — 27 of the 859 moved commands locally.
    // The same can happen to a task launched with run_in_background.
    const launches = [
      ['bad36w5pu', AUTO_BG_TEXT],
      ['b68oycrr6', BASH_BG_TEXT],
    ];
    for (const [id, text] of launches) {
      const open = scanOpenTasks([
        toolUse('toolu_r', 'Bash', { command: 'npm run build', description: 'Build the bundle' }),
        notification(id),
        toolResult('toolu_r', text),
      ].join('\n'));
      expect(open).toEqual([]);
    }
  });

  test('a later task under a new id is tracked on its own', () => {
    const lines = [
      ...MOVED,
      notification('bad36w5pu'),
      ...moved('toolu_n', 'Bash', AUTO_BG_TEXT.replaceAll('bad36w5pu', 'b0next12a')),
    ];
    expect(scanOpenTasks(lines.join('\n')))
      .toEqual([{ id: 'b0next12a', kind: 'task', name: 'Build the bundle' }]);
  });
});

/** What PostToolUse sees of a Bash/PowerShell call: the structured result, not the text. */
describe('responseTaskId', () => {
  test('reads backgroundTaskId from the structured result of either shape', () => {
    const movedResult = {
      stdout: '', stderr: '', interrupted: false, isImage: false, noOutputExpected: false,
      backgroundTaskId: 'bad36w5pu', timedOutAfterMs: 120000,
      backgroundCwdHint: 'Session cwd remains C:\\repo; directory changes made by the backgrounded ' +
        'command do not apply to subsequent commands.',
    };
    expect(responseTaskId(movedResult)).toBe('bad36w5pu');
    expect(responseTaskId({ stdout: '', stderr: '', interrupted: false, isImage: false, backgroundTaskId: 'b68oycrr6' }))
      .toBe('b68oycrr6');
  });

  test('a foreground result names no task, even one that prints the sentence', () => {
    expect(responseTaskId({ stdout: AUTO_BG_TEXT, stderr: '', interrupted: false, isImage: false })).toBe('');
    expect(responseTaskId({ stdout: 'ok', stderr: '', interrupted: false, isImage: false })).toBe('');
    expect(responseTaskId({ backgroundTaskId: 'not an id' })).toBe('');
    expect(responseTaskId(undefined)).toBe('');
  });

  test('a plain-string response is read like a transcript result', () => {
    expect(responseTaskId(AUTO_BG_TEXT)).toBe('bad36w5pu');
    expect(responseTaskId(BASH_BG_TEXT)).toBe('b68oycrr6');
    expect(responseTaskId('s.jsonl:143:' + AUTO_BG_TEXT)).toBe('');
  });
});

/**
 * Every launch as PostToolUse sees it: the structured result, shapes copied from
 * a live hook payload (2026-09-25) and the recorded toolUseResult of all 959
 * agent and 63 workflow launches in the local transcripts.
 */
describe('responseLaunch', () => {
  const ASYNC_AGENT = {
    isAsync: true, status: 'async_launched', agentId: 'a3a8dbef8ee890dbf', description: 'Probe',
    resolvedModel: 'claude-haiku-4-5-20251001', prompt: 'Reply OK.', outputFile: 'C:\\Temp\\x.output', canReadOutputFile: true,
  };
  const WORKFLOW = {
    status: 'async_launched', taskId: 'wb74fu8mr', taskType: 'local_workflow', workflowName: 'verify-spec',
    runId: 'wf_690f6b46-9b3', summary: 'Verify the spec', transcriptDir: 'C:\\x',
  };
  const BG_BASH = { stdout: '', stderr: '', interrupted: false, isImage: false, noOutputExpected: false, backgroundTaskId: 'bb3oqentv' };

  test('reads each structured launch shape from the tool that makes it', () => {
    expect(responseLaunch('Agent', ASYNC_AGENT)).toEqual({ kind: 'agent' });
    expect(responseLaunch('Workflow', WORKFLOW)).toEqual({ kind: 'workflow', name: 'verify-spec' });
    expect(responseLaunch('Bash', BG_BASH)).toEqual({ kind: 'task' });
    expect(responseLaunch('PowerShell', { ...BG_BASH, timedOutAfterMs: 120000 })).toEqual({ kind: 'task' });
  });

  test('a finished call is no launch', () => {
    expect(responseLaunch('Agent', { status: 'completed', agentId: 'a3a8dbef8ee890dbf', content: [] })).toBeNull();
    expect(responseLaunch('Agent', { ...ASYNC_AGENT, isAsync: false })).toBeNull();
    expect(responseLaunch('Bash', { stdout: 'ok', stderr: '', interrupted: false, isImage: false })).toBeNull();
    expect(responseLaunch('Read', undefined)).toBeNull();
  });

  test('a shape from a tool that cannot launch that kind is no launch', () => {
    expect(responseLaunch('Bash', ASYNC_AGENT)).toBeNull();
    expect(responseLaunch('Agent', WORKFLOW)).toBeNull();
    expect(responseLaunch('Read', BG_BASH)).toBeNull();
    expect(responseLaunch(undefined, ASYNC_AGENT)).toBeNull();
  });

  test('a plain-string response needs the announcement at position 0', () => {
    expect(responseLaunch('Agent', AGENT_LAUNCH_TEXT)).toEqual({ kind: 'agent' });
    expect(responseLaunch('Workflow', WORKFLOW_LAUNCH_TEXT)).toEqual({ kind: 'workflow' });
    expect(responseLaunch('Bash', AUTO_BG_TEXT)).toEqual({ kind: 'task' });
    expect(responseLaunch('Agent', 'Summary of the run:\n' + AGENT_LAUNCH_TEXT)).toBeNull();
    expect(responseLaunch('Read', AGENT_LAUNCH_TEXT)).toBeNull();
  });
});

describe('openTaskNames', () => {
  test('returns names only — never the internal id', () => {
    const names = openTaskNames(scanOpenTasks(AGENT_START.join('\n')));
    expect(names).toEqual(['devops:builder']);
    expect(names.join(' ')).not.toContain('a75d674f7108dd6c8');
  });

  test('deduplicates repeated names and preserves order', () => {
    expect(openTaskNames([
      { name: 'devops:qax' }, { name: 'devops:builder' }, { name: 'devops:qax' },
    ])).toEqual(['devops:qax', 'devops:builder']);
  });

  test('skips unnamed entries and tolerates no input', () => {
    expect(openTaskNames([{ name: '' }, null])).toEqual([]);
    expect(openTaskNames(undefined)).toEqual([]);
  });
});

describe('labelFor', () => {
  test('prefers subagent_type, then description', () => {
    expect(labelFor({ subagent_type: 'devops:qax', description: 'x' }, 'agent')).toBe('devops:qax');
    expect(labelFor({ description: 'Review the diff' }, 'agent')).toBe('Review the diff');
    expect(labelFor({}, 'agent')).toBe('agent');
  });

  test('truncates a long command used as a task label', () => {
    const label = labelFor({ command: 'x'.repeat(80) }, 'task');
    expect(label.endsWith('…')).toBe(true);
    expect(label.length).toBe(41);
  });

  test('collapses whitespace in a multi-line command', () => {
    expect(labelFor({ command: 'npm  run\n  build' }, 'task')).toBe('npm run build');
  });
});

/**
 * Workflow launches, and the two directions in which QUOTED text must not be
 * mistaken for an event. Strings below are copied from real transcripts.
 */
const WORKFLOW_LAUNCH_TEXT =
  'Workflow launched in background. Task ID: w5rketv6j\n' +
  'Summary: Research how a quest binds to the island it was started on\n' +
  'Transcript dir: C:\\Users\\x\\.claude\\projects\\p\\s\\subagents\\workflows\\wf_c6511141-adc\n' +
  'Script file: C:\\Users\\x\\.claude\\projects\\p\\s\\workflows\\scripts\\quest-island-scope-wf_c6511141-adc.js';

const WF_SCRIPT =
  "export const meta = {\n  name: 'quest-island-scope',\n" +
  "  description: 'Research the quest/island binding',\n};\n" +
  "const DIMENSIONS = [{ name: 'not-the-workflow-name' }];\n";

describe('scanOpenTasks — workflows', () => {
  test('reports a launched workflow as open, named from its meta literal', () => {
    const open = scanOpenTasks([
      toolUse('toolu_w', 'Workflow', { script: WF_SCRIPT }),
      toolResult('toolu_w', WORKFLOW_LAUNCH_TEXT),
    ].join('\n'));
    expect(open).toEqual([{ id: 'w5rketv6j', kind: 'workflow', name: 'quest-island-scope' }]);
  });

  test('prefers meta.name over an agent label defined earlier in the script', () => {
    const script = "const AGENTS = [{ name: 'reviewer' }];\n" + WF_SCRIPT;
    const open = scanOpenTasks([
      toolUse('toolu_w', 'Workflow', { script }),
      toolResult('toolu_w', WORKFLOW_LAUNCH_TEXT),
    ].join('\n'));
    expect(open[0].name).toBe('quest-island-scope');
  });

  test('accepts double and backtick quotes in the meta literal', () => {
    for (const q of ['"', '`']) {
      const script = 'export const meta = {\n  name: ' + q + 'harden-pass' + q + ',\n};';
      const open = scanOpenTasks([
        toolUse('toolu_w', 'Workflow', { script }),
        toolResult('toolu_w', WORKFLOW_LAUNCH_TEXT),
      ].join('\n'));
      expect(open[0].name).toBe('harden-pass');
    }
  });

  test('falls back to the script path, stripped of extension and run id', () => {
    const open = scanOpenTasks([
      toolUse('toolu_w', 'Workflow', {
        scriptPath: 'C:\\Users\\x\\.claude\\projects\\p\\workflows\\scripts\\quest-island-scope-wf_c6511141-adc.js',
      }),
      toolResult('toolu_w', WORKFLOW_LAUNCH_TEXT),
    ].join('\n'));
    expect(open[0].name).toBe('quest-island-scope');
  });

  test('falls back to a saved workflow name, then to the Summary line', () => {
    const saved = scanOpenTasks([
      toolUse('toolu_w', 'Workflow', { name: 'code-review' }),
      toolResult('toolu_w', WORKFLOW_LAUNCH_TEXT),
    ].join('\n'));
    expect(saved[0].name).toBe('code-review');

    const summary = scanOpenTasks([
      toolUse('toolu_w', 'Workflow', {}),
      toolResult('toolu_w', WORKFLOW_LAUNCH_TEXT),
    ].join('\n'));
    expect(summary[0].name)
      .toBe('Research how a quest binds to the island it was');
  });

  test('a notification with the launch task id closes the workflow', () => {
    for (const status of ['completed', 'failed', 'stopped']) {
      const open = scanOpenTasks([
        toolUse('toolu_w', 'Workflow', { script: WF_SCRIPT }),
        toolResult('toolu_w', WORKFLOW_LAUNCH_TEXT),
        notification('w5rketv6j', status),
      ].join('\n'));
      expect(open).toEqual([]);
    }
  });

  test('workflows, agents and tasks are reported side by side', () => {
    const open = scanOpenTasks([
      ...AGENT_START,
      toolUse('toolu_w', 'Workflow', { script: WF_SCRIPT }),
      toolResult('toolu_w', WORKFLOW_LAUNCH_TEXT),
    ].join('\n'));
    expect(open.map(o => o.kind)).toEqual(['agent', 'workflow']);
  });
});

describe('scanOpenTasks — quoted text is not an event', () => {
  test('a Grep result quoting the workflow marker opens nothing', () => {
    const open = scanOpenTasks([
      toolUse('toolu_g', 'Grep', { pattern: 'Workflow launched' }),
      toolResult('toolu_g', WORKFLOW_LAUNCH_TEXT),
    ].join('\n'));
    expect(open).toEqual([]);
  });

  test('a Read result quoting the agent marker opens nothing', () => {
    const open = scanOpenTasks([
      toolUse('toolu_r', 'Read', { file_path: 'pending-tasks.test.js' }),
      toolResult('toolu_r', AGENT_LAUNCH_TEXT),
    ].join('\n'));
    expect(open).toEqual([]);
  });

  test('a tool_result quoting a notification does NOT close running work', () => {
    const quoted = JSON.stringify({
      type: 'user',
      message: {
        role: 'user',
        content: [{
          type: 'tool_result',
          tool_use_id: 'toolu_g',
          content: '<task-notification>\n<task-id>a75d674f7108dd6c8</task-id>\n</task-notification>',
        }],
      },
    });
    const open = scanOpenTasks([...AGENT_START, quoted].join('\n'));
    expect(open.length).toBe(1);
  });

  test('an assistant message quoting a notification does NOT close running work', () => {
    const quoted = JSON.stringify({
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [{
          type: 'text',
          text: 'It reported <task-notification>\n<task-id>a75d674f7108dd6c8</task-id>\n</task-notification>',
        }],
      },
    });
    expect(scanOpenTasks([...AGENT_START, quoted].join('\n')).length).toBe(1);
  });

  test('the real orphan-summary notification closes every id it names', () => {
    const orphan = JSON.stringify({
      type: 'queue-operation',
      operation: 'enqueue',
      content:
        '<task-notification>\n<task-id>a75d674f7108dd6c8</task-id>' +
        '<task-id>w5rketv6j</task-id><task-id>__orphan_summary__:shell</task-id>' +
        '\n<status>stopped</status>\n</task-notification>',
    });
    const open = scanOpenTasks([
      ...AGENT_START,
      toolUse('toolu_w', 'Workflow', { script: WF_SCRIPT }),
      toolResult('toolu_w', WORKFLOW_LAUNCH_TEXT),
      orphan,
    ].join('\n'));
    expect(open).toEqual([]);
  });
});

describe('labelFor — sanitization', () => {
  test('strips what would break a code span, a hook reason or a JSON example', () => {
    const raw = 'a' + String.fromCharCode(96) + 'b"c|d<e>f\ng\\h';
    expect(labelFor({ subagent_type: raw }, 'agent')).toBe('abcdef gh');
  });

  test('clamps an overlong workflow name', () => {
    const script = "export const meta = {\n  name: '" + 'w'.repeat(120) + "',\n};";
    expect(labelFor({ script }, 'workflow').length).toBeLessThanOrEqual(48);
  });

  test('never returns an empty label', () => {
    expect(labelFor({}, 'workflow')).toBe('workflow');
    expect(labelFor({}, 'agent')).toBe('agent');
    expect(labelFor({}, 'task')).toMatch(/background command/);
  });
});

/**
 * The two guards a synthetic fixture cannot motivate — both were found by
 * running the scanner over a real session transcript, where routine work
 * (a `sed` of this very test file, a node script printing a launch line) had
 * opened phantom items that no notification could ever close.
 */
describe('scanOpenTasks — Bash output is not a launch announcement', () => {
  /** stdout of a command that printed the fixture above, not a real launch. */
  function bashStdout(body) {
    return 'const AGENT_LAUNCH_TEXT =\n' + body + '\nShell cwd was reset to C:\\repo';
  }

  test('a Bash result quoting the AGENT marker opens nothing', () => {
    const open = scanOpenTasks([
      toolUse('toolu_b', 'Bash', { description: 'Read pending-tasks test helpers' }),
      toolResult('toolu_b', bashStdout(AGENT_LAUNCH_TEXT)),
    ].join('\n'));
    expect(open).toEqual([]);
  });

  test('a Bash result quoting the WORKFLOW marker opens nothing', () => {
    const open = scanOpenTasks([
      toolUse('toolu_b', 'Bash', { description: 'Scan transcripts for workflow launches' }),
      toolResult('toolu_b', bashStdout(WORKFLOW_LAUNCH_TEXT)),
    ].join('\n'));
    expect(open).toEqual([]);
  });

  test('a Bash result quoting the BASH marker mid-output opens nothing', () => {
    // Only the launcher binding would let this through: Bash may announce its
    // own task, so the marker's POSITION is what separates event from quote.
    const open = scanOpenTasks([
      toolUse('toolu_b', 'Bash', { description: 'Print the test fixture' }),
      toolResult('toolu_b', bashStdout(BASH_BG_TEXT)),
    ].join('\n'));
    expect(open).toEqual([]);
  });

  test('a real backgrounded Bash task — marker first — is still reported', () => {
    const open = scanOpenTasks([
      toolUse('toolu_b', 'Bash', { description: 'Baseline test run' }),
      toolResult('toolu_b', BASH_BG_TEXT),
    ].join('\n'));
    expect(open).toEqual([{ id: 'b68oycrr6', kind: 'task', name: 'Baseline test run' }]);
  });

  test('an Agent launch reported by a non-launching tool opens nothing', () => {
    const open = scanOpenTasks([
      toolUse('toolu_e', 'Edit', { file_path: 'pending-tasks.test.js' }),
      toolResult('toolu_e', AGENT_LAUNCH_TEXT),
    ].join('\n'));
    expect(open).toEqual([]);
  });
});

describe('scanOpenTasks — concept bridge infrastructure is not work', () => {
  const SERVER_CMD =
    'PLUGIN_ROOT=$(ls -d ~/.claude/plugins/cache/dotclaude/devops/*/scripts/concept-server.py | sort -V | tail -1); ' +
    'python "$PLUGIN_ROOT" 8840 "C:/repo" --html "docs/concepts/2026-09-06-eve.html"';
  const PULSER_CMD =
    'node "$(ls -d ~/.claude/plugins/cache/dotclaude/devops/*/scripts/concept-watch.js | sort -V | tail -1)" ' +
    '--mode pulse --port 8840 --state "C:/repo/.claude/concept-active.json"';
  const WAKER_CMD = PULSER_CMD.replace('--mode pulse', '--mode watch');

  function bgLaunch(id, taskId, input) {
    return [
      toolUse(id, 'Bash', input),
      toolResult(id, BASH_BG_TEXT.replace('b68oycrr6', taskId)),
    ];
  }

  test('the bridge server, pulser and waker open nothing', () => {
    const open = scanOpenTasks([
      ...bgLaunch('toolu_s', 'srv1', { command: SERVER_CMD, description: 'Start the concept bridge server on port 8840' }),
      ...bgLaunch('toolu_p', 'pls1', { command: PULSER_CMD, description: 'Launch the keepalive pulser for the concept bridge' }),
      ...bgLaunch('toolu_w', 'wkr1', { command: WAKER_CMD, description: 'Launch the pickup waker' }),
    ].join('\n'));
    expect(open).toEqual([]);
  });

  test('recognized by the script alone when the description says nothing', () => {
    const open = scanOpenTasks(
      bgLaunch('toolu_p', 'pls1', { command: PULSER_CMD, description: 'Background poller' }).join('\n'),
    );
    expect(open).toEqual([]);
  });

  test('recognized by the role alone when the script path is resolved in a variable', () => {
    const open = scanOpenTasks(
      bgLaunch('toolu_s', 'srv1', {
        command: 'python "$SERVER" 8840 "C:/repo" --html "docs/concepts/x.html"',
        description: 'Start the concept bridge server on port 8840',
      }).join('\n'),
    );
    expect(open).toEqual([]);
  });

  test('real work launched alongside the plumbing is still reported', () => {
    const open = scanOpenTasks([
      ...bgLaunch('toolu_s', 'srv1', { command: SERVER_CMD, description: 'Start the concept bridge server' }),
      ...bgLaunch('toolu_w', 'wkr1', { command: WAKER_CMD, description: 'Launch the pickup waker' }),
      ...AGENT_START,
      ...bgLaunch('toolu_t', 'tst1', { command: 'npm test', description: 'Baseline test run' }),
    ].join('\n'));
    expect(open).toEqual([
      { id: 'a75d674f7108dd6c8', kind: 'agent', name: 'devops:builder' },
      { id: 'tst1', kind: 'task', name: 'Baseline test run' },
    ]);
  });

  test('an ordinary task whose command merely mentions a concept page is still work', () => {
    const open = scanOpenTasks(
      bgLaunch('toolu_t', 'tst1', {
        command: 'node scripts/concept-gate.js docs/concepts/x.html',
        description: 'Validate the concept page',
      }).join('\n'),
    );
    expect(open).toEqual([{ id: 'tst1', kind: 'task', name: 'Validate the concept page' }]);
  });
});

describe("scanOpenTasks — a dev server is not pending work (#964)", () => {
  const bg = (id, taskId, input) => [toolUse(id, "Bash", input), toolResult(id, BASH_BG_TEXT.replace("b68oycrr6", taskId))];
  test("ng serve and its ready-line wait open nothing; a real test task still does", () => {
    const open = scanOpenTasks([
      ...bg("toolu_a", "srv1", { command: "ng serve", description: "Start the dev server" }),
      ...bg("toolu_b", "mon1", { command: "until grep -q Local: out.log; do sleep 2; done", description: "Wait for ready" }),
      ...bg("toolu_c", "tst1", { command: "npm test", description: "Run tests" }),
    ].join("\n"));
    expect(open).toEqual([{ id: "tst1", kind: "task", name: "Run tests" }]);
  });
});

describe('isConceptInfra', () => {
  test('matches the three bridge scripts and their role names', () => {
    expect(isConceptInfra({ command: 'python x/concept-server.py 8840 .' })).toBe(true);
    expect(isConceptInfra({ command: 'node x/concept-watch.js --mode pulse' })).toBe(true);
    expect(isConceptInfra({ description: 'Launch the keepalive pulser' })).toBe(true);
    expect(isConceptInfra({ description: 'Re-launch the pickup waker' })).toBe(true);
    expect(isConceptInfra({ description: 'Restart the concept bridge on the same port' })).toBe(true);
  });

  test('the concept-watcher agent is infrastructure in the scan, the payload and by type; other agents are work', () => {
    expect(isConceptInfra({ subagent_type: 'devops:concept-watcher' })).toBe(true);
    expect(isConceptInfra({ subagent_type: 'devops:concept-author' })).toBe(false);
    const launch = (type, id) => [
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: `t-${id}`, name: 'Agent', input: { subagent_type: type, prompt: 'x' } }] } },
      { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `t-${id}`, content: `Async agent launched successfully.\nagentId: ${id} (internal ID)` }] } },
    ].map((l) => JSON.stringify(l)).join('\n');
    const open = scanOpenTasks([launch('devops:concept-watcher', 'a1b2c3d4e5f6a7b8c'), launch('devops:scout', 'a1b2c3d4e5f6a7b8d')].join('\n'));
    expect(open.map((t) => t.id)).toEqual(['a1b2c3d4e5f6a7b8d']);
    const payload = (agent_type) => payloadOpenTasks([{ id: 'a1b2c3d4e5f6a7b8c', type: 'subagent', status: 'running', agent_type }]).length;
    expect([payload('devops:concept-watcher'), payload('devops:scout')]).toEqual([0, 1]);
  });

  test('does not match unrelated work or empty input', () => {
    expect(isConceptInfra({ command: 'npm test', description: 'Run the suite' })).toBe(false);
    expect(isConceptInfra({ command: 'node scripts/concept-drift.js --capture' })).toBe(false);
    expect(isConceptInfra({})).toBe(false);
    expect(isConceptInfra(undefined)).toBe(false);
  });
});

// How a background task ended — the Light gate settles a background test run
// from it. Shapes as the harness writes them (a queue-operation entry, and the
// plain-string user message a resumed session gets).
describe('taskEnds — how a background task ended', () => {
  const notification = (id, status, summary, outputFile) =>
    `<task-notification>\n<task-id>${id}</task-id>\n<tool-use-id>toolu_01W</tool-use-id>\n` +
    (outputFile ? `<output-file>${outputFile}</output-file>\n` : '') +
    `<status>${status}</status>\n<summary>${summary}</summary>\n</task-notification>`;
  const OUT = 'C:\\Users\\x\\AppData\\Local\\Temp\\claude\\p\\s\\tasks\\b6fca8o0j.output';
  const COMPLETED = notification('b6fca8o0j', 'completed', 'Background command "Run the suite" completed (exit code 0)', OUT);

  test('a queue-operation notification: status, summary and the decoded output path', () => {
    const line = JSON.stringify({ type: 'queue-operation', operation: 'enqueue', content: COMPLETED });
    expect(taskEnds(line).get('b6fca8o0j')).toEqual({
      status: 'completed',
      summary: 'Background command "Run the suite" completed (exit code 0)',
      outputFile: OUT,
    });
  });

  test('a plain-string user message counts too; the latest end of an id wins', () => {
    const failed = notification('bzpmyzcyk', 'failed', 'Background command "Serve build" failed with exit code 1', '');
    const stopped = notification('bzpmyzcyk', 'stopped', "Background shell command didn't finish before the previous session ended", '');
    const lines = [
      JSON.stringify({ type: 'user', message: { role: 'user', content: failed } }),
      JSON.stringify({ type: 'user', message: { role: 'user', content: stopped } }),
    ].join('\n');
    expect(taskEnds(lines).get('bzpmyzcyk').status).toBe('stopped');
  });

  test('a block naming several ids ends each of them', () => {
    const orphan = JSON.stringify({
      type: 'queue-operation', operation: 'enqueue',
      content: '<task-notification>\n<task-id>b1aaaaaaa</task-id><task-id>b2bbbbbbb</task-id>' +
        '<task-id>__orphan_summary__:shell</task-id>\n<status>stopped</status>\n</task-notification>',
    });
    const ends = taskEnds(orphan);
    expect([...ends.keys()]).toEqual(['b1aaaaaaa', 'b2bbbbbbb']);
  });

  test('a quoted notification — in a tool_result or an assistant message — is no end', () => {
    const inResult = JSON.stringify({
      type: 'user',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_g', content: COMPLETED }] },
    });
    const inAssistant = JSON.stringify({
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'text', text: `It said ${COMPLETED}` }] },
    });
    expect(taskEnds([inResult, inAssistant].join('\n')).size).toBe(0);
  });

  test('no notification, or no transcript → no ends', () => {
    expect(taskEnds(toolResult('toolu_b', BASH_BG_TEXT)).size).toBe(0);
    expect(taskEnds('').size).toBe(0);
    expect(taskEnds(undefined).size).toBe(0);
  });
});

describe('scanOpenTasksInFile — a launch older than the tail slice', () => {
  const TAIL = 4096;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pending-tasks-'));
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  const filler = Array.from({ length: 200 }, (_, i) =>
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'filler line ' + i + ' ' + 'x'.repeat(100) }] } }));
  const write = (name, lines) => {
    const f = path.join(dir, name);
    fs.writeFileSync(f, lines.join('\n') + '\n');
    return f;
  };

  test('is open while running, closed after its notification', () => {
    const running = write('running.jsonl', [...AGENT_START, ...filler]);
    expect(fs.statSync(running).size).toBeGreaterThan(TAIL * 2);
    // The tail alone cannot see the launch ...
    expect(scanOpenTasks(fs.readFileSync(running, 'utf8').slice(-TAIL))).toEqual([]);
    // ... the file scan does.
    expect(scanOpenTasksInFile(running, TAIL))
      .toEqual([{ id: 'a75d674f7108dd6c8', kind: 'agent', name: 'devops:builder' }]);

    const done = write('done.jsonl', [...AGENT_START, ...filler, notification('a75d674f7108dd6c8')]);
    expect(scanOpenTasksInFile(done, TAIL)).toEqual([]);
  });

  test('small files, missing files and empty paths', () => {
    expect(scanOpenTasksInFile(write('small.jsonl', AGENT_START), 1 << 20).map(t => t.id)).toEqual(['a75d674f7108dd6c8']);
    expect(scanOpenTasksInFile(path.join(dir, 'nope.jsonl'), TAIL)).toEqual([]);
    expect(scanOpenTasksInFile('', TAIL)).toEqual([]);
  });
});

describe('#807 — only live, model-started work counts, and it is always named', () => {
  const bash = (id, taskId, input) => [
    toolUse(id, 'Bash', { run_in_background: true, ...input }),
    toolResult(id, BASH_BG_TEXT.replaceAll('b68oycrr6', taskId)),
  ];

  test.each(['completed', 'failed', 'killed'])('a %s notification ends the task', (status) => {
    const t = bash('toolu_n', 'bn1', { command: 'npm test', description: 'Run the suite' });
    expect(scanOpenTasks(t.join('\n'))).toHaveLength(1);
    expect(scanOpenTasks([...t, notification('bn1', status)].join('\n'))).toEqual([]);
  });

  test('a task without description or command is named, never a bare "task"', () => {
    const [open] = scanOpenTasks(bash('toolu_u', 'bu1', {}).join('\n'));
    expect(open.name).not.toBe('task');
    expect(open.name).toMatch(/background command/);
  });

  test('a task is named by its command when it has no description', () => {
    const [open] = scanOpenTasks(bash('toolu_c', 'bc1', { command: 'npm run build' }).join('\n'));
    expect(open.name).toBe('npm run build');
  });

  test('withoutOwnShipAgent drops the ship agent only on a ship card', () => {
    const names = ['devops:do-ship', 'devops:research'];
    expect(withoutOwnShipAgent(names, 'ship-successful')).toEqual(['devops:research']);
    expect(withoutOwnShipAgent(names, 'ready')).toEqual(names);
  });

  test('withoutOwnShipAgent matches the exact delegated ship only', () => {
    expect(withoutOwnShipAgent(['do-ship', 'Ship im Subagenten', 'x --delegated'], 'ship-successful')).toEqual([]);
    const keep = ['ship the fix', 'ship-watcher', 'Deploy and ship tests'];
    expect(withoutOwnShipAgent(keep, 'ship-successful')).toEqual(keep);
  });
});

describe('isDevServer (#964)', () => {
  test('matches dev servers and ready-line waits', () => {
    for (const command of ['ng serve --port 4200', 'npm start', 'npm run dev', 'pnpm run serve', 'vite',
      'npx next dev', 'python -m http.server 8000', 'until grep -q "Local:" out.log; do sleep 1; done']) {
      expect(isDevServer({ command })).toBe(true);
    }
  });

  test('keeps builds and tests as work', () => {
    for (const command of ['npm test', 'npm run build', 'ng serve && npm test', 'npm start; npm run lint', '']) {
      expect(isDevServer({ command })).toBe(false);
    }
    expect(isDevServer(undefined)).toBe(false);
  });
});

describe('scanOpenTasks — api-request-blob copies are no events', () => {
  const LAUNCH_AT = '2026-12-01T15:23:00.000Z';
  const stamped = (line, ts) => JSON.stringify({ ...JSON.parse(line), timestamp: ts });
  /** The request copy the harness writes later: no timestamp, the launch messages replayed. */
  const blob = (...lines) => JSON.stringify({
    type: 'api-request-blob',
    sessionId: 's',
    hash: 'h',
    message: { role: 'user', content: lines.flatMap(l => JSON.parse(l).message.content) },
  });
  const launch = [stamped(AGENT_START[0], LAUNCH_AT), stamped(AGENT_START[1], LAUNCH_AT)];

  test('a blob copy of the launch keeps the launch time', () => {
    const open = scanOpenTasks([...launch, blob(...AGENT_START)].join('\n'), { times: true });
    expect(open).toEqual([{ id: 'a75d674f7108dd6c8', kind: 'agent', name: 'devops:builder', at: Date.parse(LAUNCH_AT) }]);
  });

  test('a blob copy of the launch after the notification does not re-open it', () => {
    const lines = [...launch, notification('a75d674f7108dd6c8'), blob(...AGENT_START)];
    expect(scanOpenTasks(lines.join('\n'), { times: true })).toEqual([]);
  });

  test('a blob carrying an old notification does not close a resumed agent', () => {
    const old = JSON.stringify({
      type: 'api-request-blob',
      sessionId: 's',
      hash: 'h',
      message: { role: 'user', content: [{ type: 'text', text: '<task-notification>\n<task-id>a75d674f7108dd6c8</task-id>\n<status>completed</status>\n</task-notification>' }] },
    });
    const lines = [...launch, notification('a75d674f7108dd6c8'), ...send('toolu_s', 'a75d674f7108dd6c8', SEND_RESUMED), old];
    expect(scanOpenTasks(lines.join('\n')).map(t => t.id)).toEqual(['a75d674f7108dd6c8']);
  });

  test('a line only quoting the word is still scanned', () => {
    const quoting = [toolUse('toolu_1', 'Agent', { subagent_type: 'devops:builder', run_in_background: true, prompt: 'skip "api-request-blob" lines' }), AGENT_START[1]];
    expect(scanOpenTasks(quoting.join('\n')).map(t => t.id)).toEqual(['a75d674f7108dd6c8']);
  });
});

describe('empty responses and structured background detection', () => {
  test.each([[undefined], [null], [''], ['  '], [{}], [{ stdout: '', stderr: '', interrupted: false }]])(
    'isEmptyResponse(%j) is true', (r) => expect(isEmptyResponse(r)).toBe(true));
  test.each([['ok'], [{ stdout: 'ok' }], [{ exit_code: 0 }], [{ content: [{ type: 'text', text: 'x' }] }]])(
    'isEmptyResponse(%j) is false', (r) => expect(isEmptyResponse(r)).toBe(false));

  test('isBackgroundCall works without the text', () => {
    expect(isBackgroundCall({ run_in_background: true }, {})).toBe(true);
    expect(isBackgroundCall({ run_in_background: true }, undefined)).toBe(true);
    expect(isBackgroundCall({}, { backgroundTaskId: 'b1x2y3' })).toBe(true);
    expect(isBackgroundCall({}, { taskId: 'b1x2y3' })).toBe(true);
    expect(isBackgroundCall({}, AUTO_BG_TEXT)).toBe(true);
    expect(isBackgroundCall({ run_in_background: false }, { stdout: 'ok' })).toBe(false);
    expect(isBackgroundCall(undefined, {})).toBe(false);
  });
});

describe('Stop payload background_tasks (additive)', () => {
  const tasks = [
    { id: 'task-001', type: 'shell', status: 'running', description: 'run tests', command: 'npm test' },
    { id: 'a1', type: 'subagent', status: 'running', description: 'x', agent_type: 'devops:builder' },
    { id: 'm1', type: 'monitor', status: 'running', description: 'watch' },
    { id: 'done1', type: 'shell', status: 'completed', description: 'old' },
    { id: 'dev1', type: 'shell', status: 'running', command: 'npm run dev' },
  ];
  test('keeps running shell/subagent work, drops monitors, finished tasks and dev servers', () => {
    expect(payloadOpenTasks(tasks).map(t => [t.id, t.kind, t.name])).toEqual([
      ['task-001', 'task', 'run tests'],
      ['a1', 'agent', 'devops:builder'],
    ]);
  });
  test('an older Claude Code sends no field: nothing changes', () => {
    expect(payloadOpenTasks(undefined)).toEqual([]);
    const open = [{ id: 'x', kind: 'task', name: 'n' }];
    expect(withPayloadTasks(open, undefined)).toEqual(open);
  });
  test('adds only what the transcript scan did not see', () => {
    const open = [{ id: 'a1', kind: 'agent', name: 'builder' }];
    expect(withPayloadTasks(open, tasks).map(t => t.id)).toEqual(['a1', 'task-001']);
  });
});
