import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
const require = createRequire(import.meta.url);
const { destructiveReason } = require('./thread-rights.js');

const HOME = '/home/u/repo';
// the session's folder is a native path: /tmp/work is no temp folder to Node on Windows
const TMP = process.platform === 'win32' ? path.join(os.tmpdir(), 'work') : '/tmp/work';

describe('a delete below a temp folder named once in the same command passes', () => {
  it.each([
    'S=/tmp/x; rm -rf $S/a',
    'S=/tmp/x\nmkdir -p "$S/a"\nrm -rf "$S/a" "$S/b"',
    'S=/tmp/x && rm -rf $S/a',
    'cd /home/u/repo; S=/tmp/x; rm -rf ${S}/a; ls',
    'S="/tmp/x"; rm -rf "${S:?}/a"',
    "S='/tmp/x'; rm -rf $S",
    'S=/tmp; rm -rf $S/only-this',
    'S=/tmp/x; for f in a b; do rm -rf $S/out; done',
    'S=/tmp/x; (cd /home/u && rm -rf $S/a)',
    'S=/tmp/x; rm -rf $S/*',
    'S=/tmp/x; find $S/a -name "*.o" -delete',
    'D=$(mktemp -d); touch $D/f; rm -rf $D',
    'D="$(mktemp -d)"; rm -rf "$D"',
    'A=/tmp/x B=/tmp/y; rm -rf $A/1 $B/2',
  ])('%j', (cmd) => { expect(destructiveReason(cmd, HOME, { shell: 'bash' })).toBeNull(); });
});

describe("the temp folder's own variables", () => {
  const before = process.env.TEMP;
  beforeAll(() => { process.env.TEMP = os.tmpdir(); });
  afterAll(() => { if (before === undefined) delete process.env.TEMP; else process.env.TEMP = before; });

  it.each([
    'rm -rf "$TEMP/kqt" "$TEMP"/vcw-*.log; ls "$TEMP"',
    'rm -rf ${TEMP}/a',
  ])('%j passes', (cmd) => { expect(destructiveReason(cmd, HOME, { shell: 'bash' })).toBeNull(); });

  it.each([
    'TEMP=/home/u; rm -rf $TEMP/a',
    'read TEMP; rm -rf $TEMP/a',
    'if false; then TEMP=/home/u; fi; rm -rf "$TEMP/a"',
    'for TEMP in /home/u; do rm -rf $TEMP/a; done',
    'export TEMP=/home/u; rm -rf $TEMP/a',
    'rm -rf "$TEMP"',
    'rm -rf "$TEMP/../x"',
    'rm -rf "$TEMP/a" "$HOME/b"',
    "rm -rf '$TEMP/a'",
  ])('%j stays blocked', (cmd) => { expect(destructiveReason(cmd, HOME, { shell: 'bash' })).toMatch(/recursive delete/); });
});

