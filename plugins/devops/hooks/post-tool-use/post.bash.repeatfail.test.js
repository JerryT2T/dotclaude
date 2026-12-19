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

  test('other tools are ignored', () => {
    expect(main({ tool_name: 'Read', tool_input: { command: 'x' } }, { file })).toBeNull();
  });
});
