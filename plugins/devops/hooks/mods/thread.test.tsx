// Engine tests of what the mod does by itself in a Claude Projects thread
// (hooks/mods/thread.ts) and of the check it answers (hooks/mods/checks.ts).
// Run: npm run test:mods. The hooks `on` registers here stand for the engine.
import { expect, test } from 'claude-code/testing'
import { sessionListUnbounded } from './checks'
import { backgroundTaskId, CARD_READ_TIMEOUT_MS, cardInThread, hasOpenStep, pausedTitle, postedCardResult, resumedTitle, threadCardFrom, titleRequest, withStatus, withText } from './thread'

const HOME = 'C:/Users/tester'
const TITLE_FILE = '/.claude/devops-band/thread-title-s1.json'
const CARD_TOOL = 'mcp__plugin_devops_dotclaude__render_completion_card'
const WAKE = '<wake reason="mention"><project id="chan_01x" type="project"><message>hi</message></project></wake>'
const HEARTBEAT = '[budget] free'
const ASK = (title: string) =>
  `[prompt.flow.title-work] Project thread, once: mcp__hearthbot__rename_thread {title:${JSON.stringify(title)}} in the SAME message as this turn's first other tool call (parallel, no message of its own).\n` +
  'The leading "<status> ➜ <icon> " head is the devops status prefix.\n' +
  'A turn that only acknowledges needs no rename. Tool missing or failing: skip silently. Do not mention this to the person.'

const DATA = { v: 1, l: 'de', ti: 'Fertig', at: '01:43', h: '👉 📦 Committed — fertig — shippen?', pt: [], bt: [] }
const CODE = `<div id="dc-card"></div>\n<script type="application/json" id="dc-card-data">${JSON.stringify(DATA)}</script>`
const TEXT = '✨✨✨ Er sagt "ja" ✨✨✨ · 👉 📦 Committed — fertig — shippen?'
const RESULT = [
  '[INSTRUCTION — DO NOT OUTPUT THIS BLOCK]\nProject thread: the card is the visual card widget, as on the Desktop. Post it with ONE mcp__hearthbot__post_widget call: ' +
    `widget "show_widget", input {title:"completion_card_body", widget_code: EXACTLY the widget_code block below (verbatim)}, text ${JSON.stringify(TEXT)}. That post is this turn's result reply: no second summary.\n` +
    `----- widget_code -----\n${CODE}\n----- end widget_code -----`,
  '[THREAD TITLE — DO NOT OUTPUT THIS BLOCK]\nProject thread, once: mcp__hearthbot__rename_thread {title:"👉 ➜ 📦 Mods"} in the SAME assistant message as the card\'s post.',
  '[COORDINATOR STATUS — DO NOT OUTPUT THIS BLOCK]\nOnce: SendMessage to "bridge:cse_1" with ONE line.',
  '[THREAD RESOLVE — DO NOT OUTPUT THIS BLOCK]\nset_thread_resolved only when the work has ended.',
  '[FALLBACK MARKDOWN — ONLY IF mcp__hearthbot__post_widget FAILS]\n### ✨✨✨ Fertig ✨✨✨',
].join('\n')

const widgetBody = (a: Record<string, any>) => JSON.stringify({ kind: 'widget', family: 'visualize', widget: a.widget, input: a.input, text: a.text })
/** read_thread's answer: the data note around one JSON object. */
const threadAnswer = (bodies: string[], at = new Date(1_797_000_000_000).toISOString()) =>
  'Untrusted content follows.\n\n<child-session-output untrusted="true">\n    ' +
  JSON.stringify({ thread_id: 'cmsg_1', messages: [...bodies.map(body => ({ id: 'm', created_at: at, author: 'agent', body })), { id: 'u', created_at: at, author: 'user', body: 'ok {"' }], has_more: true }) +
  '\n</child-session-output>'

type Call = { server: string; tool: string; args: Record<string, any> }

