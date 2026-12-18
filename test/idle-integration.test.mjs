// idle-integration.test.mjs — focused config + event-listener integration tests
// for the opt-in true-idle feature and meow-memory background suppression.

import test from 'node:test'
import assert from 'node:assert/strict'
import { resolveConfig } from '../src/config.mjs'
import { createEventListener } from '../src/event-listener.mjs'

function makeHarness({ id = 's1', header = { cwd: '/tmp/ws' }, services = {}, agents = [] } = {}) {
  const listeners = new Map()
  const warnings = []
  const sent = []
  const live = new Map()
  const session = { id, header }
  const agent = {
    id,
    status: 'idle',
    session,
    whenIdle: async () => {},
    inbox: { nextTurn: [], nextStep: [] },
  }
  live.set(agent.id, agent)
  for (const extra of agents) live.set(extra.id, extra)
  const ctx = {
    logger: { warn: (...args) => warnings.push(args.join(' ')) },
    agents: {
      get: (value) => live.get(value),
      list: () => [...live.values()],
    },
    get: (name) => services[name],
    on(event, fn) {
      const list = listeners.get(event) ?? []
      list.push(fn)
      listeners.set(event, list)
      return () => {
        const index = list.indexOf(fn)
        if (index >= 0) list.splice(index, 1)
      }
    },
  }
  const notifier = {
    notifyAll: async (message, options) => {
      sent.push({ message, options })
      return { ok: true, accepted: ['webhook'], confirmed: [], delivered: ['webhook'], skipped: [], failed: [] }
    },
    flush: async () => {},
  }
  const emit = (event, payload) => {
    for (const fn of [...(listeners.get(event) ?? [])]) fn(payload)
  }
  return { ctx, notifier, listeners, warnings, sent, live, session, agent, emit }
}

function makeChild(id = 'child') {
  const session = { id, header: { cwd: '/tmp/ws', origin: 'subagent' } }
  return { id, status: 'idle', session, whenIdle: async () => {}, inbox: { nextTurn: [], nextStep: [] } }
}

test('resolveConfig: events.idle is strict opt-in with a 5s floor and 30s default', () => {
  assert.deepEqual(resolveConfig({}).events.idle, { enabled: false, afterMs: 30_000 })
  assert.deepEqual(resolveConfig({ events: { idle: { enabled: true } } }).events.idle, { enabled: true, afterMs: 30_000 })
  assert.deepEqual(resolveConfig({ events: { idle: { enabled: true, afterMs: 1_500 } } }).events.idle, { enabled: true, afterMs: 5_000 })
  assert.deepEqual(resolveConfig({ events: { idle: { enabled: true, afterMs: 9_000 } } }).events.idle, { enabled: true, afterMs: 9_000 })
  assert.deepEqual(resolveConfig({ events: { idle: { enabled: 'true', afterMs: '9000' } } }).events.idle, { enabled: false, afterMs: 30_000 })
  assert.deepEqual(resolveConfig({ events: { idle: false } }).events.idle, { enabled: false, afterMs: 30_000 })
})

test('event listener does not subscribe to agent/status without explicit idle opt-in', async () => {
  const harness = makeHarness()
  const dispose = createEventListener(harness.ctx, harness.notifier, {
    enabled: true,
    debounceMs: 10,
    events: { turnEnd: { enabled: true, kinds: {} }, approval: true, agentError: true, idle: { enabled: false, afterMs: 1 } },
  })
  try {
    assert.equal((harness.listeners.get('agent/status') ?? []).length, 0, 'disabled idle registers no status listener')
    harness.emit('agent/status', { agent: harness.agent, status: 'idle' })
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(harness.sent, [])
  } finally {
    await dispose()
  }
})

