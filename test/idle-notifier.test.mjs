// idle-notifier.test.mjs — dedicated tests for the opt-in true-idle feature.
// No shared module is imported: the feature is exercised through its public
// helpers and callback contract so the event-listener/notify wiring can be
// ported independently.

import test from 'node:test'
import assert from 'node:assert/strict'
import {
  IDLE_HEADLINE,
  workspaceNameOf,
  sessionLabelOf,
  isLiveRoot,
  isSubagentSession,
  isMemoryMaintenanceMessage,
  isBackgroundContextMessage,
  isBackgroundUserEvent,
  isHumanActivityEvent,
  createTurnOriginTracker,
  idleIntentOf,
  idleMessageOf,
  idleTelegramOptionsOf,
  createIdleFeature,
} from '../src/idle-notifier.mjs'

const settle = () => new Promise((resolve) => setImmediate(resolve))

function fakeTimers() {
  let seq = 0
  let now = 0
  const timers = new Map()
  return {
    advance(ms) {
      now += ms
      for (;;) {
        const due = [...timers.entries()]
          .filter(([, timer]) => timer.at <= now)
          .sort(([, a], [, b]) => a.at - b.at)
        if (due.length === 0) break
        for (const [id, timer] of due) {
          if (timers.get(id) !== timer) continue
          timers.delete(id)
          timer.fn()
        }
      }
    },
    setTimeoutFn(fn, ms) {
      seq += 1
      const id = seq
      timers.set(id, { at: now + ms, fn })
      return id
    },
    clearTimeoutFn(id) { timers.delete(id) },
    pendingCount() { return timers.size },
  }
}