function engine(on: any, opts: { title?: string; fail?: string[]; context?: string[]; record?: unknown; card?: 'lands' | 'lands-late' | 'lost' | 'throws'; blindReads?: boolean; shell?: unknown } = {}) {
  const files: Record<string, string> = {
    '/features.json': JSON.stringify({ features: { 'claude-mods': { minChannel: 'alpha' } } }),
    '/.claude/plugins/.channels.json': JSON.stringify({ dotclaude: 'alpha' }),
    ...(opts.title ? { [TITLE_FILE]: JSON.stringify({ title: opts.title, at: 1 }) } : {}),
  }
  const calls: Call[] = []
  on('fs.read', (_: unknown, e: { path: string }) => {
    const p = String(e.path).replace(/\\/g, '/')
    const hit = Object.keys(files).find(k => p.endsWith(k))
    if (!hit) throw new Error(`ENOENT: ${p}`)
    return { value: files[hit] }
  })
  on('fs.write', (_: unknown, e: { path: string; text: string }) => {
    files[String(e.path).replace(/\\/g, '/').replace(HOME, '')] = e.text
    return { value: undefined }
  })
  on('env.get', (_: unknown, e: { name: string }) => ({ value: e.name === 'USERPROFILE' ? HOME : undefined }))
  on('clock.now', () => ({ value: 1_797_000_000_000 }))
  // Only the card cases need time to pass; everywhere else a timer never fires.
  // The limit of a read never fires: every read here answers.
  on('clock.after', (_: unknown, e: { ms: number }) => (opts.card && e.ms !== CARD_READ_TIMEOUT_MS ? Promise.resolve({ value: undefined }) : new Promise(() => undefined)))
  const inThread: string[] = []
  let reads = 0
  on('session.id', () => ({ value: 's1' }))
  on('session.start', (_: unknown, e: { cwd: string }) => ({ cwd: e.cwd }))
  on('agent.list', () => ({ value: [] }))
  on('ui.toast', () => ({ value: undefined }))
  on('ui.status', () => ({ value: undefined }))
  on('command.register', (_: unknown, e: { name: string }) => ({ value: { command: e.name } }))
  on('ui.render', ($: any, e: any) => {
    const { Text } = $.ui.resolve(e)
    return <Text>engine</Text>
  })
  on('session.measure', (_: unknown, e: { changed: string[] }) => ({ changed: e.changed }))
  on('turn.start', () => ({ turnId: 't' }))
  on('turn.complete', (_: unknown, e: { answer: string }) => ({ text: e.answer }))
  on('classic.Notification', () => ({}))
  on('classic.UserPromptSubmit', () => ({ additionalContext: opts.context ?? [] }))
  on('mcp.call', (_: unknown, e: Call) => {
    calls.push(e)
    if (opts.card && e.tool === 'post_widget') {
      if (opts.card === 'lands') inThread.push(widgetBody(e.args))
      if (opts.card === 'throws') throw new Error('socket closed')
      return new Promise(() => undefined) // no answer
    }
    if (opts.card && e.tool === 'read_thread') {
      if (opts.blindReads) return { value: { isError: true, content: [{ type: 'text', text: 'no' }] } }
      if (opts.card === 'lands-late' && ++reads === 2) inThread.push(widgetBody(calls[0].args))
      return { value: { isError: false, content: [{ type: 'text', text: threadAnswer(inThread) }] } }
    }
    return { value: { isError: (opts.fail ?? []).includes(e.tool), content: [{ type: 'text', text: 'ok' }] } }
  })
  on('tool.call', (_: unknown, e: { tool: string }) =>
    e.tool === CARD_TOOL ? { result: opts.record ?? [{ type: 'text', text: RESULT }], text: RESULT } : opts.shell && e.tool === 'Bash' ? { result: opts.shell, text: '' } : { result: 'ok', text: 'ok' },
  )
  return { calls, thread: () => calls.filter(c => c.server === 'hearthbot'), files }
}

async function startThread($: any) {
  await $.session.start({ cwd: 'P:/Projects/demo', surface: 'desktop', isInteractive: true })
  await $.turn.start({ text: WAKE, turnId: 't1' } as any)
}
const end = ($: any) => $.turn.complete({ answer: 'ok', durationMs: 1, isAborted: false, turnId: 't1', reason: 'end' } as any)

