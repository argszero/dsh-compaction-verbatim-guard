import assert from 'node:assert/strict'
import test from 'node:test'

import { apply } from '../lib/index.js'

/** A user message a person typed, or one another producer injected. */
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

/** A checkpoint the compaction backend wrote. */
function checkpoint(seq) {
  return userMessage(seq, 'This is an automatically generated checkpoint', 'compact-checkpoint')
}

/** The summary record of one compaction. */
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

/** The end marker that closes one compaction. */
function endEvent(seq, compactionId, error) {
  return {
    seq,
    type: 'compaction/end',
    data: { compactionId, turn: 1, ...(error === undefined ? {} : { error }) },
  }
}

/** A context that records listeners, log lines, and handlers per event name. */
function makeContext() {
  const listeners = new Map()
  const info = []
  const warn = []
  return {
    ctx: {
      logger: { info: message => info.push(message), warn: message => warn.push(message) },
      on: (event, listener) => {
        const list = listeners.get(event) ?? []
        list.push(listener)
        listeners.set(event, list)
        return () => {}
      },
    },
    listeners,
    info,
    warn,
    /** Deliver one event to every registered listener and wait for them. */
    async emit(event, ...args) {
      for (const listener of listeners.get(event) ?? []) await listener(...args)
    },
  }
}

/** A session over a fixed log that records what was appended to it. */
function makeSession(events, options = {}) {
  const appended = []
  return {
    readEvents: async () => {
      if (options.readFails === true) throw new Error('log unreadable')
      return events
    },
    append: (type, data, surfaceOptions) => {
      if (options.appendFails === true) throw new Error('session not writable')
      appended.push({ type, data, surfaceOptions })
      return { seq: events.length }
    },
    appended,
  }
}

/** Settle the fire-and-forget handler the listener starts. */
async function flush() {
  for (let index = 0; index < 4; index += 1) await Promise.resolve()
}

test('the listener is registered on session events', () => {
  const harness = makeContext()
  apply(harness.ctx, {})
  assert.equal((harness.listeners.get('session/event') ?? []).length, 1)
})

test('a successful compaction gets one companion message carrying the typed words', async () => {
  const events = [
    userMessage(1, 'rename the field to camelCase, I said camelCase'),
    checkpoint(3),
    summaryEvent(2, 'c-1', [1]),
    endEvent(4, 'c-1'),
  ]
  const session = makeSession(events)
  const harness = makeContext()
  apply(harness.ctx, {})
  await harness.emit('session/event', session, endEvent(4, 'c-1'))
  await flush()
  assert.equal(session.appended.length, 1)
  const [entry] = session.appended
  assert.equal(entry.type, 'user/message')
  assert.equal(entry.surfaceOptions.surfaceOp, 'append')
  assert.equal(entry.data.source.kind, 'compaction-verbatim')
  assert.match(entry.data.content[0].text, /camelCase/)
  assert.match(entry.data.content[0].text, /what the person typed/i)
  assert.equal(harness.info.length, 1)
  assert.match(harness.info[0], /kept 1 typed message verbatim/)
})

test('messages another producer injected are not quoted', async () => {
  const events = [
    userMessage(1, '<system-reminder>noise</system-reminder>', 'latest-reminder'),
    userMessage(2, 'keep this'),
    summaryEvent(3, 'c-1', [1, 2]),
    endEvent(4, 'c-1'),
  ]
  const session = makeSession(events)
  const harness = makeContext()
  apply(harness.ctx, {})
  await harness.emit('session/event', session, endEvent(4, 'c-1'))
  await flush()
  const text = session.appended[0].data.content[0].text
  assert.match(text, /keep this/)
  assert.doesNotMatch(text, /system-reminder/)
})

test('a failed compaction writes nothing', async () => {
  const events = [userMessage(1, 'typed'), summaryEvent(2, 'c-1', [1]), endEvent(3, 'c-1', 'summary failed')]
  const session = makeSession(events)
  const harness = makeContext()
  apply(harness.ctx, {})
  await harness.emit('session/event', session, endEvent(3, 'c-1', 'summary failed'))
  await flush()
  assert.equal(session.appended.length, 0)
})

test('a span with nothing typed writes nothing', async () => {
  const events = [checkpoint(1), summaryEvent(2, 'c-1', [1]), endEvent(3, 'c-1')]
  const session = makeSession(events)
  const harness = makeContext()
  apply(harness.ctx, {})
  await harness.emit('session/event', session, endEvent(3, 'c-1'))
  await flush()
  assert.equal(session.appended.length, 0)
})

test('a compaction whose summary is missing writes nothing', async () => {
  const events = [userMessage(1, 'typed'), endEvent(2, 'c-1')]
  const session = makeSession(events)
  const harness = makeContext()
  apply(harness.ctx, {})
  await harness.emit('session/event', session, endEvent(2, 'c-1'))
  await flush()
  assert.equal(session.appended.length, 0)
})