describe('a variable whose value is not certain stays outside', () => {
  it.each([
    ['not assigned', 'rm -rf $S/a'],
    ['assigned after the delete', 'rm -rf $S/a; S=/tmp/x'],
    ['assigned twice', 'S=/tmp/x; S=/home/u; rm -rf $S/a'],
    ['another command only', 'S=/tmp/x true; rm -rf $S/a'],
    ['for the deleting command only', 'S=/tmp/x rm -rf $S/a'],
    ['in a condition', 'if test -d q; then\nS=/tmp/x\nfi; rm -rf $S/a'],
    ['in a condition, one line', 'if test -d q; then S=/tmp/x; fi; rm -rf $S/a'],
    ['in a loop', 'while false; do\nS=/tmp/x\ndone\nrm -rf $S/a'],
    ['in a case', 'case q in\na) S=/tmp/x;;\nesac\nrm -rf $S/a'],
    ['behind &&', 'false && S=/tmp/x; rm -rf $S/a'],
    ['behind || ', 'true || S=/tmp/x; rm -rf $S/a'],
    ['behind && on the next line', 'false &&\nS=/tmp/x\nrm -rf $S/a'],
    ['in a subshell', '(S=/tmp/x); rm -rf $S/a'],
    ['in a subshell, two lines', '(\nS=/tmp/x\n); rm -rf $S/a'],
    ['in a function', 'f() {\nS=/tmp/x\n}\nrm -rf $S/a'],
    ['in a substitution', 'echo $(S=/tmp/x); rm -rf $S/a'],
    ['in the background', 'S=/tmp/x & rm -rf $S/a'],
    ['in a pipe', 'S=/tmp/x | cat; rm -rf $S/a'],
    ['in a chain sent to the background', 'S=/tmp/x && sleep 1 & rm -rf $S/a'],
    ['at the end of a pipe', 'cat f | S=/tmp/x; rm -rf $S/a'],
    ['behind an exit of the shell scope', 'exec bash; S=/tmp/x; S=; rm -rf $S/a'],
    ['a loop variable of the same name', 'S=/tmp/x; for S in /home/u; do rm -rf $S/a; done'],
    ['read', 'S=/tmp/x; read S < f; rm -rf $S/a'],
    ['unset', 'S=/tmp/x; unset S; rm -rf $S/a'],
    ['export', 'S=/tmp/x; export S=/home/u; rm -rf $S/a'],
    ['append', 'S=/tmp/x; S+=/../../home/u; rm -rf $S/a'],
    ['printf -v', 'S=/tmp/x; printf -v S /home/u; rm -rf $S/a'],
    ['a name reference', 'S=/tmp/x; declare -n R=S; R=/home/u; rm -rf $S/a'],
    ['eval', 'S=/tmp/x; eval "$CMD"; rm -rf $S/a'],
    ['source', 'S=/tmp/x; source env.sh; rm -rf $S/a'],
    ['dot', 'S=/tmp/x; . ./env.sh; rm -rf $S/a'],
    ['a name built from another variable', 'S=/tmp/x; read $N < f; rm -rf $S/a'],
    ['IFS', 'IFS=/; S=/tmp/x; rm -rf $S/a'],
    ['a value outside', 'S=/home/u; rm -rf $S/a'],
    ['a value leading out', 'S=/tmp/x/../../home/u; rm -rf $S/a'],
    ['a target leading out', 'S=/tmp/x; rm -rf $S/../../home/u'],
    ['a relative value', 'S=tmp/x; rm -rf $S/a'],
    ['a value made of another variable', 'S=/tmp/$X; rm -rf $S/a'],
    ['a second, unknown variable', 'S=/tmp/x; rm -rf $S/$X'],
    ['the temp root itself', 'S=/tmp; rm -rf $S'],
    ['the temp root with a slash', 'S=/tmp; rm -rf $S/'],
    ['everything in the temp root', 'S=/; rm -rf ${S}home'],
    ['one good and one bad target', 'S=/tmp/x; rm -rf $S/a /home/u/b'],
    ['a longer name', 'S=/tmp/x; rm -rf $SX/a'],
    ['a default value', 'S=/tmp/x; rm -rf ${S:-/home/u}'],
    ['a cut value', 'S=/tmp/x; rm -rf ${S%/tmp/x}/home/u'],
    ['another shell that does not know it', "S=/tmp/x; bash -c 'rm -rf $S/a'"],
    ['a failed mktemp', 'D=$(mktemp -d); rm -rf $D/home'],
    ['mktemp without -d', 'D=$(mktemp -u); rm -rf $D'],
    ['a special variable', 'RANDOM=/tmp/x; rm -rf $RANDOM/a'],
    ['a variable read fills by itself', 'REPLY=/tmp/x; read < f; rm -rf $REPLY/a'],
    ['a value with a glob', 'S=/tmp/.*; rm -rf $S/a'],
    ['a value with braces', 'S=/tmp/{a,b}; rm -rf $S/a'],
    ['only in a comment', '# S=/tmp/x\nrm -rf $S/a'],
    ['only in a here-doc', "cat <<'E'\nS=/tmp/x\nE\nrm -rf $S/a"],
  ])('%s', (_name, cmd) => { expect(destructiveReason(cmd, HOME, { shell: 'bash' })).toBeTruthy(); });

  it('PowerShell variables stay unread', () => {
    expect(destructiveReason('$S = "/tmp/x"; Remove-Item -Recurse $S/a', HOME, { shell: 'powershell' })).toBeTruthy();
  });
});

describe('a relative target counts from where the command went', () => {
  it.each(['rm -rf a', 'cd sub && rm -rf a', 'cd /tmp/other; rm -rf a', 'S=/tmp/x; cd $S; rm -rf a', '(cd /home/u/repo; ls); rm -rf a'])(
    'inside: %s', (cmd) => { expect(destructiveReason(cmd, TMP, { shell: 'bash' })).toBeNull(); });
  it.each(['cd /home/u/repo; rm -rf a', 'cd /home/u/repo && rm -rf ./a', 'cd ../../home/u && rm -rf a', 'cd; rm -rf a', 'cd - && rm -rf a',
    'cd $REPO && rm -rf a', 'cd ~/repo; rm -rf a', 'pushd /home/u; rm -rf a', '(cd /home/u/repo; rm -rf a)', "cd /home/u; bash -c 'rm -rf a'",
    'cd /home/u; cd /tmp/x; rm -rf a'])(
    'outside: %s', (cmd) => { expect(destructiveReason(cmd, TMP, { shell: 'bash' })).toBeTruthy(); });
  it('a folder outside stays outside after a cd that can fail', () => {
    expect(destructiveReason('cd /tmp/x; rm -rf a', HOME, { shell: 'bash' })).toBeTruthy();
  });
});

describe('braces in a delete target', () => {
  it.each(['rm -rf /tmp/x/{a,b.txt}', 'rm -rf /tmp/{a,b}/c', 'S=/tmp/x; rm -rf $S/{a,b}'])(
    'inside: %s', (cmd) => { expect(destructiveReason(cmd, HOME, { shell: 'bash' })).toBeNull(); });
  it.each(['rm -rf /{tmp,home}/x', 'rm -rf {/tmp/a,/home/u}', 'rm -rf /tmp/{a,/../home/u}', 'rm -rf /tmp/{a,..}/home/u', 'rm -rf /tmp/{,a}',
    'rm -rf /tmp/.{.,a}/home', 'rm -rf /tmp/{a,{b,/home/u}}', 'rm -rf /tmp/{a,$X}', 'rm -rf {a,b}'])(
    'outside: %s', (cmd) => { expect(destructiveReason(cmd, HOME, { shell: 'bash' })).toBeTruthy(); });
});

describe('200 KB of assignments', () => {
  it('is read in one pass', () => {
    const many = Array.from({ length: 12000 }, (_, i) => `v${i}=/tmp/x${i}`).join('\n');
    const t = Date.now();
    expect(destructiveReason(`${many}\nrm -rf $v1/a $v2/a`, HOME, { shell: 'bash' })).toBeNull();
    expect(Date.now() - t).toBeLessThan(5000);
  }, 20000);
});