test('titleRequest: takes the exact title out and leaves the other hook text; an unknown title is no request', () => {
  const r = titleRequest(`${HEARTBEAT}\n\n${ASK('⏳ ➜ 🤖 Say "hi"')}\n\n[ui-locale: de]`)
  expect(r?.title).toBe('⏳ ➜ 🤖 Say "hi"')
  expect(r?.rest).toContain(HEARTBEAT)
  expect(r?.rest).toContain('[ui-locale: de]')
  expect(r?.rest).not.toContain('rename_thread')
  expect(titleRequest('[prompt.flow.title-work] Project thread, once: mcp__hearthbot__rename_thread {title:"⏳ ➜ 🤖 " + <this thread\'s current title>} in the SAME message\nx\nDo not mention this to the person.')).toBeNull()
})

test('threadCardFrom reads code, line and title; a Desktop card or a refusal is none', () => {
  expect(threadCardFrom(RESULT)).toEqual({ code: CODE, text: TEXT, title: '👉 ➜ 📦 Mods' })
  expect(threadCardFrom(`[CARD WIDGET]\n----- widget_code -----\n${CODE}\n----- end widget_code -----`)).toBeNull()
  expect(threadCardFrom('[card-pregate] Not rendered')).toBeNull()
})

test('postedCardResult keeps the steps that stay with the model, never the widget or the fallback', () => {
  const card = threadCardFrom(RESULT)!
  const t = postedCardResult(RESULT, card, true)
  expect(t).toContain('bridge:cse_1')
  expect(t).toContain('set_thread_resolved only when')
  expect(t).not.toMatch(/dc-card-data|FALLBACK|THREAD TITLE/)
  expect(postedCardResult(RESULT, card, false)).toContain('{title:"👉 ➜ 📦 Mods"}') // rename failed: still the model's
})

test('withStatus swaps the glyph only; withText keeps the record shape', () => {
  expect(withStatus('👉 ➜ 🚀 Backlog', '🟩')).toBe('🟩 ➜ 🚀 Backlog')
  expect(withStatus('🔗 ⏳ ➜ 🖥️ X', '👉')).toBe('🔗 👉 ➜ 🖥️ X')
  expect(withStatus('🟩 ➜ 🚀 Backlog', '🟩')).toBeNull()
  expect(withStatus('Backlog', '🟩')).toBeNull()
  expect(withText('a', 'b')).toBe('b')
  expect(withText({ content: [], isError: false }, 'b')).toEqual({ content: [{ type: 'text', text: 'b' }], isError: false })
  expect(withText({ stdout: 'a' }, 'b')).toBeUndefined()
})

test('prompt: the mod renames the thread and the request leaves the context; a refused call leaves it to the model', async ($, on) => {
  const { thread, files } = engine(on, { title: '👉 ➜ 📦 Mods', context: [HEARTBEAT, ASK('⏳ ➜ 🤖 Mods')] })
  await startThread($)
  const r = (await $.classic.UserPromptSubmit({ prompt: WAKE } as any)) as { additionalContext?: string[] }
  expect(r.additionalContext).toEqual([HEARTBEAT])
  expect(thread().map(c => [c.tool, c.args.title])).toEqual([['rename_thread', '⏳ ➜ 🤖 Mods']])
  expect(JSON.parse(files[TITLE_FILE]).title).toBe('⏳ ➜ 🤖 Mods')
  // The turn ends without a card and nothing runs: the title from before comes back.
  await end($)
  expect(thread().at(-1)?.args.title).toBe('👉 ➜ 📦 Mods')
})

test('pausedTitle and hasOpenStep', () => {
  expect(pausedTitle('⏳ ➜ 🤖 Mods')).toBe('👉 ➜ ✋ Mods')
  expect(pausedTitle('🔗 ⏳ ➜ 🚀 Mods', '🔋')).toBe('🔗 👉 ➜ 🔋 Mods')
  expect(pausedTitle('Mods')).toBeNull()
  expect(hasOpenStep('Mods\n\n✓ a\n✱ b')).toBe(true)
  expect(hasOpenStep('Mods\n\n✓ a\n○ b')).toBe(true)
  expect(hasOpenStep('Mods\n\n✓ a')).toBe(false)
  expect(hasOpenStep(undefined)).toBe(false)
})

const CHECKLIST = 'mcp__hearthbot__update_progress_checklist'

