/**
 * Keep the person's own words across a compaction checkpoint.
 *
 * `compaction-basic` replaces the shadowed span with one summarized user
 * message. That summary is a paraphrase, and since `0.3.0-rc.1` the instruction
 * behind it asks only for "important context, constraints, or user
 * preferences" — the two lines that told the summarizer to quote the person
 * verbatim where the exact wording matters, and to capture corrections
 * faithfully, are gone. The next compaction is told to merge rather than copy
 * forward, so a paraphrase is paraphrased again.
 *
 * This plugin reads the span a compaction drops, takes the messages the person
 * actually typed, and appends them unchanged as one companion message right
 * after the checkpoint. It writes no summary and asks the model nothing: the
 * words are copied, capped, and rebuilt from the newest span every time.
 *
 * @module @argszero/dsh-compaction-verbatim-guard
 */

import { randomUUID } from 'node:crypto'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'compaction-verbatim-guard'

/** Producer kind stamped on the durable message this plugin writes. */
const SOURCE_KIND = 'compaction-verbatim'

/** Characters a block needs before it is worth writing at all. */
const MIN_ROOM = 80

/** Compaction ids remembered as served, so one compaction writes one block. */
const MAX_SERVED = 64

/** Default character budget for one block. */
const DEFAULT_MAX_CHARS = 4000

/** Default number of messages one block may carry. */
const DEFAULT_MAX_MESSAGES = 12

/** What the loader entry may pass. */
export interface Config {
  /** `keep` appends the block; `off` mounts nothing at all. */
  mode?: 'keep' | 'off'
  /** Character budget for the whole block, newest message first. */
  maxChars?: number
  /** Most messages one block may carry. */
  maxMessages?: number
  /** One log line per block, and one warning per problem. */
  report?: boolean
}

/** Resolved configuration: every field present and validated. */
export interface Settings {
  readonly mode: 'keep' | 'off'
  readonly maxChars: number
  readonly maxMessages: number
  readonly report: boolean
}

/** One session event, as far as this plugin reads it. */
export interface EventLike {
  readonly seq: number
  readonly type: string
  readonly data?: unknown
}

/** The two session capabilities this plugin uses. */
export interface SessionLike {
  /** The committed log, read after the compaction that produced it has closed. */
  readEvents(): Promise<readonly EventLike[]>
  /** Append one surface message at the tail. */
  append(type: string, data: unknown, options: { readonly surfaceOp: 'append' }): unknown
}

/** The context surface this plugin needs. */
export interface PluginContext {
  readonly logger: {
    info(message: string): void
    warn(message: string): void
  }
  on(event: string, listener: (...args: never[]) => void): () => void
}

/** One typed message taken from a shadowed span, oldest first in the result. */
export interface KeptMessage {
  readonly seq: number
  readonly text: string
}

/**
 * Validate one positive integer, so a typo fails at load rather than silently
 * disabling the plugin.
 * @param value - the configured value, or undefined for the default.
 * @param fallback - the default used when nothing was configured.
 * @param key - config key named in the failure.
 * @returns the configured value or the fallback.
 */
function positiveInteger(value: number | undefined, fallback: number, key: string): number {
  if (value === undefined) return fallback
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`compaction-verbatim-guard: \`${key}\` must be a positive integer, got ${String(value)}`)
  }
  return value
}

/**
 * Resolve configuration, reading an unrecognized mode as `keep` so a typo
 * cannot quietly turn the plugin off.
 * @param config - what the loader entry passed.
 * @returns settings with every field present.
 */
export function normalizeConfig(config: Config = {}): Settings {
  return {
    mode: config.mode === 'off' ? 'off' : 'keep',
    maxChars: positiveInteger(config.maxChars, DEFAULT_MAX_CHARS, 'maxChars'),
    maxMessages: positiveInteger(config.maxMessages, DEFAULT_MAX_MESSAGES, 'maxMessages'),
    report: config.report ?? true,
  }
}

/**
 * Read one event's payload as a record.
 * @param event - the event to read.
 * @returns the payload, or undefined when it is not an object.
 */
function dataOf(event: EventLike): Record<string, unknown> | undefined {
  const data = event.data
  if (data === null || typeof data !== 'object') return undefined
  return data as Record<string, unknown>
}

/**
 * Whether this event is a message a person typed.
 *
 * Injected context — reminders, checkpoints, another plugin's notices — is also
 * a user-role message, so the source kind is what separates them: only
 * `{kind:'user'}` is the person's own input.
 * @param event - the event to test.
 * @returns true for a user message whose source is typed input.
 */
export function isTypedUserMessage(event: EventLike): boolean {
  if (event.type !== 'user/message') return false
  const data = dataOf(event)
  const message = data?.['message']
  if (message === null || typeof message !== 'object') return false
  const source = (message as Record<string, unknown>)['source']
  if (source === null || typeof source !== 'object') return false
  return (source as Record<string, unknown>)['kind'] === 'user'
}

/**
 * The text a message carries, with its text blocks joined in order.
 * @param event - a `user/message` event.
 * @returns the joined text, or an empty string when it carries none.
 */
export function messageText(event: EventLike): string {
  const data = dataOf(event)
  const message = data?.['message']
  if (message === null || typeof message !== 'object') return ''
  const content = (message as Record<string, unknown>)['content']
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    const record = block as Record<string, unknown>
    if (record['type'] !== 'text') continue
    const text = record['text']
    if (typeof text === 'string') parts.push(text)
  }
  return parts.join('\n').trim()
}

