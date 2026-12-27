import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const inv = require('./secret-inventory.js');
const hook = require('../hooks/post-tool-use/post.secrets.inventory.js');

const FAKE_VALUE = 'sk-' + 'live0123456789abcdefABCDEF0123';
let tmp;
let home;
let root;

const day = (d) => () => new Date(Date.UTC(2026, 11, d, 12, 0, 0));
const readJson = () => JSON.parse(fs.readFileSync(path.join(home, '.claude', inv.JSON_FILE), 'utf8'));
const readMd = () => fs.readFileSync(path.join(home, '.claude', inv.MD_FILE), 'utf8');

function makeRepo(name, files = {}, remote = `https://github.com/acme/${name}.git`) {
  const dir = path.join(root, name);
  fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), content);
  }
  return { dir, remote };
}

/** Fake runner: git remote → per-repo URL, gh secret list → per-slug names, cmdkey → targets. */
function fakeRun({ remotes = {}, gh = {}, ghFail = [], cmdkey = '' } = {}) {
  return (cmd, args, opts = {}) => {
    if (cmd === 'git') {
      const dir = args[1];
      const url = remotes[path.basename(dir)];
      return url ? { status: 0, stdout: `${url}\n`, stderr: '' } : { status: 2, stdout: '', stderr: 'no remote' };
    }
    if (cmd === 'gh') {
      const slug = args[3];
      const app = args[5];
      if (ghFail.includes(slug)) return { status: 1, stdout: '', stderr: 'HTTP 403' };
      const names = (gh[slug] && gh[slug][app]) || [];
      return { status: 0, stdout: JSON.stringify(names.map((name) => ({ name }))), stderr: '' };
    }
    if (cmd === 'cmdkey') return { status: 0, stdout: cmdkey, stderr: '' };
    if (cmd === 'where' || cmd === 'which') return { status: 1, stdout: '', stderr: '' };
    return { status: 1, stdout: '', stderr: `unexpected ${cmd} ${opts.cwd || ''}` };
  };
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'inv-'));
  home = path.join(tmp, 'home');
  root = path.join(tmp, 'projects');
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.mkdirSync(root, { recursive: true });
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe('issuerOf', () => {
  it('derives the issuing portal from a name and ignores plain config', () => {
    expect(inv.issuerOf('SUPABASE_SERVICE_ROLE_KEY')).toBe('Supabase');
    expect(inv.issuerOf('GOOGLE_CLIENT_SECRET')).toBe('Google Cloud Console');
    expect(inv.issuerOf('ANTHROPIC_API_KEY')).toBe('Anthropic Console');
    expect(inv.issuerOf('NODE_ENV')).toBeNull();
    expect(inv.issuerOf('MY_OWN_THING')).toBeNull();
  });
});

describe('record', () => {
  it('stores project + portal + issuer, never the name or a value', () => {
    inv.record({ project: 'shop', portal: 'GitHub Actions secrets', name: 'STRIPE_SECRET_KEY', purpose: 'CI deploy' }, { home, now: day(14) });
    const data = readJson();
    expect(data.entries.map((e) => [e.project, e.portal, e.kind])).toEqual([
      ['shop', 'Stripe', 'issuer'],
      ['shop', 'GitHub Actions secrets', 'store'],
    ]);
    const text = JSON.stringify(data) + readMd();
    expect(text).not.toContain('STRIPE_SECRET_KEY');
    expect(data.entries[1]).toMatchObject({ firstSeen: '2026-12-14', lastSeen: '2026-12-14', purpose: 'CI deploy', sources: ['hook'] });
  });

  it('is idempotent and drops a purpose that looks like a value', () => {
    inv.record({ project: 'shop', portal: 'Vercel env', purpose: FAKE_VALUE }, { home, now: day(14) });
    inv.record({ project: 'shop', portal: 'Vercel env' }, { home, now: day(15) });
    const [e] = readJson().entries;
    expect(readJson().entries).toHaveLength(1);
    expect(e.purpose).toBeUndefined();
    expect(e).toMatchObject({ firstSeen: '2026-12-14', lastSeen: '2026-12-15' });
    expect(readMd()).not.toContain(FAKE_VALUE);
  });
});

