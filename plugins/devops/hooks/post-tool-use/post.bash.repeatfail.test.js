'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { main, NOTE } = require('./post.bash.repeatfail');

const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'repeatfail-')), 's.json');
const fail = (command, tool_name = 'Bash') => main({ tool_name, tool_input: { command }, session_id: 's1' }, { file });

describe('post.bash.repeatfail', () => {
  test('first failure no note, second identical one note, third none, a different command starts fresh', () => {
    expect(fail('npm test')).toBeNull();
    expect(fail('npm  test')).toEqual({ context: NOTE });
    expect(fail('npm test')).toBeNull();
    expect(fail('ls nope')).toBeNull();
    expect(fail('ls nope')).toEqual({ context: NOTE });
  });

  test('a command already noted is not noted again after another command in between', () => {
    expect(fail('npm test')).toBeNull();
    expect(fail('npm test')).toBeNull();
  });

  test('fail, fix, pass, fail again is no repeat; two failures after the pass are', () => {
    const f = path.join(path.dirname(file), 'pass.json');
    const transcript_path = path.join(path.dirname(file), 't.jsonl');
    const run = (id, is_error) => [
      { type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command: 'npm test' } }] } },
      { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, is_error, content: 'x' }] } },
    ].map((e) => JSON.stringify(e) + '\n').join('');
    const failNow = (tool_use_id) => main({ tool_name: 'Bash', tool_input: { command: 'npm test' }, tool_use_id, transcript_path }, { file: f });
    fs.writeFileSync(transcript_path, run('a', true));
    expect(failNow('a')).toBeNull();
    fs.appendFileSync(transcript_path, run('b', false) + run('c', true));
    expect(failNow('c')).toBeNull();
    fs.appendFileSync(transcript_path, run('d', true));
    expect(failNow('d')).toEqual({ context: NOTE });
  });

  test('other tools are ignored', () => {
    expect(main({ tool_name: 'Read', tool_input: { command: 'x' } }, { file })).toBeNull();
  });
});
