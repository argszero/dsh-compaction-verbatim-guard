# @argszero/dsh-compaction-verbatim-guard

Keep the person's own words across a dsh compaction checkpoint.

```sh
dsh plugin add github:argszero/dsh-compaction-verbatim-guard#v0.1.0
```

No configuration is needed. Mounted, it works at the next compaction.

## Why

A compaction replaces the span it shadows with one summarized user message. Everything older than the retained tail reaches the model as that summary — a paraphrase. Since `0.3.0-rc.1` the instruction that produces it asks only for

```
- Important context, constraints, or user preferences
```

(`packages/compaction/compaction-basic/src/summarizer.ts:40`). The two lines that used to stand beside it — quote the user verbatim where the exact wording matters, and capture corrections faithfully — are gone, so whether a correction survives is left to the summarizer on that run. The next compaction is told to merge rather than copy forward (`:46`), so a paraphrase is paraphrased again, and the instruction is a constant with no config field behind it.

That is the report in [discussion #15513](https://github.com/deepseek-ai/deepseek-harness/discussions/15513), which also asks the question this plugin answers by measurement:

> Does the checkpoint have a place for text that isn't written by the summarizer, or is the summary meant to be the only thing in it?

**Measured: no field, but there is room on the surface.** The checkpoint is one `user/message` whose content is exactly what `frameSummary()` wraps around the model's output (`summarizer.ts:157-166`), appended with a replacement intent over the shadowed range (`region.ts` `commitCompactionBody`). There is no second author inside that message. The surface does accept another message at the tail, though — a plain `surfaceOp: 'append'` — and that appended message is durable, in request order, and never re-summarized until the *next* compaction shadows it.

## How

On every successful compaction the plugin reads the span that compaction dropped, takes the messages a person typed in it, and appends them unchanged as one companion message right after the checkpoint.

| step | what it reads | why |
| --- | --- | --- |
| Find the compaction | `compaction/end` with no `error` | A failed attempt left the span in place; there is nothing to preserve |
| Find its span | the `compaction/summary` event carrying the same `compactionId`, whose `data.shadowedSeqs` names exactly the events the replacement removed | The engine records the span it priced and replaced |
| Keep the typed words | `user/message` events in that span whose source is `{kind: 'user'}` | Injected context — reminders, checkpoints, other plugins' notices — is also a user-role message, and quoting it back would be noise, not preservation |
| Bound the block | newest message first, `maxMessages` and `maxChars` | What a continuation needs most is the most recent exchange; the last message under the budget is cut to fit rather than dropped |
| Write it | one `user/message` with source `{kind: 'compaction-verbatim', form: 'notice'}`, `surfaceOp: 'append'` | The block survives as the person's words, and the source marks it as injected context rather than input |

The block is rebuilt from the newest span at every compaction. That is what keeps it from growing the way a copied-forward summary does: the previous block lives inside the next shadowed span, so it is summarized once and then replaced by the fresh one.

## Configuration

| key | default | meaning |
| --- | --- | --- |
| `maxChars` | `4000` | Character budget for the whole block. |
| `maxMessages` | `12` | Most messages one block carries. |
| `mode` | `'keep'` | `'keep'` writes the block; `'off'` mounts nothing at all. |
| `report` | `true` | One log line per block, and one warning per problem. |

A non-integer or non-positive budget fails at plugin load rather than silently disabling the guard, and an unrecognized `mode` reads as `keep` so a typo cannot quietly turn it off.

## What it never touches

The summary, the summarization request, the retained tail, the compaction thresholds, the session log's written form, and the model's own routing. It writes no model call of its own: the words are copied, not regenerated. A session whose person typed nothing inside the shadowed span gets no message from this plugin.

Failure is contained: if the log cannot be read or the session refuses the append, the plugin logs one line and leaves the checkpoint exactly as the backend wrote it. A compaction that fails writes nothing, and one compaction writes at most one block however often its end marker is observed.

## Tests

24 tests in two files. The rule suite drives every decision as a pure function; the plugin suite drives the listener against a session that records its appends, so the message the model would receive is measured rather than implied.

## Licence

MIT.