describe('scan', () => {
  it('counts GitHub secrets, env files and .secrets folders without keeping names or values', () => {
    makeRepo('shop', {
      '.env.local': `SUPABASE_ANON_KEY=${FAKE_VALUE}\nNODE_ENV=production\nEMPTY=\n`,
      '.env.example': 'OPENAI_API_KEY=\n',
      '.secrets/license.pem': 'x',
      'client_secret_123.json': '{}',
    });
    makeRepo('plain');
    const run = fakeRun({
      remotes: { shop: 'https://github.com/acme/shop.git', plain: 'git@github.com:acme/plain.git' },
      gh: { 'acme/shop': { actions: ['VERCEL_TOKEN', 'RESEND_API_KEY'] } },
      cmdkey: 'Target: git:https://github.com\nTarget: LegacyGeneric:target=shop-deploy\n',
    });
    inv.scan({ home, roots: [root], run, platform: 'win32', now: day(14) });
    const rows = readJson().entries.map((e) => `${e.project}|${e.portal}|${e.kind}|${e.count ?? ''}`);
    expect(rows).toEqual(expect.arrayContaining([
      'shop|GitHub Actions secrets|store|2',
      'shop|Lokale env-Datei|store|1',
      'shop|Lokaler .secrets-Ordner|store|1',
      'shop|Supabase|issuer|',
      'shop|Vercel|issuer|',
      'shop|Resend|issuer|',
      'shop|Google Cloud Console|issuer|',
      'shop|Windows-Anmeldeinformationen|store|1',
      '(dieser PC)|Windows-Anmeldeinformationen|store|1',
    ]));
    expect(rows.some((r) => r.startsWith('plain|'))).toBe(false);
    expect(rows.some((r) => r.includes('OpenAI'))).toBe(false);
    const text = fs.readFileSync(path.join(home, '.claude', inv.JSON_FILE), 'utf8') + readMd();
    for (const s of [FAKE_VALUE, 'SUPABASE_ANON_KEY', 'VERCEL_TOKEN', 'RESEND_API_KEY']) expect(text).not.toContain(s);
  });

  it('marks a vanished scanned entry gone, keeps recorded ones and does not touch a failed project', () => {
    makeRepo('shop');
    makeRepo('blog');
    const remotes = { shop: 'https://github.com/acme/shop.git', blog: 'https://github.com/acme/blog.git' };
    inv.record({ project: 'shop', portal: 'Supabase Edge-Function-Secrets' }, { home, now: day(13) });
    inv.scan({ home, roots: [root], platform: 'linux', now: day(14), run: fakeRun({ remotes, gh: { 'acme/shop': { actions: ['A_KEY'] }, 'acme/blog': { actions: ['SENTRY_DSN'] } } }) });
    inv.scan({ home, roots: [root], platform: 'linux', now: day(15), run: fakeRun({ remotes, ghFail: ['acme/blog'] }) });
    const by = (p, portal) => readJson().entries.find((e) => e.project === p && e.portal === portal);
    expect(by('shop', 'GitHub Actions secrets').goneSince).toBe('2026-12-15');
    expect(by('shop', 'Supabase Edge-Function-Secrets').goneSince).toBeUndefined();
    expect(by('blog', 'GitHub Actions secrets').goneSince).toBeUndefined();
    expect(by('blog', 'Sentry').goneSince).toBeUndefined();
    expect(readMd()).toContain('entfernt 2026-12-15');
  });

  it('a repeated scan with the same state changes nothing', () => {
    makeRepo('shop');
    const run = fakeRun({ remotes: { shop: 'https://github.com/acme/shop.git' }, gh: { 'acme/shop': { actions: ['STRIPE_KEY'] } } });
    inv.scan({ home, roots: [root], platform: 'linux', now: day(14), run });
    inv.scan({ home, roots: [root], platform: 'linux', now: day(14), run });
    expect(readJson().entries.every((e) => !e.goneSince)).toBe(true);
  });

  it('keeps what a session records while the scan runs', () => {
    makeRepo('shop');
    const base = fakeRun({ remotes: { shop: 'https://github.com/acme/shop.git' } });
    let once = false;
    const run = (...a) => {
      if (a[0] === 'gh' && !once) {
        once = true;
        inv.record({ project: 'blog', portal: 'Stripe', kind: 'issuer' }, { home, now: day(14) });
      }
      return base(...a);
    };
    inv.scan({ home, roots: [root], platform: 'linux', now: day(14), run });
    expect(readJson().entries.map((e) => e.project)).toContain('blog');
  });

  it('two checkouts of one name: found in one is not gone', () => {
    for (const r of ['a', 'b']) fs.mkdirSync(path.join(root, r, 'shop', '.git'), { recursive: true });
    fs.writeFileSync(path.join(root, 'a', 'shop', '.env'), `STRIPE_KEY=${FAKE_VALUE}\n`);
    inv.scan({ home, roots: [path.join(root, 'a'), path.join(root, 'b')], platform: 'linux', now: day(14), run: fakeRun() });
    expect(readJson().entries.map((e) => [e.portal, e.goneSince])).toEqual([['Stripe', undefined], ['Lokale env-Datei', undefined]]);
  });

  it('a broken file is kept aside, never written over', () => {
    const broken = '{"version":1,"entries":[{"project":"alt"';
    fs.writeFileSync(path.join(home, '.claude', inv.JSON_FILE), broken);
    inv.record({ project: 'shop', portal: 'Vercel env' }, { home, now: day(14) });
    expect(readJson().entries).toHaveLength(1);
    const kept = fs.readdirSync(path.join(home, '.claude')).filter((f) => f.includes('.broken-'));
    expect(kept).toHaveLength(1);
    expect(fs.readFileSync(path.join(home, '.claude', kept[0]), 'utf8')).toBe(broken);
  });

  it('refreshIfDue scans at most once per window', () => {
    const run = fakeRun();
    expect(inv.refreshIfDue({ home, roots: [root], run, platform: 'linux', now: day(14) }).ran).toBe(true);
    expect(inv.refreshIfDue({ home, roots: [root], run, platform: 'linux', now: day(14) }).ran).toBe(false);
    expect(inv.refreshIfDue({ home, roots: [root], run, platform: 'linux', now: day(15) }).ran).toBe(true);
  });
});