test('one compaction writes one block, however often its end is observed', async () => {
  const events = [userMessage(1, 'typed'), summaryEvent(2, 'c-1', [1]), endEvent(3, 'c-1')]
  const session = makeSession(events)
  const harness = makeContext()
  apply(harness.ctx, {})
  await harness.emit('session/event', session, endEvent(3, 'c-1'))
  await harness.emit('session/event', session, endEvent(3, 'c-1'))
  await flush()
  assert.equal(session.appended.length, 1)
})

test('the second compaction is rebuilt from its own span, not from the first', async () => {
  const first = [
    userMessage(1, 'first span words'),
    summaryEvent(2, 'c-1', [1]),
    endEvent(3, 'c-1'),
  ]
  const session = makeSession(first)
  const harness = makeContext()
  apply(harness.ctx, {})
  await harness.emit('session/event', session, endEvent(3, 'c-1'))
  await flush()

  const second = [
    ...first,
    userMessage(4, 'second span words'),
    summaryEvent(5, 'c-2', [4]),
    endEvent(6, 'c-2'),
  ]
  const secondSession = makeSession(second)
  await harness.emit('session/event', secondSession, endEvent(6, 'c-2'))
  await flush()
  assert.equal(secondSession.appended.length, 1)
  const text = secondSession.appended[0].data.content[0].text
  assert.match(text, /second span words/)
  assert.doesNotMatch(text, /first span words/)
})

test('the message budget is applied before writing', async () => {
  const events = [
    userMessage(1, 'one'),
    userMessage(2, 'two'),
    userMessage(3, 'three'),
    summaryEvent(4, 'c-1', [1, 2, 3]),
    endEvent(5, 'c-1'),
  ]
  const session = makeSession(events)
  const harness = makeContext()
  apply(harness.ctx, { maxMessages: 2 })
  await harness.emit('session/event', session, endEvent(5, 'c-1'))
  await flush()
  const text = session.appended[0].data.content[0].text
  assert.match(text, /three/)
  assert.match(text, /two/)
  assert.doesNotMatch(text, /--- typed message 3 of 2 ---/)
})

test('mode off mounts nothing at all', () => {
  const harness = makeContext()
  apply(harness.ctx, { mode: 'off' })
  assert.equal((harness.listeners.get('session/event') ?? []).length, 0)
})

test('reporting off still keeps the words, silently', async () => {
  const events = [userMessage(1, 'typed'), summaryEvent(2, 'c-1', [1]), endEvent(3, 'c-1')]
  const session = makeSession(events)
  const harness = makeContext()
  apply(harness.ctx, { report: false })
  await harness.emit('session/event', session, endEvent(3, 'c-1'))
  await flush()
  assert.equal(session.appended.length, 1)
  assert.equal(harness.info.length, 0)
})

test('a session that refuses the append is reported once and does not throw', async () => {
  // Both compactions have to reach the write, or the second one returns before
  // the failure and the "once" in this test's name would never be tested.
  const events = [
    userMessage(1, 'typed'),
    summaryEvent(2, 'c-1', [1]),
    endEvent(3, 'c-1'),
    userMessage(4, 'typed again'),
    summaryEvent(5, 'c-2', [4]),
    endEvent(6, 'c-2'),
  ]
  const session = makeSession(events, { appendFails: true })
  const harness = makeContext()
  apply(harness.ctx, {})
  await harness.emit('session/event', session, endEvent(3, 'c-1'))
  await flush()
  await harness.emit('session/event', session, endEvent(6, 'c-2'))
  await flush()
  assert.equal(session.appended.length, 0)
  assert.equal(harness.warn.length, 1)
  assert.match(harness.warn[0], /could not keep the typed messages/)
})

test('an unreadable log is contained rather than thrown into the harness', async () => {
  const events = [userMessage(1, 'typed'), summaryEvent(2, 'c-1', [1]), endEvent(3, 'c-1')]
  const session = makeSession(events, { readFails: true })
  const harness = makeContext()
  apply(harness.ctx, {})
  await harness.emit('session/event', session, endEvent(3, 'c-1'))
  await flush()
  assert.equal(session.appended.length, 0)
  assert.equal(harness.warn.length, 1)
  assert.match(harness.warn[0], /log unreadable/)
})

test('unrelated session events are left alone', async () => {
  const events = [userMessage(1, 'typed')]
  const session = makeSession(events)
  const harness = makeContext()
  apply(harness.ctx, {})
  await harness.emit('session/event', session, { seq: 2, type: 'turn/start', data: { turn: 1 } })
  await harness.emit('session/event', session, { seq: 3, type: 'user/message', data: events[0].data })
  await flush()
  assert.equal(session.appended.length, 0)
})