function makeHarness({ agents = [], services = {} } = {}) {
  const listeners = new Map()
  const warnings = []
  const live = new Map(agents.map((agent) => [agent.id, agent]))
  const ctx = {
    logger: { warn: (...args) => warnings.push(args.join(' ')) },
    agents: {
      get: (id) => live.get(id),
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
  const emit = (event, payload) => {
    for (const fn of [...(listeners.get(event) ?? [])]) fn(payload)
  }
  return { ctx, listeners, live, warnings, emit }
}

function makeAgent(id = 's1', options = {}) {
  const header = options.header ?? (options.origin === undefined ? { cwd: '/tmp/ws' } : { cwd: '/tmp/ws', origin: options.origin })
  const session = options.session ?? { id, header }
  return {
    id,
    status: options.status ?? 'idle',
    session,
    whenIdle: options.whenIdle ?? (async () => {}),
    ...(options.inbox === undefined ? { inbox: { nextTurn: [], nextStep: [] } } : { inbox: options.inbox }),
  }
}

function makeFeature(harness, options = {}) {
  const timers = options.timers ?? fakeTimers()
  const feature = createIdleFeature(harness.ctx, {
    idle: options.idle ?? { enabled: true, afterMs: 1 },
    onIdle: options.onIdle,
    warn: (message) => harness.warnings.push(message),
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  })
  return { feature, timers }
}

test('isLiveRoot excludes delegated and detached instances but allows roots, forks and ordinary Web sessions', () => {
  const web = makeAgent('web') // ordinary Web session: header has no origin
  const child = makeAgent('child', { origin: 'subagent' })
  const fork = makeAgent('fork', { origin: 'fork' })
  const harness = makeHarness({ agents: [web, child, fork] })
  assert.equal(isLiveRoot(harness.ctx, web), true)
  assert.equal(isLiveRoot(harness.ctx, child), false)
  assert.equal(isLiveRoot(harness.ctx, fork), true, 'origin "fork" is an independent conversation')
  assert.equal(isLiveRoot(harness.ctx, { ...web }), false, 'detached instance is not the live entry')
  assert.equal(isLiveRoot(harness.ctx, undefined), false)
  assert.equal(isLiveRoot(harness.ctx, null), false)
  assert.equal(isLiveRoot({ agents: { get: () => { throw new Error('registry unavailable') } } }, web), false)
  harness.live.delete(web.id)
  assert.equal(isLiveRoot(harness.ctx, web), false)
  assert.equal(isLiveRoot(harness.ctx, { id: 'bare', session: {} }), false, 'missing live entry is not a root')
})

test('isSubagentSession classifies only the delegated origin', () => {
  assert.equal(isSubagentSession({ header: { origin: 'subagent' } }), true)
  assert.equal(isSubagentSession({ header: { origin: 'fork' } }), false)
  assert.equal(isSubagentSession({ header: { cwd: '/tmp/ws' } }), false)
  assert.equal(isSubagentSession({}), false)
  assert.equal(isSubagentSession(null), false)
})

test('memory maintenance and injected DSH context are classified separately from human input', () => {
  const event = (source) => ({ type: 'user/message', data: { source } })
  assert.equal(isMemoryMaintenanceMessage(event({ kind: 'plugin:meow-memory' })), true)
  assert.equal(isMemoryMaintenanceMessage(event({ kind: 'plugin', plugin: 'meow-memory' })), true)
  assert.equal(isMemoryMaintenanceMessage(event({ kind: 'human' })), false)
  assert.equal(isMemoryMaintenanceMessage(event({ kind: 'plugin', plugin: 'scheduler' })), false)
  assert.equal(isMemoryMaintenanceMessage({ type: 'turn/start' }), false)

  for (const kind of ['agent-instructions', 'compact-checkpoint', 'skill-catalog', 'runtime-context', 'time-context']) {
    assert.equal(isBackgroundContextMessage(event({ kind })), true, `${kind} is injected context`)
  }
  assert.equal(isBackgroundContextMessage(event({ kind: 'human' })), false)
  assert.equal(isBackgroundContextMessage(event({ kind: 'plugin:meow-memory' })), false)
  assert.equal(isBackgroundContextMessage({ type: 'turn/start' }), false)

  assert.equal(isBackgroundUserEvent(event({ kind: 'plugin:meow-memory' })), true)
  assert.equal(isBackgroundUserEvent(event({ kind: 'time-context' })), true)
  assert.equal(isBackgroundUserEvent(event({ kind: 'human' })), false)

  assert.equal(isHumanActivityEvent(event({ kind: 'human' })), true)
  assert.equal(isHumanActivityEvent(event({ kind: 'plugin', plugin: 'scheduler' })), true)
  assert.equal(isHumanActivityEvent(event({ kind: 'plugin:meow-memory' })), false)
  assert.equal(isHumanActivityEvent(event({ kind: 'time-context' })), false)
  assert.equal(isHumanActivityEvent({ type: 'turn/start' }), false)
})

test('turn origins suppress completed background-only turns and keep human, unrelated and failed turns', () => {
  const tracker = createTurnOriginTracker()
  const session = { id: 's1', header: { cwd: '/tmp/ws' } }
  const memory = { type: 'user/message', data: { source: { kind: 'plugin:meow-memory' } } }
  const context = { type: 'user/message', data: { source: { kind: 'time-context' } } }
  const human = { type: 'user/message', data: { source: { kind: 'human' } } }
  const schedulingPlugin = { type: 'user/message', data: { source: { kind: 'plugin', plugin: 'scheduler' } } }
  const completed = { type: 'turn/end', data: { reason: { kind: 'completed' } } }
  const failed = { type: 'turn/end', data: { reason: { kind: 'error' } } }

  tracker.observe(session, { type: 'turn/start' })
  const memoryResult = tracker.observe(session, memory)
  assert.equal(memoryResult.cancelStart, true, 'memory input cancels a pending turn/start notification')
  assert.equal(memoryResult.background, true)
  tracker.observe(session, context)
  const done = tracker.observe(session, completed)
  assert.equal(done.cancelStart, true)
  assert.equal(done.suppressCompletion, true)
  assert.equal(tracker.isBackgroundCompletion(session), true)

  tracker.observe(session, { type: 'turn/start' })
  tracker.observe(session, context)
  assert.equal(tracker.observe(session, completed).suppressCompletion, true, 'synthetic context alone stays silent')

  tracker.observe(session, { type: 'turn/start' })
  tracker.observe(session, memory)
  tracker.observe(session, human)
  assert.equal(tracker.observe(session, completed).suppressCompletion, false, 'mixed turn with human input alerts')

  tracker.observe(session, { type: 'turn/start' })
  tracker.observe(session, memory)
  assert.equal(tracker.observe(session, failed).suppressCompletion, false, 'failed maintenance turn alerts')

  tracker.observe(session, { type: 'turn/start' })
  tracker.observe(session, memory)
  tracker.observe(session, schedulingPlugin)
  assert.equal(tracker.observe(session, completed).suppressCompletion, false, 'unrelated plugin is not memory housekeeping')

  tracker.observe(session, { type: 'turn/start' })
  tracker.observe(session, memory)
  assert.equal(tracker.observe(session, completed).suppressCompletion, true, 'standalone maintenance turn stays silent')
  assert.equal(tracker.observe(session, { type: 'assistant/message' }), undefined)
})

test('idle feature is explicitly opt-in: disabled or missing callback registers no idle listener', () => {
  const agent = makeAgent('s1')
  const harness = makeHarness({ agents: [agent] })
  const sent = []
  const { feature: disabled } = makeFeature(harness, {
    idle: { enabled: false, afterMs: 1 },
    onIdle: (value) => sent.push(value),
  })
  assert.equal(disabled.enabled, false)
  assert.equal(harness.listeners.has('agent/status'), false)
  assert.equal(harness.listeners.has('agent/disposed'), false)

  // Turn-origin tracking still works even when idle delivery is disabled.
  const memory = { type: 'user/message', data: { source: { kind: 'plugin:meow-memory' } } }
  disabled.observeSessionEvent(agent.session, { type: 'turn/start' })
  disabled.observeSessionEvent(agent.session, memory)
  disabled.observeSessionEvent(agent.session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  assert.equal(disabled.isBackgroundCompletion(agent.session), true)
  harness.emit('agent/status', { agent, status: 'idle' })
  assert.deepEqual(sent, [])

  const harness2 = makeHarness({ agents: [agent] })
  const { feature: noCallback } = makeFeature(harness2, { idle: { enabled: true, afterMs: 1 } })
  assert.equal(noCallback.enabled, false)
  assert.equal(harness2.listeners.has('agent/status'), false)
  assert.ok(harness2.warnings.some((line) => /onIdle/.test(line)))
  noCallback.dispose()
  disabled.dispose()

  const noEvents = createIdleFeature({ logger: { warn() {} } }, {
    idle: { enabled: true, afterMs: 1 },
    onIdle: () => {},
    warn: (line) => harness2.warnings.push(line),
    setTimeoutFn: () => 1,
    clearTimeoutFn: () => {},
  })
  assert.equal(noEvents.enabled, false, 'a host without ctx.on degrades instead of throwing')
  assert.ok(harness2.warnings.some((line) => /agent\/status/.test(line)))
  noEvents.dispose()
})

test('idle status: memory dream stays silent; a later human turn still alerts', async () => {
  const session = { id: 's1', header: { cwd: '/tmp/ws' } }
  const agent = makeAgent('s1', { session })
  const harness = makeHarness({ agents: [agent] })
  const sent = []
  const titleService = { get: () => ({ title: 'Named session' }) }
  const onIdle = (value) => {
    const label = sessionLabelOf(value.session, titleService)
    sent.push(idleMessageOf(value.session, { sessionLabel: label, config: {} }))
  }
  const { feature, timers } = makeFeature(harness, { onIdle })
  try {
    const feed = (...events) => events.forEach((event) => feature.observeSessionEvent(session, event))
    const idle = async () => {
      harness.emit('agent/status', { agent, status: 'idle' })
      timers.advance(1)
      await settle()
    }
    const memory = { type: 'user/message', data: { source: { kind: 'plugin:meow-memory' } } }
    const human = { type: 'user/message', data: { source: { kind: 'human' } } }
    const synthetic = ['agent-instructions', 'compact-checkpoint', 'skill-catalog', 'runtime-context', 'time-context']
      .map((kind) => ({ type: 'user/message', data: { source: { kind } } }))
    const completed = { type: 'turn/end', data: { reason: { kind: 'completed' } } }

    feed({ type: 'turn/start' }, memory, ...synthetic, memory, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'this group is consolidated' }] } } }, completed)
    await idle()
    assert.deepEqual(sent, [], 'memory consolidation must not produce an idle alert')

    feed({ type: 'turn/start' }, ...synthetic, completed)
    await idle()
    assert.deepEqual(sent, [], 'synthetic context alone must not produce an idle alert')

    feed({ type: 'turn/start' }, human, completed)
    feed({ type: 'turn/start' }, memory, ...synthetic, completed)
    await idle()
    assert.equal(sent.length, 0, 'automatic memory work must not turn a pending human idle into a maintenance alert')

    feed({ type: 'turn/start' }, memory, completed)
    await idle()
    assert.equal(sent.length, 0, 'subsequent memory-only turns stay silent')

    feed({ type: 'turn/start' }, human, completed)
    await idle()
    assert.equal(sent.length, 1, 'a human turn that actually becomes idle still alerts')
    assert.equal(sent[0].title, '⏸ Session idle — Named session')
    assert.equal(sent[0].level, 'active')

    feed({ type: 'turn/start' }, memory, human, completed)
    await idle()
    assert.equal(sent.length, 2, 'a mixed turn with real human input still alerts')

    feed({ type: 'turn/start' }, memory,
      { type: 'user/message', data: { source: { kind: 'plugin', plugin: 'scheduler' } } }, completed)
    await idle()
    assert.equal(sent.length, 3, 'an unrelated plugin turn must not be mistaken for memory housekeeping')

    feed({ type: 'turn/start' }, memory, completed)
    await idle()
    assert.equal(sent.length, 3, 'another maintenance-only turn stays silent')

    feed({ type: 'turn/start' }, memory, { type: 'turn/end', data: { reason: { kind: 'error' } } })
    await idle()
    assert.equal(sent.length, 4, 'a failed maintenance turn must still alert')
  } finally {
    feature.dispose()
  }
})

