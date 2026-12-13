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
/** Cordis plugin name used by loader diagnostics. */
export declare const name = "compaction-verbatim-guard";
/** What the loader entry may pass. */
export interface Config {
    /** `keep` appends the block; `off` mounts nothing at all. */
    mode?: 'keep' | 'off';
    /** Character budget for the whole block, newest message first. */
    maxChars?: number;
    /** Most messages one block may carry. */
    maxMessages?: number;
    /** One log line per block, and one warning per problem. */
    report?: boolean;
}
/** Resolved configuration: every field present and validated. */
export interface Settings {
    readonly mode: 'keep' | 'off';
    readonly maxChars: number;
    readonly maxMessages: number;
    readonly report: boolean;
}
/** One session event, as far as this plugin reads it. */
export interface EventLike {
    readonly seq: number;
    readonly type: string;
    readonly data?: unknown;
}
/** The two session capabilities this plugin uses. */
export interface SessionLike {
    /** The committed log, read after the compaction that produced it has closed. */
    readEvents(): Promise<readonly EventLike[]>;
    /** Append one surface message at the tail. */
    append(type: string, data: unknown, options: {
        readonly surfaceOp: 'append';
    }): unknown;
}
/** The context surface this plugin needs. */
export interface PluginContext {
    readonly logger: {
        info(message: string): void;
        warn(message: string): void;
    };
    on(event: string, listener: (...args: never[]) => void): () => void;
}
/** One typed message taken from a shadowed span, oldest first in the result. */
export interface KeptMessage {
    readonly seq: number;
    readonly text: string;
}
/**
 * Resolve configuration, reading an unrecognized mode as `keep` so a typo
 * cannot quietly turn the plugin off.
 * @param config - what the loader entry passed.
 * @returns settings with every field present.
 */
export declare function normalizeConfig(config?: Config): Settings;
/**
 * Whether this event is a message a person typed.
 *
 * Injected context — reminders, checkpoints, another plugin's notices — is also
 * a user-role message, so the source kind is what separates them: only
 * `{kind:'user'}` is the person's own input.
 * @param event - the event to test.
 * @returns true for a user message whose source is typed input.
 */
export declare function isTypedUserMessage(event: EventLike): boolean;
/**
 * The text a message carries, with its text blocks joined in order.
 * @param event - a `user/message` event.
 * @returns the joined text, or an empty string when it carries none.
 */
export declare function messageText(event: EventLike): string;
/**
 * Find the summary record of one compaction.
 * @param events - the committed log.
 * @param compactionId - the transaction identity from `compaction/end`.
 * @returns the matching `compaction/summary` event, or undefined.
 */
export declare function findSummary(events: readonly EventLike[], compactionId: string): EventLike | undefined;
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
export declare function collectVerbatim(summary: EventLike, events: readonly EventLike[], settings: Settings): KeptMessage[];
/**
 * Render the block that becomes the companion message.
 * @param kept - the messages to quote, newest first.
 * @returns one text block, framed so the model can tell it apart from the summary.
 */
export declare function formatBlock(kept: readonly KeptMessage[]): string;
/**
 * Build the durable message this plugin appends.
 * @param text - the rendered block.
 * @param keptCount - how many messages it quotes, for the one-line account.
 * @returns a user message carrying this plugin's own source.
 */
export declare function buildMessage(text: string, keptCount: number): Record<string, unknown>;
/**
 * The line a deployment log carries when a block is written.
 * @param keptCount - how many messages the block quotes.
 * @param chars - how many characters it took.
 * @returns one line naming both numbers.
 */
export declare function formatKept(keptCount: number, chars: number): string;
/**
 * The line a deployment log carries when a block could not be written.
 * @param message - the failure.
 * @returns one line naming the failure and what stays true.
 */
export declare function formatFailure(message: string): string;
/**
 * Install the listener for as long as this plugin is mounted.
 * @param ctx - the plugin context.
 * @param config - what the loader entry passed.
 */
export declare function apply(ctx: PluginContext, config?: Config): void;
//# sourceMappingURL=index.d.ts.map