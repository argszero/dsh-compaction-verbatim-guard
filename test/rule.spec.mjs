import assert from 'node:assert/strict'
import test from 'node:test'

import {
  buildMessage,
  collectVerbatim,
  findSummary,
  formatBlock,
  formatFailure,
  formatKept,
  isTypedUserMessage,
  messageText,
  name,
  normalizeConfig,
} from '../lib/index.js'

/** A settings value with the defaults this suite measures against. */
const SETTINGS = normalizeConfig()

/** One `user/message` event carrying text from the given source kind. */
function userMessage(seq, text, sourceKind = 'user') {
  return {
    seq,
    type: 'user/message',
    data: {
      turn: 1,
      step: 1,
      message: {
        id: `m-${seq}`,
        role: 'user',
        content: [{ type: 'text', text }],
        source: { kind: sourceKind },
      },
    },
  }
}

/** One `assistant/message` event. */
function assistantMessage(seq, text) {
  return {
    seq,
    type: 'assistant/message',
    data: {
      turn: 1,
      step: 1,
      message: {
        id: `a-${seq}`,
        role: 'assistant',
        content: [{ type: 'text', text }],
        source: { kind: 'model', provider: 'p', model: 'm' },
      },
      stream: [],
    },
  }
}

/** One `compaction/summary` event naming the span it shadows. */
function summaryEvent(seq, compactionId, shadowedSeqs) {
  return {
    seq,
    type: 'compaction/summary',
    data: {
      compactionId,
      summary: [{ type: 'text', text: 'a paraphrase' }],
      shadowedRange: { start: shadowedSeqs[0] ?? 0, end: shadowedSeqs.at(-1) ?? 0 },
      shadowedSeqs,
      shadowedTokenCount: 100,
      provider: 'p',
      model: 'm',
      rawOutput: [{ type: 'text', text: 'a paraphrase' }],
      llmStreamCall: true,
    },
  }
}

test('the plugin exposes what the loader mounts', () => {
  assert.equal(name, 'compaction-verbatim-guard')
})

test('defaults keep a bounded block and report it', () => {
  const settings = normalizeConfig()
  assert.equal(settings.mode, 'keep')
  assert.equal(settings.maxChars, 4000)
  assert.equal(settings.maxMessages, 12)
  assert.equal(settings.report, true)
})

test('an unrecognized mode reads as keep, not as off', () => {
  assert.equal(normalizeConfig({ mode: 'kep' }).mode, 'keep')
  assert.equal(normalizeConfig({ mode: 'off' }).mode, 'off')
})

test('a non-positive or fractional budget fails at load rather than disabling silently', () => {
  assert.throws(() => normalizeConfig({ maxChars: 0 }), /maxChars/)
  assert.throws(() => normalizeConfig({ maxMessages: 2.5 }), /maxMessages/)
})

test('only a typed user message counts as the person speaking', () => {
  assert.equal(isTypedUserMessage(userMessage(1, 'hello')), true)
  assert.equal(isTypedUserMessage(userMessage(1, 'Reminder: ...', 'compaction-verbatim')), false)
  assert.equal(isTypedUserMessage(userMessage(1, 'checkpoint', 'compact-checkpoint')), false)
  assert.equal(isTypedUserMessage(assistantMessage(1, 'answer')), false)
  assert.equal(isTypedUserMessage({ seq: 1, type: 'tool/call', data: {} }), false)
})

test('a message with no text blocks yields no text', () => {
  const event = {
    seq: 1,
    type: 'user/message',
    data: { message: { id: 'x', role: 'user', content: [{ type: 'image', data: 'b64' }], source: { kind: 'user' } } },
  }
  assert.equal(messageText(event), '')
})

test('text blocks are joined in order', () => {
  const event = {
    seq: 1,
    type: 'user/message',
    data: {
      message: {
        id: 'x',
        role: 'user',
        content: [{ type: 'text', text: 'first' }, { type: 'text', text: 'second' }],
        source: { kind: 'user' },
      },
    },
  }
  assert.equal(messageText(event), 'first\nsecond')
})

test('the summary of a compaction is found by its own identity', () => {
  const events = [summaryEvent(1, 'c-1', [2]), summaryEvent(3, 'c-2', [4])]
  assert.equal(findSummary(events, 'c-2')?.seq, 3)
  assert.equal(findSummary(events, 'c-9'), undefined)
})

test('a shadowed span contributes only the person\'s messages, newest first', () => {
  const events = [
    userMessage(1, 'oldest typed'),
    assistantMessage(2, 'answer'),
    userMessage(3, 'newest typed'),
    userMessage(4, 'a plugin notice', 'some-plugin'),
  ]
  const kept = collectVerbatim(summaryEvent(5, 'c-1', [1, 2, 3, 4]), events, SETTINGS)
  assert.deepEqual(kept.map(entry => entry.text), ['newest typed', 'oldest typed'])
})

test('a message outside the shadowed span is never kept', () => {
  const events = [userMessage(1, 'kept'), userMessage(2, 'outside the span')]
  const kept = collectVerbatim(summaryEvent(3, 'c-1', [1]), events, SETTINGS)
  assert.deepEqual(kept.map(entry => entry.text), ['kept'])
})

test('the message budget keeps the newest words', () => {
  const events = [userMessage(1, 'one'), userMessage(2, 'two'), userMessage(3, 'three')]
  const settings = normalizeConfig({ maxMessages: 2 })
  const kept = collectVerbatim(summaryEvent(4, 'c-1', [1, 2, 3]), events, settings)
  assert.deepEqual(kept.map(entry => entry.text), ['three', 'two'])
})

test('the character budget cuts the last message to fit instead of dropping it', () => {
  const long = 'x'.repeat(300)
  const events = [userMessage(1, long), userMessage(2, 'newest')]
  const settings = normalizeConfig({ maxChars: 160 })
  const kept = collectVerbatim(summaryEvent(3, 'c-1', [1, 2]), events, settings)
  assert.equal(kept.length, 2)
  assert.equal(kept[0].text, 'newest')
  assert.equal(kept[1].text.length, 160 - 'newest'.length)
})

test('a span with nothing typed contributes nothing', () => {
  const events = [assistantMessage(1, 'answer'), userMessage(2, 'notice', 'other-plugin')]
  assert.deepEqual(collectVerbatim(summaryEvent(3, 'c-1', [1, 2]), events, SETTINGS), [])
})

test('the block says these are the person\'s words, not a summary', () => {
  const block = formatBlock([{ seq: 2, text: 'do not rename that field' }])
  assert.match(block, /what the person typed/i)
  assert.match(block, /not a summary/i)
  assert.match(block, /do not rename that field/)
  assert.match(block, /typed message 1 of 1/)
})

test('the appended message carries this plugin\'s own source and a fresh identity', () => {
  const first = buildMessage('body', 2)
  const second = buildMessage('body', 2)
  assert.equal(first.role, 'user')
  assert.equal(first.content[0].text, 'body')
  assert.equal(first.source.kind, 'compaction-verbatim')
  assert.equal(first.source.form, 'notice')
  assert.match(first.source.summary, /2 typed messages/)
  assert.equal(typeof first.id, 'string')
  assert.notEqual(first.id, second.id)
})

test('the log line names how much was kept', () => {
  assert.match(formatKept(2, 120), /kept 2 typed messages verbatim \(120 chars\)/)
  assert.match(formatKept(1, 20), /kept 1 typed message verbatim/)
})

test('the failure line says the checkpoint still stands', () => {
  assert.match(formatFailure('not writable'), /not writable/)
  assert.match(formatFailure('not writable'), /checkpoint stands/)
})