test('idle waits for inbox work, an armed active goal, and running/stopping jobs', async () => {
  const scenarios = [
    {
      name: 'inbox',
      setup: (agent) => { agent.inbox.nextTurn.push({ id: 'm1' }) },
      release: (agent) => { agent.inbox.nextTurn.length = 0 },
    },
    {
      name: 'armed goal',
      services: (agent) => ({
        goals: { get: (value) => (value === agent ? { phase: 'active', activation: 'armed' } : undefined) },
      }),
      setup: (agent, state) => { state.goal = { phase: 'active', activation: 'armed' } },
      release: (agent, state) => { state.goal = { phase: 'active', activation: 'disarmed' } },
    },
    {
      name: 'running job',
      setup: (agent, state) => { state.jobs = [{ owner: agent.id, status: 'running' }] },
      release: (agent, state) => { state.jobs = [{ owner: agent.id, status: 'completed' }] },
    },
  ]

  for (const scenario of scenarios) {
    const agent = makeAgent(`s-${scenario.name.replaceAll(' ', '-')}`)
    const state = { goal: undefined, jobs: [] }
    const services = scenario.services?.(agent) ?? {}
    if (scenario.name === 'armed goal') {
      services.goals = { get: () => state.goal }
    }
    if (scenario.name === 'running job') {
      services.jobs = { list: (owner) => { assert.equal(owner, agent.id, 'jobs.list is queried by owner id'); return state.jobs } }
    }
    if (scenario.name === 'inbox') scenario.setup(agent, state)
    else scenario.setup(agent, state)
    const harness = makeHarness({ agents: [agent], services })
    const sent = []
    const { feature, timers } = makeFeature(harness, { onIdle: (value) => sent.push(value) })
    try {
      harness.emit('agent/status', { agent, status: 'idle' })
      timers.advance(1)
      await settle()
      assert.equal(sent.length, 0, `${scenario.name}: pending work must delay the idle alert`)
      assert.equal(timers.pendingCount(), 1, `${scenario.name}: check is rescheduled`)

      if (scenario.release) scenario.release(agent, state)
      if (scenario.name === 'running job') state.jobs = [{ owner: agent.id, status: 'completed' }]
      timers.advance(1)
      await settle()
      assert.equal(sent.length, 1, `${scenario.name}: alert fires after the work settles`)
      assert.equal(sent[0], agent)
    } finally {
      feature.dispose()
    }
  }
})

