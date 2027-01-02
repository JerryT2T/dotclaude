/**
 * What the mod does by itself in a Claude Projects thread, instead of an
 * instruction the model has to relay (concept 20261221-2315-mods-in-threads):
 *
 *   - the status head of the thread's title: at a prompt, while the session
 *     waits on the person, when a turn ends without a card, on resolve
 *   - posting the completion card's widget
 *
 * The parsing half is pure. The calling half goes through `$.mcp.call` on the
 * thread server; a failed call leaves the hook text / tool result untouched, so
 * the model does the step as before. A card post without an answer is not a
 * failed one (#1438): the thread is read for the card before anybody posts again.
 */
import type { EngineInterface } from 'claude-code'

import { homeDir } from './gate'

/** The thread server's key, as `/mcp` lists it (tools: `mcp__hearthbot__*`). */
export const THREAD_SERVER = 'hearthbot'
const RENAME = 'mcp__hearthbot__rename_thread'
/** A thread call that has not answered by then is `unknown`: it may still arrive. */
export const THREAD_CALL_TIMEOUT_MS = 8_000
const READ = 'mcp__hearthbot__read_thread'
/** An unconfirmed card post: how often the thread is read for it, and the pause before each read. */
export const CARD_CHECKS = 3
export const CARD_CHECK_PAUSE_MS = 2_000
/** One read may take this long; with the post's own limit the whole stays well below the engine's limit for a hook. */
export const CARD_READ_TIMEOUT_MS = 2_500
/** The thread server's clock against this one. */
const CLOCK_SKEW_MS = 60_000
const SAME_CARD_SKEW_MS = 5 * 60_000

// --- pure -------------------------------------------------------------------

const JSON_STRING = String.raw`"(?:[^"\\]|\\.)*"`
const TITLE_WORK_RE = new RegExp(
  String.raw`\[prompt\.flow\.title-work\] Project thread, once: ${RENAME} \{title:(${JSON_STRING})\} in the SAME message[^\n]*\n[^\n]*\n[^\n]*Do not mention this to the person\.\n*`,
)
const CARD_TITLE_RE = new RegExp(String.raw`^\[THREAD TITLE[^\n]*\nProject thread, once: ${RENAME} \{title:(${JSON_STRING})\}`, 'm')
const WIDGET_CODE_RE = /----- widget_code -----\n([\s\S]*?)\n----- end widget_code -----/
const WIDGET_TEXT_RE = new RegExp(String.raw`EXACTLY the widget_code block below \(verbatim\)\}, text (${JSON_STRING})\. That post is this turn's result reply`)

function unquote(s: string | undefined): string {
  if (!s) return ''
  try {
    const v = JSON.parse(s) as unknown
    return typeof v === 'string' ? v : ''
  } catch {
    return ''
  }
}

/** The title the title hook asks for in one context text, and that text without the request. Null: no exact title in it. */
export function titleRequest(context: string): { title: string; rest: string } | null {
  const m = TITLE_WORK_RE.exec(context)
  const title = unquote(m?.[1])
  return m && title ? { title, rest: context.slice(0, m.index) + context.slice(m.index + m[0].length) } : null
}

export type ThreadCard = { code: string; text: string; title: string }

/** The card a render result asks the model to post in the thread; null for any other result (Desktop card, refusal). */
export function threadCardFrom(result: unknown): ThreadCard | null {
  if (typeof result !== 'string' || !result.includes('Project thread: the card is the visual card widget')) return null
  const code = WIDGET_CODE_RE.exec(result)?.[1] ?? ''
  const text = unquote(WIDGET_TEXT_RE.exec(result)?.[1])
  return code && text ? { code, text, title: unquote(CARD_TITLE_RE.exec(result)?.[1]) } : null
}

