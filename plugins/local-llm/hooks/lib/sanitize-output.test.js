const { sanitizeOutput } = require('./sanitize-output');

describe('sanitizeOutput', () => {
  it('strips closed think blocks and a single outer fence', () => {
    expect(sanitizeOutput('<think>a</think>\n```ts\nconst a = 1;\n```')).toEqual({ code: 'const a = 1;' });
  });
  it('rejects an unclosed think block (token limit)', () => {
    expect(sanitizeOutput('<think>\nLet me consider').error).toMatch(/think/);
    expect(sanitizeOutput('<thinking>x</thinking>\n<think>more').error).toMatch(/think/);
  });
  it('drops reasoning whose opening tag the chat template swallowed', () => {
    expect(sanitizeOutput('First I need a loop.\nMaybe `const a = 2;`?\n</think>\n\n```ts\nconst a = 1;\n```')).toEqual({ code: 'const a = 1;' });
    expect(sanitizeOutput('only reasoning\n</think>\n').error).toMatch(/empty/);
  });
  it('rejects an empty result', () => {
    for (const raw of ['', '  ', '<think>a</think>', '```ts\n\n```', undefined]) {
      expect(sanitizeOutput(raw).error).toBeTruthy();
    }
  });
  it('leaves two fenced blocks untouched', () => {
    const two = '```ts\nconst a = 1;\n```\n\n```ts\nconst b = 2;\n```';
    expect(sanitizeOutput(two)).toEqual({ code: two });
  });
  it('keeps a tag named inside code', () => {
    const code = "const tag = '<think>';";
    expect(sanitizeOutput(code)).toEqual({ code });
    const close = "const end = '</think>';\nrun(end);";
    expect(sanitizeOutput(close)).toEqual({ code: close });
  });
});