test('idle waits for subagent tree work and rechecks the root (waitForTreeWork)', async () => {
  const agent = makeAgent('root')
  const pending = Promise.withResolvers()
  let calls = 0
  let observedRoot
  const services = {
    subagents: {
      waitForTreeWork: (root) => {
        observedRoot = root
        calls += 1
        return calls === 1 ? pending.promise : Promise.resolve(false)
      },
    },
  }
  const harness = makeHarness({ agents: [agent], services })
  const sent = []
  const { feature, timers } = makeFeature(harness, { onIdle: (value) => sent.push(value) })
  try {
    harness.emit('agent/status', { agent, status: 'idle' })
    timers.advance(1)
    await settle()
    assert.equal(observedRoot, agent)
    assert.deepEqual(sent, [])
    pending.resolve(true)
    await settle()
    assert.deepEqual(sent, [])
    assert.equal(timers.pendingCount(), 1)
    timers.advance(1)
    await settle()
    assert.equal(sent.length, 1)
    assert.deepEqual(harness.warnings, [])
  } finally {
    pending.resolve(false)
    feature.dispose()
  }
})

test('idle falls back to waitForChildren on hosts that renamed the subagent tree wait', async () => {
  const agent = makeAgent('root')
  let calls = 0
  const services = {
    subagents: {
      waitForChildren: (root) => {
        assert.equal(root, agent)
        calls += 1
        return Promise.resolve(false)
      },
    },
  }
  const harness = makeHarness({ agents: [agent], services })
  const sent = []
  const { feature, timers } = makeFeature(harness, { onIdle: (value) => sent.push(value) })
  try {
    harness.emit('agent/status', { agent, status: 'idle' })
    timers.advance(1)
    await settle()
    assert.equal(sent.length, 1)
    assert.ok(calls >= 2, 'root is rechecked after the child wait')
  } finally {
    feature.dispose()
  }
})