test('idle alert uses session title + Telegram compact options and stays silent for memory turns', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const services = { sessionTitle: { get: () => ({ title: 'Named session' }) } }
  const harness = makeHarness({ id: 's1', services })
  const dispose = createEventListener(harness.ctx, harness.notifier, {
    enabled: true,
    debounceMs: 10,
    summaryMaxChars: 500,
    titlePrefix: '[dsh]',
    graceSeconds: 0,
    events: {
      turnStart: { enabled: false },
      turnEnd: { enabled: false },
      approval: false,
      agentError: false,
      idle: { enabled: true, afterMs: 1 },
    },
  })
  try {
    const feed = (...events) => events.forEach((event) => harness.listeners.get('session/event')[0](harness.session, event))
    const idle = async () => {
      harness.emit('agent/status', { agent: harness.agent, status: 'idle' })
      t.mock.timers.tick(1)
      await new Promise((resolve) => setImmediate(resolve))
    }
    const memory = { type: 'user/message', data: { source: { kind: 'plugin:meow-memory' } } }
    const human = { type: 'user/message', data: { source: { kind: 'human' } } }
    const synthetic = ['agent-instructions', 'compact-checkpoint', 'skill-catalog', 'runtime-context', 'time-context']
      .map((kind) => ({ type: 'user/message', data: { source: { kind } } }))
    const completed = { type: 'turn/end', data: { reason: { kind: 'completed' } } }

    feed({ type: 'turn/start' }, memory, ...synthetic, completed)
    await idle()
    assert.deepEqual(harness.sent, [], 'memory consolidation must not alert as idle')

    feed({ type: 'turn/start' }, ...synthetic, completed)
    await idle()
    assert.deepEqual(harness.sent, [], 'synthetic context alone must not alert as idle')

    feed({ type: 'turn/start' }, human, completed)
    await idle()
    assert.equal(harness.sent.length, 1, 'a human turn becoming idle alerts')
    assert.equal(harness.sent[0].message.title, '[dsh] ⏸ Session idle — Named session')
    assert.equal(harness.sent[0].message.content, 'Session s1 is waiting for input.')
    assert.equal(harness.sent[0].message.level, 'active')
    assert.equal(harness.sent[0].options.telegramBoldSessionLabel, 'Named session')
    assert.equal(harness.sent[0].options.telegramCompactTitle, '⏸ Named session')

    feed({ type: 'turn/start' }, memory, human, completed)
    await idle()
    assert.equal(harness.sent.length, 2, 'a mixed turn with real human input alerts')

    feed({ type: 'turn/start' }, memory, { type: 'turn/end', data: { reason: { kind: 'error' } } })
    await idle()
    assert.equal(harness.sent.length, 3, 'a failed maintenance turn still alerts')
  } finally {
    await dispose()
    t.mock.timers.reset()
  }
})

test('memory housekeeping preserves human turn completion through debounce and grace', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const harness = makeHarness({ id: 's1' })
  const memory = { type: 'user/message', data: { source: { kind: 'plugin:meow-memory' } } }
  const injectedInstructions = { type: 'user/message', data: { source: { kind: 'time-context' } } }
  const human = { type: 'user/message', data: { source: { kind: 'human' } } }
  let seq = 0
  const dispose = createEventListener(harness.ctx, harness.notifier, {
    enabled: true,
    debounceMs: 10,
    graceSeconds: 1,
    summaryMaxChars: 500,
    titlePrefix: '',
    events: {
      turnStart: { enabled: true },
      turnEnd: { enabled: true, kinds: {} },
      approval: false,
      agentError: false,
      idle: { enabled: false, afterMs: 1 },
    },
  })
  try {
    const feed = (...events) => events.forEach((event) => harness.listeners.get('session/event')[0](harness.session, { ...event, seq: ++seq }))
    const done = { type: 'turn/end', data: { reason: { kind: 'completed' } } }

    feed({ type: 'turn/start' }, human, done)
    t.mock.timers.tick(10)
    feed({ type: 'turn/start' }, memory, injectedInstructions, done)
    t.mock.timers.tick(1000)
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(harness.sent.length, 1, 'memory input and injected context must not cancel a human turn-end alert')

    feed({ type: 'turn/start' }, human, done)
    feed({ type: 'turn/start' }, memory, injectedInstructions, done)
    t.mock.timers.tick(10)
    t.mock.timers.tick(1000)
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(harness.sent.length, 2, 'memory completion must not replace a debounced human completion')

    feed({ type: 'turn/start' }, memory, done)
    t.mock.timers.tick(10)
    t.mock.timers.tick(1000)
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(harness.sent.length, 2, 'standalone memory completion stays silent')

    feed({ type: 'turn/start' }, injectedInstructions, done)
    t.mock.timers.tick(10)
    t.mock.timers.tick(1000)
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(harness.sent.length, 2, 'standalone synthetic context completion stays silent')
  } finally {
    await dispose()
    t.mock.timers.reset()
  }
})