/**
 * Find the summary record of one compaction.
 * @param events - the committed log.
 * @param compactionId - the transaction identity from `compaction/end`.
 * @returns the matching `compaction/summary` event, or undefined.
 */
export function findSummary(
  events: readonly EventLike[],
  compactionId: string,
): EventLike | undefined {
  let found: EventLike | undefined
  for (const event of events) {
    if (event.type !== 'compaction/summary') continue
    if (dataOf(event)?.['compactionId'] === compactionId) found = event
  }
  return found
}

/**
 * Take the person's messages out of the span a compaction shadowed.
 *
 * Newest first: a budget that cannot hold the whole span keeps the most recent
 * words, which are the ones a continuation most needs. The last message under
 * the budget is cut to fit rather than dropped, because a shortened correction
 * still carries the fact a cut-off `write` body would lose.
 * @param summary - the `compaction/summary` event of the compaction.
 * @param events - the committed log, for reading the shadowed seqs.
 * @param settings - resolved configuration, for the two budgets.
 * @returns the kept messages, newest first.
 */
export function collectVerbatim(
  summary: EventLike,
  events: readonly EventLike[],
  settings: Settings,
): KeptMessage[] {
  const seqs = dataOf(summary)?.['shadowedSeqs']
  if (!Array.isArray(seqs)) return []
  const bySeq = new Map<number, EventLike>()
  for (const event of events) bySeq.set(event.seq, event)
  const kept: KeptMessage[] = []
  let chars = 0
  for (let index = seqs.length - 1; index >= 0; index -= 1) {
    const seq = seqs[index]
    if (typeof seq !== 'number') continue
    const event = bySeq.get(seq)
    if (event === undefined || !isTypedUserMessage(event)) continue
    const text = messageText(event)
    if (text === '') continue
    if (kept.length >= settings.maxMessages) break
    const room = settings.maxChars - chars
    if (text.length > room) {
      if (room >= MIN_ROOM) {
        kept.push({ seq: event.seq, text: text.slice(0, room) })
        chars += room
      }
      break
    }
    kept.push({ seq: event.seq, text })
    chars += text.length
  }
  return kept
}

/**
 * Render the block that becomes the companion message.
 * @param kept - the messages to quote, newest first.
 * @returns one text block, framed so the model can tell it apart from the summary.
 */
export function formatBlock(kept: readonly KeptMessage[]): string {
  const lines = [
    'The lines below are what the person typed, copied unchanged from the span the checkpoint above replaced. '
      + 'They are not a summary of it, and they govern where their exact wording differs from the summary.',
    '',
  ]
  for (const [index, message] of kept.entries()) {
    lines.push(`--- typed message ${index + 1} of ${kept.length} ---`, message.text, '')
  }
  return lines.join('\n').trimEnd()
}

/**
 * Build the durable message this plugin appends.
 * @param text - the rendered block.
 * @param keptCount - how many messages it quotes, for the one-line account.
 * @returns a user message carrying this plugin's own source.
 */
export function buildMessage(text: string, keptCount: number): Record<string, unknown> {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: {
      kind: SOURCE_KIND,
      form: 'notice',
      summary: `kept ${keptCount} typed message${keptCount === 1 ? '' : 's'} verbatim`,
    },
  }
}

/**
 * The line a deployment log carries when a block is written.
 * @param keptCount - how many messages the block quotes.
 * @param chars - how many characters it took.
 * @returns one line naming both numbers.
 */
export function formatKept(keptCount: number, chars: number): string {
  return `compaction-verbatim-guard: kept ${keptCount} typed message`
    + `${keptCount === 1 ? '' : 's'} verbatim (${chars} chars) after compaction`
}

/**
 * The line a deployment log carries when a block could not be written.
 * @param message - the failure.
 * @returns one line naming the failure and what stays true.
 */
export function formatFailure(message: string): string {
  return `compaction-verbatim-guard: could not keep the typed messages (${message}); `
    + 'the checkpoint stands as the backend wrote it'
}

/**
 * Install the listener for as long as this plugin is mounted.
 * @param ctx - the plugin context.
 * @param config - what the loader entry passed.
 */
export function apply(ctx: PluginContext, config: Config = {}): void {
  const settings = normalizeConfig(config)
  if (settings.mode === 'off') return
  const served = new Set<string>()
  let warned = false

  const handle = async (session: SessionLike, event: EventLike): Promise<void> => {
    if (event.type !== 'compaction/end') return
    const data = dataOf(event)
    const compactionId = data?.['compactionId']
    if (typeof compactionId !== 'string' || compactionId === '') return
    // A failed attempt left the span in place: there is nothing to preserve.
    if (data?.['error'] !== undefined) return
    if (served.has(compactionId)) return
    if (served.size >= MAX_SERVED) served.clear()
    served.add(compactionId)
    try {
      const events = await session.readEvents()
      const summary = findSummary(events, compactionId)
      if (summary === undefined) return
      const kept = collectVerbatim(summary, events, settings)
      if (kept.length === 0) return
      const block = formatBlock(kept)
      session.append('user/message', buildMessage(block, kept.length), { surfaceOp: 'append' })
      if (settings.report) ctx.logger.info(formatKept(kept.length, block.length))
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error)
      if (settings.report && !warned) {
        warned = true
        ctx.logger.warn(formatFailure(message))
      }
    }
  }

  // The append runs after the compaction's own dispatch has closed: a write
  // reentered while a publication boundary is open is refused by the Session,
  // and a listener that threw would be logged against the harness rather than
  // against this plugin.
  ctx.on('session/event', ((session: SessionLike, event: EventLike) => {
    void handle(session, event)
  }) as (...args: never[]) => void)
}