/** A bracketed block of the render result, up to the next block of the same kind. */
function block(result: string, head: string): string {
  const from = result.indexOf(`[${head}`)
  if (from < 0) return ''
  const next = result.slice(from + 1).search(/\n\[[A-Z][A-Z ]+ — /)
  return result.slice(from, next < 0 ? undefined : from + 1 + next).trim()
}

/** What the model reads instead of the widget once the mod has posted it: only the steps that are still its own. */
export function postedCardResult(result: string, card: ThreadCard, renamed: boolean): string {
  return [
    `[CARD POSTED — DO NOT OUTPUT THIS BLOCK]\nThe devops plugin has already posted this turn's completion card in the thread: ${card.text}\n` +
      'Do not post it again: no post_widget, no post_message with the card, no second summary. Still yours, only where it applies: ' +
      'bring the progress checklist to its end state; files the turn delivers go in one post_message with attached_outputs and a one-line text; ' +
      'then the blocks below. End the turn with set_thread_resolved or no_reply_needed.',
    block(result, 'CARD SIZE'),
    renamed ? '' : block(result, 'THREAD TITLE'),
    block(result, 'CARD DECISION'),
    block(result, 'COORDINATOR STATUS'),
    block(result, 'THREAD RESOLVE'),
  ]
    .filter(Boolean)
    .join('\n\n')
}

/** The result for the model when nobody could tell whether the mod's post arrived: look first, then post. */
export function unconfirmedCardResult(result: string, card: ThreadCard): string {
  return (
    `[CARD POST UNCONFIRMED — DO NOT OUTPUT THIS BLOCK]\nThe devops plugin already sent this card to the thread and got no answer, so it may be there. ` +
    `BEFORE you post it: ${READ} {limit: 10, full_bodies: true}. A widget message of this turn with the text ${JSON.stringify(card.text)} IS this card: ` +
    `then do not post it again and do only the other steps below. Only when it is absent, post it as described.\n\n${result}`
  )
}

/** Whether a `read_thread` answer holds this card, posted since `since` (ms). Null: the answer cannot be read. */
export function cardInThread(answer: string, card: ThreadCard, since: number): boolean | null {
  let messages: unknown
  try {
    messages = (JSON.parse(answer.slice(answer.indexOf('{"'), answer.lastIndexOf('}') + 1)) as { messages?: unknown }).messages
  } catch {
    return null
  }
  if (!Array.isArray(messages)) return null
  return messages.some((m: { body?: unknown; created_at?: unknown } | null) => {
    if (typeof m?.body !== 'string' || !m.body.includes('completion_card_body')) return false
    try {
      const w = JSON.parse(m.body) as { kind?: unknown; text?: unknown; input?: { widget_code?: unknown } }
      if (w.kind !== 'widget' || w.text !== card.text) return false
      const at = Date.parse(String(m.created_at))
      // The same code proves the post unless it is clearly from before: the same card can end two turns.
      if (w.input?.widget_code === card.code) return !(at < since - SAME_CARD_SKEW_MS)
      return at >= since - CLOCK_SKEW_MS
    } catch {
      return false
    }
  })
}

/** An MCP tool's record with its text replaced, in the shape it came in; undefined for a shape not known here. */
export function withText(record: unknown, text: string): unknown {
  const blocks = [{ type: 'text', text }]
  if (typeof record === 'string') return text
  if (Array.isArray(record)) return blocks
  if (record && typeof record === 'object' && Array.isArray((record as { content?: unknown }).content)) return { ...record, content: blocks }
  return undefined
}

const HEAD_RE = /^(🔗\s+)?(⏳|👉|🟩|🟥|🟦|🧘|🔥)(\s*➜\s*\S+\s+)(.+)$/u

/** `title` with its status glyph replaced (activity icon and name stay); null without a devops head or when already right. */
export function withStatus(title: string | null | undefined, glyph: string): string | null {
  const m = HEAD_RE.exec(title || '')
  if (!m || m[2] === glyph) return null
  return `${m[1] || ''}${glyph}${m[3]}${m[4]}`
}

/** `⏳ ➜ 🔗 X`: the thread's own part is done, the rest runs in another one (#1479). That head stays when the turn ends. */
export function waitsForThread(title: string | null | undefined): boolean {
  return /^(🔗\s+)?⏳\s*➜\s*🔗\s/u.test(title || '')
}

export function statusOf(title: string | null | undefined): string | null {
  return HEAD_RE.exec(title || '')?.[2] ?? null
}

/** `title` with a paused head (hooks/lib/title-scheme.js `paused-*`): the thread stopped, work is open. Null without a devops head. */
export function pausedTitle(title: string | null | undefined, icon = '✋'): string | null {
  const m = HEAD_RE.exec(title || '')
  return m ? `${m[1] || ''}👉 ➜ ${icon} ${m[4]}` : null
}

/** The working head for a paused title (`👉 ➜ ✋ X` → `⏳ ➜ 🤖 X`); null for any other. */
export function resumedTitle(title: string | null | undefined): string | null {
  const m = HEAD_RE.exec(title || '')
  return m && m[2] === '👉' && /^\s*➜\s*(?:✋|🔋)\s+$/u.test(m[3]) ? `${m[1] || ''}⏳ ➜ 🤖 ${m[4]}` : null
}

/** The task id of a shell call that runs on in the background (asked for, or moved there at its timeout); null else. */
export function backgroundTaskId(result: unknown): string | null {
  const rec = (result as { result?: { backgroundTaskId?: unknown } } | null | undefined)?.result
  const id = rec && typeof rec === 'object' ? rec.backgroundTaskId : null
  return typeof id === 'string' && id ? id : null
}

/** Whether a progress checklist still has a step in progress (✱) or not started (○). */
export function hasOpenStep(checklist: unknown): boolean {
  return typeof checklist === 'string' && /^\s*[✱○]/mu.test(checklist)
}

/** Where the thread's title is recorded for the hooks (hooks/lib/project-thread.js `modTitle`). */
export function threadTitleFile(home: string, sid: string): string {
  return `${home}/.claude/devops-band/thread-title-${String(sid).replace(/[^\w.-]/g, '_')}.json`
}

// --- effects ----------------------------------------------------------------

/** confirmed: the server said yes; failed: it said no; unknown: no answer in time, or the call broke off. */
export type CallOutcome = 'confirmed' | 'failed' | 'unknown'
type Started = { outcome: Promise<CallOutcome>; late: () => CallOutcome; text: () => string; error: () => string }

function wait($: EngineInterface, ms: number): Promise<void> {
  return new Promise(resolve => {
    try {
      $.clock.after(ms, () => resolve())
    } catch {
      resolve()
    }
  })
}

/** Starts one call on the thread server. `outcome` settles within the timeout; `late` is what the call has said by now. */
function startCall($: EngineInterface, tool: string, args: Record<string, unknown>, timeoutMs = THREAD_CALL_TIMEOUT_MS): Started {
  let said: CallOutcome = 'unknown'
  let text = ''
  let error = ''
  const outcome = new Promise<CallOutcome>(resolve => {
    let timer: { cancel: () => void } | null = null
    const done = (o: CallOutcome) => {
      said = o
      timer?.cancel()
      resolve(o)
    }
    const broke = (err: unknown) => {
      error = String((err as { message?: unknown })?.message ?? err).slice(0, 200)
      done('unknown')
    }
    try {
      timer = $.clock.after(timeoutMs, () => resolve('unknown'))
    } catch {
      /* no timer: the call decides alone */
    }
    try {
      $.mcp.call(THREAD_SERVER, tool, args).then(r => {
        const content = (r as { content?: unknown } | undefined)?.content
        text = Array.isArray(content) ? content.map(c => String((c as { text?: unknown })?.text ?? '')).join('') : typeof content === 'string' ? content : ''
        done(r && r.isError !== true ? 'confirmed' : 'failed')
      }, broke)
    } catch (err) {
      broke(err)
    }
  })
  return { outcome, late: () => said, text: () => text, error: () => error }
}

/** One call on the thread server: true only for a confirmed success. Never throws, never waits past the timeout. */
async function callThread($: EngineInterface, tool: string, args: Record<string, unknown>): Promise<boolean> {
  return (await startCall($, tool, args).outcome) === 'confirmed'
}

/** The title this session last gave its thread, by the mod or by the model; null when none is on record. */
export async function threadTitle($: EngineInterface): Promise<string | null> {
  try {
    const home = await homeDir($)
    const v = JSON.parse(await $.fs.read(threadTitleFile(home, await $.session.id()))) as { title?: unknown }
    return typeof v.title === 'string' && v.title ? v.title : null
  } catch {
    return null
  }
}

/** Records the title so the hooks and the next prompt know it; best effort. */
export async function recordThreadTitle($: EngineInterface, title: string): Promise<void> {
  try {
    const home = await homeDir($)
    if (!home || !title) return
    await $.fs.write(threadTitleFile(home, await $.session.id()), JSON.stringify({ title, at: await $.clock.now() }))
  } catch {
    /* the hooks then read the model's last rename from the transcript */
  }
}

/** The hooks found that the thread list ignores this session's titles (hooks/lib/project-thread.js `titleDeaf`, #1497). */
async function titleDeaf($: EngineInterface): Promise<boolean> {
  try {
    const file = threadTitleFile(await homeDir($), await $.session.id()).replace('/thread-title-', '/thread-deaf-')
    return Boolean(await $.fs.read(file))
  } catch {
    return false
  }
}

export async function renameThread($: EngineInterface, title: string): Promise<boolean> {
  if (await titleDeaf($)) return false
  const ok = await callThread($, 'rename_thread', { title })
  if (ok) await recordThreadTitle($, title)
  return ok
}

/** What became of a card post; `row` is its line for the log. */
export type CardPost = { posted: 'yes' | 'no' | 'unknown'; row: { call: CallOutcome; answeredMs: number; checks: number; ms: number; error?: string } }

/**
 * Posts the card. No answer is not a failure: the post may have landed, or land in a moment. The thread is then read
 * for the card until it is there, the late answer comes, or the checks are used up (`unknown`: the model looks again).
 */
export async function postThreadCard($: EngineInterface, card: ThreadCard): Promise<CardPost> {
  const from = await $.clock.now()
  const call = startCall($, 'post_widget', { widget: 'show_widget', input: { title: 'completion_card_body', widget_code: card.code }, text: card.text })
  const first = await call.outcome
  const answeredMs = (await $.clock.now()) - from
  let checks = 0
  let found = false
  while (first === 'unknown' && !found && call.late() === 'unknown' && checks < CARD_CHECKS) {
    await wait($, CARD_CHECK_PAUSE_MS)
    checks++
    const read = startCall($, 'read_thread', { limit: 10, full_bodies: true }, CARD_READ_TIMEOUT_MS)
    found = (await read.outcome) === 'confirmed' && cardInThread(read.text(), card, from) === true
  }
  const said = first === 'unknown' ? call.late() : first
  return {
    posted: found || said === 'confirmed' ? 'yes' : said === 'failed' ? 'no' : 'unknown',
    row: { call: first, answeredMs, checks, ms: (await $.clock.now()) - from, ...(call.error() ? { error: call.error() } : {}) },
  }
}