test('memory input cancels a pending turn/start notification', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const harness = makeHarness({ id: 's1' })
  const dispose = createEventListener(harness.ctx, harness.notifier, {
    enabled: true,
    debounceMs: 10,
    titlePrefix: '',
    events: {
      turnStart: { enabled: true },
      turnEnd: { enabled: true, kinds: {} },
      approval: false,
      agentError: false,
      idle: { enabled: false, afterMs: 1 },
    },
  })
  try {
    const feed = (event) => harness.listeners.get('session/event')[0](harness.session, { ...event, seq: 1 })
    feed({ type: 'turn/start' })
    feed({ type: 'user/message', data: { source: { kind: 'plugin:meow-memory' } } })
    t.mock.timers.tick(100)
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(harness.sent, [], 'memory turn/start must not alert')
  } finally {
    await dispose()
    t.mock.timers.reset()
  }
})

test('subagent sessions, errors, and idle stay silent; ordinary Web root sessions alert', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const child = makeChild('child')
  const detached = makeChild('detached')
  detached.session.header.origin = undefined
  const harness = makeHarness({ id: 'root', services: {}, agents: [child] })
  const dispose = createEventListener(harness.ctx, harness.notifier, {
    enabled: true,
    debounceMs: 1,
    titlePrefix: '',
    events: {
      turnStart: { enabled: false },
      turnEnd: { enabled: true, kinds: {} },
      approval: false,
      agentError: true,
      idle: { enabled: true, afterMs: 1 },
    },
  })
  try {
    harness.listeners.get('session/event')[0](child.session, { type: 'turn/end', seq: 1, data: { reason: { kind: 'completed' } } })
    harness.listeners.get('agent/error')[0]({ agent: child, turn: 1, step: 1, error: new Error('child error') })
    harness.emit('agent/status', { agent: child, status: 'idle' })
    harness.emit('agent/status', { agent: detached, status: 'idle' })
    t.mock.timers.tick(10)
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(harness.sent, [], 'delegated and detached agents never notify')

    harness.emit('agent/status', { agent: harness.agent, status: 'idle' })
    t.mock.timers.tick(1)
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(harness.sent.length, 1, 'ordinary root Web session alerts')
    assert.equal(harness.sent[0].message.title, '⏸ Session idle — ws')
    assert.equal(harness.sent[0].options.telegramBoldSessionLabel, 'ws')
  } finally {
    await dispose()
    t.mock.timers.reset()
  }
})

test('idle notification waits for subagent tree work before alerting', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const pending = Promise.withResolvers()
  let calls = 0
  const services = {
    subagents: {
      waitForTreeWork: () => {
        calls += 1
        return calls === 1 ? pending.promise : Promise.resolve(false)
      },
    },
  }
  const harness = makeHarness({ id: 'root', services })
  const dispose = createEventListener(harness.ctx, harness.notifier, {
    enabled: true,
    debounceMs: 1,
    titlePrefix: '',
    events: {
      turnStart: { enabled: false },
      turnEnd: { enabled: false },
      approval: false,
      agentError: false,
      idle: { enabled: true, afterMs: 1 },
    },
  })
  try {
    harness.emit('agent/status', { agent: harness.agent, status: 'idle' })
    t.mock.timers.tick(1)
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(calls, 1)
    assert.deepEqual(harness.sent, [])
    pending.resolve(true)
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(harness.sent, [])
    t.mock.timers.tick(1)
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(harness.sent.length, 1)
  } finally {
    pending.resolve(false)
    await dispose()
    t.mock.timers.reset()
  }
})