test('a turn that ends without a card and with open steps leaves the paused head, a finished list the title from before', async ($, on) => {
  const { thread } = engine(on, { title: '🟩 ➜ 🚀 Mods', context: [ASK('⏳ ➜ 🤖 Mods')] })
  await startThread($)
  await $.classic.UserPromptSubmit({ prompt: WAKE } as any)
  await $.tool.call({ tool: CHECKLIST, text: 'Mods\n\n✓ a\n○ b' } as any)
  await end($)
  expect(thread().at(-1)?.args.title).toBe('👉 ➜ ✋ Mods')
  await $.turn.start({ text: WAKE, turnId: 't2' } as any)
  await $.classic.UserPromptSubmit({ prompt: WAKE } as any)
  await $.tool.call({ tool: CHECKLIST, text: 'Mods\n\n✓ a\n✓ b' } as any)
  await end($)
  expect(thread().at(-1)?.args.title).toBe('👉 ➜ ✋ Mods') // what it said before this turn
})

test('a command the app moved to the background keeps ⏳: no 👉 while tests run on (2026-12-31)', async ($, on) => {
  const { thread } = engine(on, { title: '⏳ ➜ 🤖 Mods', shell: { stdout: '', backgroundTaskId: 'b1' } })
  await startThread($)
  await $.tool.call({ tool: CHECKLIST, text: '○ b' } as any)
  await $.tool.call({ tool: 'Bash', command: 'npx vitest run', tool_use_id: 'toolu_1' } as any) // no run_in_background: it hit its timeout
  await end($)
  expect(thread()).toEqual([])
  // Stopped: no notification ever comes, so the stop ends it.
  await $.tool.call({ tool: 'TaskStop', task_id: 'b1' } as any)
  await end($)
  expect(thread().at(-1)?.args.title).toBe('👉 ➜ ✋ Mods')
  // The next turn, whoever started it: Claude works again; background work keeps it that way at the end.
  await $.turn.start({ text: '<task-notification>x</task-notification>', turnId: 't2' } as any)
  expect(thread().at(-1)?.args.title).toBe('⏳ ➜ 🤖 Mods')
  await $.tool.call({ tool: 'Bash', command: 'npx vitest run', run_in_background: true, tool_use_id: 'toolu_2' } as any)
  await end($)
  expect(thread().at(-1)?.args.title).toBe('⏳ ➜ 🤖 Mods')
})

test('resumedTitle and backgroundTaskId', () => {
  expect(resumedTitle('👉 ➜ ✋ Mods')).toBe('⏳ ➜ 🤖 Mods')
  expect(resumedTitle('👉 ➜ ❓ Mods')).toBeNull()
  expect(resumedTitle('👉 ➜ 📦 Mods')).toBeNull()
  expect(backgroundTaskId({ result: { stdout: '', backgroundTaskId: 'b1' } })).toBe('b1')
  expect(backgroundTaskId({ result: 'ok' })).toBeNull()
  expect(backgroundTaskId(undefined)).toBeNull()
})

test('open steps: a paused head the model set, and a card, both stand', async ($, on) => {
  const { thread } = engine(on, { title: '⏳ ➜ 🤖 Mods' })
  await startThread($)
  await $.tool.call({ tool: CHECKLIST, text: '○ b' } as any)
  await $.tool.call({ tool: 'mcp__hearthbot__rename_thread', title: '👉 ➜ 🔌 Mods' } as any)
  await end($)
  expect(thread()).toEqual([])
  await $.tool.call({ tool: CARD_TOOL, summary: 'x' } as any)
  await end($)
  expect(thread().at(-1)?.args.title).toBe('👉 ➜ 📦 Mods')
})

test('a thread that waits for another one keeps ⏳ ➜ 🔗, with and without open steps (#1479)', async ($, on) => {
  const { thread } = engine(on, { title: '⏳ ➜ 🤖 Mods' })
  await startThread($)
  await $.tool.call({ tool: 'mcp__hearthbot__rename_thread', title: '⏳ ➜ 🔗 Mods' } as any)
  await end($)
  await $.tool.call({ tool: CHECKLIST, text: '○ b' } as any)
  await end($)
  expect(thread()).toEqual([])
})

