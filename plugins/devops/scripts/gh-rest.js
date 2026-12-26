#!/usr/bin/env node
'use strict';
/**
 * @script gh-rest
 * @version 0.1.0
 * @plugin devops
 * @description `gh issue|pr|label|repo` reads over REST, for sessions whose GraphQL is refused
 *   (claude.ai cloud). Same arguments and same JSON as gh:
 *
 *     node gh-rest.js issue list --state open --json number,title,labels --limit 500
 *     node gh-rest.js pr view 12 --json state,mergedAt --jq .state
 *
 *   Exit 1 with the reason on stderr when GitHub did not answer: unknown, never an empty list.
 *   A field REST cannot tell comes back as null and is named on stderr.
 *   Creating, editing and merging stay with their owners (auto-issue, do-ship).
 */

const { execFileSync, spawnSync } = require('child_process');

const HELP = `Usage: node gh-rest.js <issue|pr|label|repo> <command> [gh flags]

  issue list   --state --label --milestone --assignee --author --search --limit --json --jq
  issue view   <n> --json --jq --comments
  pr list      --state --head --base --author --search --draft --label --limit --json --jq
  pr view      <n|branch> --json --jq
  pr checks    <n> --json --jq
  pr edit      <n> --add-assignee --add-reviewer
  label list   --search --limit --json --jq
  repo view    [owner/repo] --json --jq
  -R, --repo owner/repo names another repository.

Writing an issue: gh api, see auto-issue deep-knowledge/cloud-and-access.md. A PR: the ship tools.`;

const VALUE = new Set(['state', 'label', 'milestone', 'assignee', 'author', 'search', 'limit', 'json', 'jq', 'repo', 'head', 'base', 'add-assignee', 'add-reviewer']);
const SHORT = { s: 'state', l: 'label', m: 'milestone', a: 'assignee', A: 'author', S: 'search', L: 'limit', q: 'jq', R: 'repo', H: 'head', B: 'base', d: 'draft', c: 'comments' };
const FLAG = new Set(['draft', 'comments']);
const REPEATED = new Set(['label', 'add-assignee', 'add-reviewer']);

class Refused extends Error {}

function parse(argv) {
  const pos = [];
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const m = /^--([a-z-]+)(?:=([\s\S]*))?$/.exec(a) || (/^-([A-Za-z])$/.test(a) && [a, SHORT[a[1]] || a]);
    if (!m) { pos.push(a); continue; }
    const key = m[1];
    if (FLAG.has(key)) { o[key] = m[2] !== 'false'; continue; }
    if (!VALUE.has(key)) throw new Refused(`flag ${a} has no REST translation here`);
    const v = m[2] !== undefined ? m[2] : argv[++i];
    if (v === undefined) throw new Refused(`flag ${a} needs a value`);
    if (REPEATED.has(key)) (o[key] = o[key] || []).push(...v.split(',').map((x) => x.trim()).filter(Boolean));
    else o[key] = v;
  }
  return { pos, o };
}