test('subagent, detached, and non-idle agents never produce idle alerts', async () => {
  const root = makeAgent('root')
  const child = makeAgent('child', { origin: 'subagent' })
  const detached = makeAgent('detached')
  const harness = makeHarness({ agents: [root, child] })
  const sent = []
  const { feature, timers } = makeFeature(harness, { onIdle: (value) => sent.push(value) })
  try {
    harness.emit('agent/status', { agent: child, status: 'idle' })
    harness.emit('agent/status', { agent: detached, status: 'idle' })
    timers.advance(10)
    await settle()
    assert.deepEqual(sent, [])

    harness.emit('agent/status', { agent: root, status: 'idle' })
    harness.emit('agent/status', { agent: root, status: 'running' })
    timers.advance(10)
    await settle()
    assert.deepEqual(sent, [], 'running status cancels the pending idle check')
    assert.deepEqual(harness.warnings, [])
  } finally {
    feature.dispose()
  }
})

test('dispose and agent/disposed clear pending idle checks and unregister listeners', async () => {
  const agent = makeAgent('s1')
  const harness = makeHarness({ agents: [agent] })
  const sent = []
  const { feature, timers } = makeFeature(harness, { onIdle: (value) => sent.push(value) })
  harness.emit('agent/status', { agent, status: 'idle' })
  assert.equal(timers.pendingCount(), 1)
  feature.dispose()
  assert.equal(timers.pendingCount(), 0)
  assert.equal((harness.listeners.get('agent/status') ?? []).length, 0, 'status listener unregistered')
  timers.advance(10)
  await settle()
  assert.deepEqual(sent, [])

  const harness2 = makeHarness({ agents: [agent] })
  const sent2 = []
  const { feature: feature2, timers: timers2 } = makeFeature(harness2, { onIdle: (value) => sent2.push(value) })
  harness2.emit('agent/status', { agent, status: 'idle' })
  assert.equal(timers2.pendingCount(), 1)
  harness2.emit('agent/disposed', { agent })
  assert.equal(timers2.pendingCount(), 0)
  timers2.advance(10)
  await settle()
  assert.deepEqual(sent2, [])
  feature2.dispose()
})