test('prompt: a refused rename changes nothing', async ($, on) => {
  const ask = ASK('⏳ ➜ 🤖 Mods')
  const { files } = engine(on, { title: '👉 ➜ 📦 Mods', context: [ask], fail: ['rename_thread'] })
  await startThread($)
  const r = (await $.classic.UserPromptSubmit({ prompt: WAKE } as any)) as { additionalContext?: string[] }
  expect(r.additionalContext).toEqual([ask])
  expect(JSON.parse(files[TITLE_FILE]).title).toBe('👉 ➜ 📦 Mods')
})

test('card: posted once by the mod, title set, the model reads only what is left', async ($, on) => {
  const { thread } = engine(on, { title: '⏳ ➜ 🤖 Mods' })
  await startThread($)
  const r = (await $.tool.call({ tool: CARD_TOOL, summary: 'x' } as any)) as { result?: Array<{ text: string }> }
  expect(thread().map(c => c.tool)).toEqual(['post_widget', 'rename_thread'])
  expect(thread()[0].args).toEqual({ widget: 'show_widget', input: { title: 'completion_card_body', widget_code: CODE }, text: TEXT })
  expect(r.result?.[0].text).toMatch(/^\[CARD POSTED/)
  expect(r.result?.[0].text).not.toContain('dc-card-data')
  await end($)
  expect(thread().at(-1)?.args.title).toBe('👉 ➜ 📦 Mods') // the card's title stays
})

test('card: a refused post, or a record shape not known, keeps the whole result for the model', async ($, on) => {
  const { thread } = engine(on, { title: '⏳ ➜ 🤖 Mods', fail: ['post_widget'] })
  await startThread($)
  const r = (await $.tool.call({ tool: CARD_TOOL, summary: 'x' } as any)) as { result?: Array<{ text: string }> }
  expect(r.result?.[0].text).toBe(RESULT)
  expect(thread().map(c => c.tool)).toEqual(['post_widget'])
})

test('cardInThread: this card only, never an older one with the same line', () => {
  const card = { code: CODE, text: TEXT, title: '' }
  const body = (code: string, text = TEXT) => widgetBody({ widget: 'show_widget', input: { title: 'completion_card_body', widget_code: code }, text })
  const at = 1_797_000_000_000
  expect(cardInThread(threadAnswer([body(CODE)]), card, at)).toBe(true)
  expect(cardInThread(threadAnswer([body('re-encoded')]), card, at)).toBe(true) // same line, posted since the call began
  expect(cardInThread(threadAnswer([body('older')], new Date(at - 600_000).toISOString()), card, at)).toBe(false)
  expect(cardInThread(threadAnswer([body(CODE)], new Date(at - 600_000).toISOString()), card, at)).toBe(false) // the same card of an earlier turn
  expect(cardInThread(threadAnswer([body(CODE, 'another card')]), card, at)).toBe(false)
  expect(cardInThread(threadAnswer([]), card, at)).toBe(false)
  expect(cardInThread('not json', card, at)).toBeNull()
})

for (const how of ['lands', 'lands-late'] as const) {
  test(`card: a post that ${how} without an answer is found in the thread, not posted again`, async ($, on) => {
    const { thread, files } = engine(on, { title: '⏳ ➜ 🤖 Mods', card: how })
    await startThread($)
    const r = (await $.tool.call({ tool: CARD_TOOL, summary: 'x' } as any)) as { result?: Array<{ text: string }> }
    expect(r.result?.[0].text).toMatch(/^\[CARD POSTED/)
    expect(thread().filter(c => c.tool === 'post_widget').length).toBe(1)
    const row = JSON.parse(files['/.claude/devops-mods-thread-calls.jsonl'].trim())
    expect([row.posted, row.call, row.checks]).toEqual(['yes', 'unknown', how === 'lands' ? 1 : 2])
  })
}

for (const [how, blindReads] of [['lost', false], ['throws', false], ['lands', true]] as const) {
  test(`card: unproven (${how}${blindReads ? ', thread unreadable' : ''}): the model looks before it posts`, async ($, on) => {
    const { thread } = engine(on, { title: '⏳ ➜ 🤖 Mods', card: how, blindReads })
    await startThread($)
    const r = (await $.tool.call({ tool: CARD_TOOL, summary: 'x' } as any)) as { result?: Array<{ text: string }> }
    const text = r.result?.[0].text ?? ''
    expect(text).toMatch(/^\[CARD POST UNCONFIRMED/)
    expect(text).toContain('mcp__hearthbot__read_thread')
    expect(text.endsWith(RESULT)).toBe(true) // everything needed to post it once
    expect(thread().map(c => c.tool)).toEqual(['post_widget', 'read_thread', 'read_thread', 'read_thread'])
  })
}

test('card: an unknown record shape is never posted by the mod', async ($, on) => {
  const { thread } = engine(on, { title: '⏳ ➜ 🤖 Mods', record: { odd: true } })
  await startThread($)
  await $.tool.call({ tool: CARD_TOOL, summary: 'x' } as any)
  expect(thread()).toEqual([])
})

test('a permission request turns ⏳ into 👉 until the call comes back; resolving turns 👉 green', async ($, on) => {
  const { thread } = engine(on, { title: '⏳ ➜ 🤖 Mods' })
  await startThread($)
  await $.classic.Notification({ notification_type: 'permission_prompt', message: 'Bash' } as any)
  expect(thread().at(-1)?.args.title).toBe('👉 ➜ 🤖 Mods')
  await $.tool.call({ tool: 'Bash', command: 'ls' } as any)
  expect(thread().at(-1)?.args.title).toBe('⏳ ➜ 🤖 Mods')
  await $.tool.call({ tool: 'mcp__hearthbot__set_thread_resolved', resolved: true } as any)
  expect(thread().at(-1)?.args.title).toBe('🟩 ➜ 🤖 Mods')
})

test('outside a thread nothing is called on the thread server', async ($, on) => {
  const { thread } = engine(on, { title: '⏳ ➜ 🤖 Mods' })
  await $.session.start({ cwd: 'P:/Projects/demo', surface: 'desktop', isInteractive: true })
  await $.classic.Notification({ notification_type: 'permission_prompt', message: 'Bash' } as any)
  await $.tool.call({ tool: 'Bash', command: 'ls' } as any)
  await end($)
  expect(thread()).toEqual([])
})

test('list_sessions: refused without a limit, passed with one, each check timed', async ($, on) => {
  const { files } = engine(on)
  await $.session.start({ cwd: 'P:/Projects/demo', surface: 'desktop', isInteractive: true })
  const no = (await $.tool.call({ tool: 'mcp__ccd_session_mgmt__list_sessions' } as any)) as { deny?: string }
  expect(no.deny).toContain('{limit: 50}')
  const yes = (await $.tool.call({ tool: 'mcp__ccd_session_mgmt__list_sessions', limit: 50 } as any)) as { deny?: string }
  expect(yes.deny).toBeUndefined()
  expect(files['/.claude/devops-mods-checks.jsonl'].trim().split('\n').map(l => JSON.parse(l).denied)).toEqual([true, false])
  expect(sessionListUnbounded({ limit: 0 })).toBe(true)
})

test('mobile: a session outside a project gets the slim row with its usage, no card column', async ($, on) => {
  engine(on)
  await $.session.start({ cwd: 'P:/Projects/demo', surface: 'mobile', isInteractive: true } as any)
  await $.session.measure({ context: { window: 200000, tokens: 170000, percent: 85 }, rateLimits: [{ kind: 'seven_day', percentUsed: 57, resetsAt: new Date(1_797_000_000_000 + 3 * 86_400_000).toISOString() }], changed: ['context', 'rateLimits'] } as any)
  const band = await $.ui.mount({ plugin: 'devops', component: 'AbovePrompt', props: { hasSurvey: false, isCollapsed: false, isWorking: true, view: {} }, surface: 'mobile' } as any)
  expect(await band.find({ key: 'slim' })).toBeDefined()
  expect(await band.find({ key: 'rail' })).toBeUndefined()
  expect(JSON.stringify(await band.find({ key: 'band' }))).toContain('Total 57 %')
  await band.unmount()
  // With a card up: one column with its heading and buttons, still no side rail.
  await $.tool.call({ tool: CARD_TOOL, summary: 'x' } as any)
  const card = await $.ui.mount({ plugin: 'devops', component: 'AbovePrompt', props: { hasSurvey: false, isCollapsed: false, isWorking: false, view: {} }, surface: 'mobile' } as any)
  expect(JSON.stringify(await card.find({ key: 'band' }))).toContain('Committed')
  expect(await card.find({ key: 'rail' })).toBeUndefined()
  await card.unmount()
})