/** One `gh api` call. A failure throws: the caller must never see it as "nothing". */
function api(endpoint, { method = 'GET', body } = {}) {
  const args = ['api', '-X', method, endpoint, '-H', 'Accept: application/vnd.github+json'];
  if (body !== undefined) args.push('--input', '-');
  const out = execFileSync('gh', args, {
    windowsHide: true, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 30000,
    input: body === undefined ? undefined : JSON.stringify(body), stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();
  return out ? JSON.parse(out) : null;
}

/**
 * Pages until `limit` kept entries; `--paginate` can stop silently behind the proxy.
 * With `counted` GitHub's own total_count says when the list is complete; a shorter one throws.
 */
function pages(endpoint, { limit, keep = () => true, items = (r) => r, stop = () => false, counted = false }) {
  const out = [];
  const sep = endpoint.includes('?') ? '&' : '?';
  for (let page = 1; out.length < limit; page++) {
    const answer = api(`${endpoint}${sep}per_page=100&page=${page}`);
    const batch = items(answer);
    if (!Array.isArray(batch)) throw new Error(`unexpected answer from ${endpoint}`);
    out.push(...batch.filter(keep));
    if (counted && Number.isInteger(answer.total_count)) {
      if (out.length >= answer.total_count) break;
      if (!batch.length) throw new Error(`${endpoint} gave ${out.length} of ${answer.total_count}`);
      continue;
    }
    if (batch.length < 100 || stop(batch)) break;
  }
  return out.slice(0, limit);
}

const q = encodeURIComponent;
const user = (u) => (u ? { login: u.login, is_bot: u.type === 'Bot' } : null);
const label = (l) => ({ id: l.node_id, name: l.name, description: l.description || '', color: l.color });
const milestone = (m) => (m ? { number: m.number, title: m.title, description: m.description || '', dueOn: m.due_on } : null);
const comment = (c) => ({ id: c.node_id, author: user(c.user), body: c.body, createdAt: c.created_at, url: c.html_url });

const COMMON = {
  number: (x) => x.number, title: (x) => x.title, body: (x) => x.body || '', url: (x) => x.html_url, id: (x) => x.node_id,
  author: (x) => user(x.user), createdAt: (x) => x.created_at, updatedAt: (x) => x.updated_at, closedAt: (x) => x.closed_at,
  closed: (x) => x.state === 'closed', labels: (x) => (x.labels || []).map(label), milestone: (x) => milestone(x.milestone),
  assignees: (x) => (x.assignees || []).map(user),
  comments: (x, c) => pages(`${c.repo}/issues/${x.number}/comments`, { limit: 1000 }).map(comment),
};
const ISSUE = {
  ...COMMON,
  state: (x) => x.state.toUpperCase(), stateReason: (x) => (x.state_reason || '').toUpperCase(),
};
const prState = (x) => (x.merged_at ? 'MERGED' : x.state.toUpperCase());
/** `mergeable` is only in the single-PR answer. */
const full = (x, c) => (x.mergeable === undefined ? (x.$full = x.$full || api(`${c.repo}/pulls/${x.number}`)) : x);
const PR = {
  ...COMMON,
  state: prState, isDraft: (x) => !!x.draft, mergedAt: (x) => x.merged_at,
  headRefName: (x) => x.head.ref, headRefOid: (x) => x.head.sha, baseRefName: (x) => x.base.ref, baseRefOid: (x) => x.base.sha,
  headRepositoryOwner: (x) => (x.head.repo ? user(x.head.repo.owner) : null),
  isCrossRepository: (x) => !x.head.repo || x.head.repo.full_name !== x.base.repo.full_name,
  mergeCommit: (x) => (x.merged_at && x.merge_commit_sha ? { oid: x.merge_commit_sha } : null),
  mergeable: (x, c) => ({ true: 'MERGEABLE', false: 'CONFLICTING' }[full(x, c).mergeable] || 'UNKNOWN'),
  mergeStateStatus: (x, c) => String(full(x, c).mergeable_state || 'unknown').toUpperCase(),
  additions: (x, c) => full(x, c).additions, deletions: (x, c) => full(x, c).deletions, changedFiles: (x, c) => full(x, c).changed_files,
  files: (x, c) => pages(`${c.repo}/pulls/${x.number}/files`, { limit: 3000 }).map((f) => ({ path: f.filename, additions: f.additions, deletions: f.deletions })),
  commits: (x, c) => pages(`${c.repo}/pulls/${x.number}/commits`, { limit: 250 }).map((k) => ({
    oid: k.sha, messageHeadline: k.commit.message.split('\n')[0], messageBody: k.commit.message.split('\n').slice(2).join('\n'),
    authoredDate: k.commit.author.date, committedDate: k.commit.committer.date, authors: [{ name: k.commit.author.name, email: k.commit.author.email, login: k.author ? k.author.login : '' }],
  })),
  reviews: (x, c) => pages(`${c.repo}/pulls/${x.number}/reviews`, { limit: 1000 }).map((r) => ({ author: user(r.user), state: r.state, body: r.body, submittedAt: r.submitted_at })),
  reviewRequests: (x) => (x.requested_reviewers || []).map(user),
  statusCheckRollup: (x, c) => checks(x.head.sha, c).map((k) => ({ name: k.name, status: k.bucket === 'pending' ? 'IN_PROGRESS' : 'COMPLETED', conclusion: k.bucket === 'pending' ? '' : k.state, detailsUrl: k.link })),
};
const LABEL = { name: (x) => x.name, color: (x) => x.color, description: (x) => x.description || '', id: (x) => x.node_id, isDefault: (x) => x.default, url: (x) => x.url };
const REPO = {
  nameWithOwner: (x) => x.full_name, name: (x) => x.name, owner: (x) => ({ id: x.owner.node_id, login: x.owner.login }), url: (x) => x.html_url,
  isPrivate: (x) => x.private, visibility: (x) => String(x.visibility || (x.private ? 'private' : 'public')).toUpperCase(), isFork: (x) => x.fork, isArchived: (x) => x.archived,
  defaultBranchRef: (x) => ({ name: x.default_branch }), description: (x) => x.description || '',
  viewerPermission: (x) => { const p = x.permissions || {}; return p.admin ? 'ADMIN' : p.maintain ? 'MAINTAIN' : p.push ? 'WRITE' : p.triage ? 'TRIAGE' : p.pull ? 'READ' : ''; },
};
const CHECK = { name: (x) => x.name, state: (x) => x.state, bucket: (x) => x.bucket, link: (x) => x.link, workflow: (x) => x.workflow };

/** Check runs and commit statuses of a commit, as `gh pr checks` words them. */
function checks(sha, c) {
  const RUN = { success: 'pass', neutral: 'pass', skipped: 'skipping', cancelled: 'cancel' };
  const runs = pages(`${c.repo}/commits/${sha}/check-runs`, { limit: Infinity, counted: true, items: (r) => r && r.check_runs }).map((r) => ({
    name: r.name, workflow: (r.app && r.app.name) || '', link: r.html_url || '',
    state: String(r.status === 'completed' ? r.conclusion || '' : r.status).toUpperCase(), bucket: r.status === 'completed' ? RUN[r.conclusion] || 'fail' : 'pending',
  }));
  const statuses = pages(`${c.repo}/commits/${sha}/status`, { limit: Infinity, counted: true, items: (r) => r && r.statuses });
  return runs.concat(statuses.map((s) => ({
    name: s.context, workflow: '', link: s.target_url || '', state: s.state.toUpperCase(), bucket: { success: 'pass', pending: 'pending' }[s.state] || 'fail',
  })));
}

function pick(list, spec, fields, c) {
  const unknown = fields.filter((f) => !spec[f]);
  if (unknown.length) c.warn(`unknown over REST, null means not known: ${unknown.join(', ')}`);
  return list.map((x) => Object.fromEntries(fields.map((f) => [f, spec[f] ? spec[f](x, c) : null])));
}

const me = (c) => (c.me = c.me || api('user').login);
const login = (v, c) => (v === '@me' ? me(c) : v);
const LIMIT = (o) => { const n = o.limit === undefined ? 30 : Number(o.limit); if (!(n > 0)) throw new Refused('invalid --limit'); return n; };

/** GitHub's search answers at most 1000 entries and says when it gave up early. */
function search(kind, o, c) {
  const terms = [`repo:${slug(c)}`, `is:${kind}`, o.search];
  if (o.state && o.state !== 'all') terms.push(`is:${o.state}`);
  for (const l of o.label || []) terms.push(`label:"${l}"`);
  for (const k of ['assignee', 'author']) if (o[k]) terms.push(`${k}:${login(o[k], c)}`);
  for (const k of ['head', 'base']) if (o[k]) terms.push(`${k}:${o[k]}`);
  if (o.milestone) terms.push(`milestone:"${o.milestone}"`);
  if (o.draft) terms.push('draft:true');
  const read = (r) => {
    if (r && r.incomplete_results) throw new Error('GitHub search gave up before it was complete');
    return r && r.items;
  };
  return pages(`search/issues?q=${q(terms.join(' '))}`, { limit: Math.min(LIMIT(o), 1000), items: read });
}

function slug(c) {
  return (c.slug = c.slug || (c.repo.includes('{owner}') ? api(c.repo).full_name : c.repo.replace(/^repos\//, '')));
}

function issueList(o, c) {
  if (o.search) return search('issue', { state: 'open', ...o }, c);
  const p = [`state=${o.state || 'open'}`];
  if (o.label) p.push(`labels=${q(o.label.join(','))}`);
  if (o.assignee) p.push(`assignee=${q(login(o.assignee, c))}`);
  if (o.author) p.push(`creator=${q(login(o.author, c))}`);
  if (o.milestone) p.push(`milestone=${milestoneNumber(o.milestone, c)}`);
  return pages(`${c.repo}/issues?${p.join('&')}`, { limit: LIMIT(o), keep: (x) => !x.pull_request });
}

function milestoneNumber(name, c) {
  if (/^\d+$/.test(name)) return name;
  const hit = pages(`${c.repo}/milestones?state=all`, { limit: 1000 }).find((m) => m.title === name);
  if (!hit) throw new Error(`no milestone "${name}"`);
  return hit.number;
}

function prList(o, c) {
  if (o.search || o.label || o.assignee) return search('pr', { state: 'open', ...o }, c).map((x) => api(`${c.repo}/pulls/${x.number}`));
  const state = o.state || 'open';
  const p = [`state=${state === 'merged' ? 'closed' : state}`];
  if (o.head) p.push(`head=${q(`${slug(c).split('/')[0]}:${o.head}`)}`);
  if (o.base) p.push(`base=${q(o.base)}`);
  const by = o.author && login(o.author, c).toLowerCase();
  const keep = (x) => (state !== 'merged' || x.merged_at) && (!o.draft || x.draft) && (!by || (x.user && x.user.login.toLowerCase() === by));
  return pages(`${c.repo}/pulls?${p.join('&')}`, { limit: LIMIT(o), keep });
}

function prOf(ref, c) {
  const n = /(?:^|\/pull\/|#)(\d+)$/.exec(ref || '');
  if (n) return api(`${c.repo}/pulls/${n[1]}`);
  const head = ref || execFileSync('git', ['branch', '--show-current'], { encoding: 'utf8', windowsHide: true }).trim();
  const [hit] = prList({ head, state: 'all', limit: 1 }, c);
  if (!hit) throw new Error(`no pull requests found for branch "${head}"`);
  return api(`${c.repo}/pulls/${hit.number}`);
}

const issueOf = (ref, c) => {
  const n = /(?:^|\/issues\/|#)(\d+)$/.exec(ref || '');
  if (!n) throw new Refused('issue view needs a number');
  return api(`${c.repo}/issues/${n[1]}`);
};

const line = (x) => `${x.number}\t${prState(x)}\t${x.title}\t${(x.labels || []).map((l) => l.name).join(', ')}\t${x.updated_at}`;
const page = (x) => `title:\t${x.title}\nstate:\t${prState(x)}\nauthor:\t${x.user && x.user.login}\nlabels:\t${(x.labels || []).map((l) => l.name).join(', ')}\nmilestone:\t${x.milestone ? x.milestone.title : ''}\nnumber:\t${x.number}\nurl:\t${x.html_url}\n--\n${x.body || ''}`;

/** @returns {string} what gh would print */
function run(argv, { warn = (m) => process.stderr.write(`gh-rest: ${m}\n`) } = {}) {
  const [noun, verb, ...rest] = argv;
  const { pos, o } = parse(rest);
  const c = { repo: o.repo ? `repos/${o.repo.replace(/^https:\/\/github\.com\//, '')}` : 'repos/{owner}/{repo}', warn };
  const fields = o.json ? o.json.split(',').map((f) => f.trim()).filter(Boolean) : null;
  const many = (list, spec, text = line) => (fields ? JSON.stringify(pick(list, spec, fields, c)) : list.map(text).join('\n'));
  const one = (x, spec, text = page) => (fields ? JSON.stringify(pick([x], spec, fields, c)[0]) : text(x));
  let out;
  switch (`${noun} ${verb}`) {
    case 'issue list': out = many(issueList(o, c), ISSUE); break;
    case 'issue view': {
      const x = issueOf(pos[0], c);
      out = one(x, ISSUE);
      if (!fields && o.comments) out += COMMON.comments(x, c).map((k) => `\n--\n${k.author && k.author.login} (${k.createdAt}):\n${k.body}`).join('');
      break;
    }
    case 'pr list': out = many(prList(o, c), PR); break;
    case 'pr view': out = one(prOf(pos[0], c), PR); break;
    case 'pr checks': out = many(checks(prOf(pos[0], c).head.sha, c), CHECK, (k) => `${k.name}\t${k.bucket}\t${k.link}`); break;
    case 'pr edit': {
      const n = prOf(pos[0], c).number;
      if (o['add-assignee']) api(`${c.repo}/issues/${n}/assignees`, { method: 'POST', body: { assignees: o['add-assignee'].map((v) => login(v, c)) } });
      if (o['add-reviewer']) api(`${c.repo}/pulls/${n}/requested_reviewers`, { method: 'POST', body: { reviewers: o['add-reviewer'] } });
      out = '';
      break;
    }
    case 'label list': {
      const all = pages(`${c.repo}/labels`, { limit: o.search ? 10000 : LIMIT(o) });
      const s = (o.search || '').toLowerCase();
      out = many(all.filter((l) => !s || `${l.name} ${l.description || ''}`.toLowerCase().includes(s)).slice(0, LIMIT(o)), LABEL, (l) => `${l.name}\t${l.description || ''}\t#${l.color}`);
      break;
    }
    case 'repo view': out = one(api(pos[0] ? `repos/${pos[0]}` : c.repo), REPO, (x) => `name:\t${x.full_name}\ndescription:\t${x.description || ''}`); break;
    default: throw new Refused(`\`gh ${noun || ''} ${verb || ''}\` has no REST translation here. Use gh api.\n\n${HELP}`);
  }
  return o.jq ? jq(out, o.jq) : out;
}

function jq(json, filter) {
  const r = spawnSync('jq', ['-r', '-c', filter], { input: json, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  if (r.error) throw new Error('--jq needs the jq program; read the JSON without it');
  if (r.status !== 0) throw new Error(r.stderr.trim());
  return r.stdout.replace(/\n$/, '');
}

if (require.main === module) {
  process.stdout.on('error', () => process.exit(0)); // `| head` closed the pipe
  const argv = process.argv.slice(2);
  if (!argv.length || argv.includes('--help')) { process.stdout.write(`${HELP}\n`); process.exit(0); }
  try {
    const out = run(argv);
    if (out) process.stdout.write(`${out}\n`);
  } catch (e) {
    const said = String((e && e.stderr) || (e && e.message) || e).trim();
    process.stderr.write(`gh-rest: ${said}\n${e instanceof Refused ? '' : 'GitHub did not answer: the result is unknown, not empty.\n'}`);
    process.exitCode = 1;
  }
}

module.exports = { run, parse };
