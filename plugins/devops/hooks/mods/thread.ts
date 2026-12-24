/**
 * What the mod does by itself in a Claude Projects thread, instead of an
 * instruction the model has to relay (concept 20261221-2315-mods-in-threads):
 *
 *   - the status head of the thread's title: at a prompt, while the session
 *     waits on the person, when a turn ends without a card, on resolve
 *   - posting the completion card's widget
 *
 * The parsing half is pure. The calling half goes through `$.mcp.call` on the
 * thread server; every failure answers `false`, and the caller then leaves the
 * hook text / tool result untouched, so the model does the step as before.
 */
import type { EngineInterface } from 'claude-code'

import { homeDir } from './gate'

/** The thread server's key, as `/mcp` lists it (tools: `mcp__hearthbot__*`). */
export const THREAD_SERVER = 'hearthbot'
const RENAME = 'mcp__hearthbot__rename_thread'
/** A thread call that has not answered by then counts as failed. */
export const THREAD_CALL_TIMEOUT_MS = 8_000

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
    renamed ? '' : block(result, 'THREAD TITLE'),
    block(result, 'CARD DECISION'),
    block(result, 'COORDINATOR STATUS'),
    block(result, 'THREAD RESOLVE'),
  ]
    .filter(Boolean)
    .join('\n\n')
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

export function statusOf(title: string | null | undefined): string | null {
  return HEAD_RE.exec(title || '')?.[2] ?? null
}

/** `title` with a paused head (hooks/lib/title-scheme.js `paused-*`): the thread stopped, work is open. Null without a devops head. */
export function pausedTitle(title: string | null | undefined, icon = '✋'): string | null {
  const m = HEAD_RE.exec(title || '')
  return m ? `${m[1] || ''}👉 ➜ ${icon} ${m[4]}` : null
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

/** One call on the thread server: true only for a confirmed success. Never throws, never waits past the timeout. */
async function callThread($: EngineInterface, tool: string, args: Record<string, unknown>): Promise<boolean> {
  try {
    return await new Promise<boolean>((resolve, reject) => {
      let timer: { cancel: () => void } | null = null
      try {
        timer = $.clock.after(THREAD_CALL_TIMEOUT_MS, () => resolve(false))
      } catch {
        /* no timer: the call decides alone */
      }
      $.mcp.call(THREAD_SERVER, tool, args).then(
        r => {
          timer?.cancel()
          resolve(!!r && r.isError !== true)
        },
        err => {
          timer?.cancel()
          reject(err)
        },
      )
    })
  } catch {
    return false
  }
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

export async function renameThread($: EngineInterface, title: string): Promise<boolean> {
  const ok = await callThread($, 'rename_thread', { title })
  if (ok) await recordThreadTitle($, title)
  return ok
}

export function postThreadCard($: EngineInterface, card: ThreadCard): Promise<boolean> {
  return callThread($, 'post_widget', { widget: 'show_widget', input: { title: 'completion_card_body', widget_code: card.code }, text: card.text })
}