test('idle messages preserve title-prefix, session-label, summary-cap, and Telegram compact contracts', () => {
  assert.equal(workspaceNameOf({ id: 's1', header: { cwd: '/tmp/dsh-notifier' } }), 'dsh-notifier')
  assert.equal(workspaceNameOf({ id: 's1', header: { cwd: '' } }), 's1')
  assert.equal(workspaceNameOf({ id: 's1', header: {} }), 's1')
  assert.equal(workspaceNameOf({ id: 's1' }), 's1')

  const session = { id: 's-idle', header: { cwd: '/tmp/dsh-notifier' } }
  const title = '  YAY-87 — Add session titles  '
  assert.equal(sessionLabelOf(session, { get: () => ({ title }) }), 'YAY-87 — Add session titles')
  assert.equal(sessionLabelOf(session, { get: () => undefined }), 'dsh-notifier')
  assert.equal(sessionLabelOf({ id: 's1' }, { get: () => { throw new Error('projection unavailable') } }), 's1')

  const intent = idleIntentOf({ id: 's-idle', session })
  assert.equal(intent.event, 'agent/idle')
  assert.equal(intent.headline, IDLE_HEADLINE)
  assert.equal(intent.level, 'active')
  assert.equal(intent.detail, 'Session s-idle is waiting for input.')
  assert.equal(idleIntentOf({ id: '0123456789abcdef' }).detail, 'Session 01234567 is waiting for input.')

  const message = idleMessageOf(session, {
    sessionLabel: 'YAY-87 — Add session titles',
    config: { titlePrefix: '[dsh]', summaryMaxChars: 500 },
    agent: { id: 's-idle' },
  })
  assert.deepEqual(message, {
    title: '[dsh] ⏸ Session idle — YAY-87 — Add session titles',
    content: 'Session s-idle is waiting for input.',
    level: 'active',
  })
  const short = idleMessageOf(session, { sessionLabel: '', config: { summaryMaxChars: 5 } })
  assert.equal(short.title, '⏸ Session idle')
  assert.equal(short.content, 'Sessi…')

  const options = idleTelegramOptionsOf('  YAY-87 — Add session titles  ')
  assert.equal(options.telegramBoldSessionLabel, 'YAY-87 — Add session titles')
  assert.equal(options.telegramCompactTitle, '⏸ YAY-87 — Add session titles')
  assert.ok(message.title.endsWith(` — ${options.telegramBoldSessionLabel}`))
  assert.ok(options.telegramCompactTitle.endsWith(` ${options.telegramBoldSessionLabel}`))
  assert.deepEqual(idleTelegramOptionsOf(''), {})
  assert.deepEqual(idleTelegramOptionsOf(undefined), {})
})