describe('post.secrets.inventory', () => {
  it('classifies secret-creating commands', () => {
    expect(hook.classify('gh secret set STRIPE_KEY -R acme/shop --body "$X"')).toEqual([{ portal: 'GitHub Actions secrets', name: 'STRIPE_KEY', repo: 'acme/shop' }]);
    expect(hook.classify('vercel env add SUPABASE_URL production').map((h) => h.portal)).toEqual(['Vercel env']);
    expect(hook.classify('cmdkey /generic:foo /user:x /pass:y').map((h) => h.portal)).toEqual(['Windows-Anmeldeinformationen']);
    expect(hook.classify('gh secret list')).toEqual([]);
    expect(hook.classify('echo secrets')).toEqual([]);
  });

  it('finds the name behind flags, and never in quoted text', () => {
    expect(hook.classify('gh secret set -R acme/shop --body "$X" STRIPE_KEY')).toEqual([{ portal: 'GitHub Actions secrets', name: 'STRIPE_KEY', repo: 'acme/shop' }]);
    expect(hook.classify('echo x | wrangler secret put --name api STRIPE_KEY').map((h) => h.name)).toEqual(['STRIPE_KEY']);
    expect(hook.classify('git commit -m "docs: when gh secret set FOO is needed"')).toEqual([]);
    expect(hook.classify("grep -rn 'vercel env add FOO' docs")).toEqual([]);
    expect(hook.classify('bash -c "gh secret set FOO"').map((h) => h.name)).toEqual(['FOO']);
  });

  it('records the project and portal of the command', () => {
    hook.main({ tool_name: 'Bash', cwd: '/x', tool_input: { command: 'gh secret set OPENAI_API_KEY --repo acme/shop < key.txt' } }, { home, projectOf: (cwd, repo) => repo.split('/')[1] });
    const rows = readJson().entries.map((e) => `${e.project}|${e.portal}|${e.kind}`);
    expect(rows).toEqual(['shop|OpenAI Platform|issuer', 'shop|GitHub Actions secrets|store']);
    expect(JSON.stringify(readJson())).not.toContain('OPENAI_API_KEY');
  });
});

test("envNames: lines inside a quoted multi-line value are not names; empty values are skipped", () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "si-env-"));
  try {
    const f = path.join(d, ".env");
    fs.writeFileSync(f, 'export KEY="-----BEGIN KEY-----\nMIIBODY=\n=\n-----END KEY-----"\nEMPTY=\nQ=""\nbad-name=1\nB=2\n');
    expect(require("./secret-inventory.js").envNames(f)).toEqual(["KEY", "B"]);
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});
