import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const { dropIdle, IDLE_CAPABLE } = require('./idle');

const HOOKS = path.resolve(__dirname, '..');
const mod = (name, dir) => ({ name, file: path.join(HOOKS, dir, `${name}.js`) });

describe('dispatch/idle', () => {
  it('every IDLE_CAPABLE module exports idle()', () => {
    for (const name of IDLE_CAPABLE) {
      const dir = { post: 'post-tool-use', prompt: 'user-prompt-submit' }[name.split('.')[0]] || 'pre-tool-use';
      expect(typeof require(mod(name, dir).file).idle).toBe('function');
    }
  });

  it('drops post.approval.clear for a main-agent call, keeps it for a subagent', () => {
    const m = [mod('post.approval.clear', 'post-tool-use')];
    expect(dropIdle(m, { tool_name: 'Bash', session_id: 's' })).toEqual([]);
    expect(dropIdle(m, { tool_name: 'Bash', session_id: 's', agent_id: 'a1' })).toEqual(m);
  });

  it('drops pre.agent.relay for a subagent call, the pass tools and a transcript without a card', () => {
    const m = [mod('pre.agent.relay', 'pre-tool-use')];
    expect(dropIdle(m, { tool_name: 'Bash', agent_id: 'a1' })).toEqual([]);
    expect(dropIdle(m, { tool_name: 'mcp__visualize__show_widget' })).toEqual([]);
    expect(dropIdle(m, { tool_name: 'Bash', transcript_path: path.join(__dirname, 'no-such.jsonl') })).toEqual([]);
  });

  it('keeps modules it does not know and runs everything without a payload', () => {
    const m = [mod('pre.tokens.guard', 'pre-tool-use'), mod('post.approval.clear', 'post-tool-use')];
    expect(dropIdle(m, null)).toEqual(m);
    expect(dropIdle(m, { tool_name: 'Bash' })).toEqual([m[0]]);
  });

  it('keeps a module whose file cannot be loaded', () => {
    const m = [{ name: 'post.approval.clear', file: path.join(__dirname, 'missing.js') }];
    expect(dropIdle(m, { tool_name: 'Bash' })).toEqual(m);
  });
});
