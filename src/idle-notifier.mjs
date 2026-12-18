// dsh-notifier idle-notifier.mjs
// True-idle notifications: a root session alerts only once it is genuinely idle.
//
// This module is an explicit opt-in layer. Nothing here subscribes on import;
// the assembly must pass `idle: { enabled: true, afterMs }` and an `onIdle`
// callback to `createIdleFeature()`. The feature keeps the following guarantees:
//  - root-only: idle checks use the live `agents.get()` entry and reject
//    `session.header.origin === 'subagent'`; detached instances never alert;
//  - true idle: `agent.whenIdle()`, pending inbox work, armed active goals,
//    running/stopping jobs, and descendant tree work are all joined/rechecked
//    before the callback runs;
//  - background silence: a completed turn made only of meow-memory maintenance
//    messages and injected DSH context neither alerts as idle nor emits its own
//    turn/end notification, and those messages do not cancel a human grace window;
//  - ordinary Web sessions: headers without `origin`, sessions without inbox or
//    optional services, and hosts lacking `ctx.get()` still alert normally.
//
// Integration contract (implemented in src/config.mjs and
// src/event-listener.mjs; src/index.mjs needs no idle-specific change):
//  1. src/config.mjs normalizes events.idle to
//     { enabled: rawEvents.idle?.enabled === true,
//       afterMs: finite ? Math.max(5_000, value) : 30_000 }
//     so idle stays disabled unless explicitly enabled.
//  2. src/index.mjs already injects sessionTitle and subagents; event-listener
//     resolves the title service via ctx.get('sessionTitle', false).
//  3. src/event-listener.mjs:
//     const idle = createIdleFeature(ctx, {
//       idle: events.idle,
//       onIdle: (agent) => push(idleIntentOf(agent), agent.session),
//       warn,
//     })
//     - at the top of sessionListener: if (isSubagentSession(session)) return;
//       call idle.observeSessionEvent(session, event) on every remaining event
//       before turning user/* events into grace.activity() (skip when
//       !idle.isHumanActivity(event)).
//     - when observeSessionEvent returns cancelStart, cancel the pending
//       `start:<sessionId>` debounce entry; use `start:<id>` / `end:<id>` keys
//       so a memory turn cannot replace a pending human turn/end.
//     - after mapping turn/end, return when idle.isBackgroundCompletion(session).
//     - skip agent/error for isSubagentSession(agent?.session).
//     - in push, for agent/idle build the message with idleMessageOf(session,
//       { sessionLabel: sessionLabelOf(session, sessionTitle), config }) and
//       pass idleTelegramOptionsOf(sessionLabel) to notifier.notifyAll.
//     - call idle.dispose() from the event-listener cleanup.
//  4. Compact Telegram formatting (owned by notify/adapters; see the handoff
//     for the exact shared-file diff): forward
//     sendOptions.telegramBoldSessionLabel/telegramCompactTitle through
//     createNotifier().notifyAll to sendOne, and let Telegram send() attach
//     `entities: [{ type: 'bold', offset, length }]` with no parse_mode.

import { basename } from 'node:path'
import { isLiveRoot } from './live-root.mjs'

export { isLiveRoot }

/** Headline used for the idle notification on every channel. */
export const IDLE_HEADLINE = '⏸ Session idle'

const BACKGROUND_CONTEXT_KINDS = new Set([
  'agent-instructions',
  'compact-checkpoint',
  'skill-catalog',
  'runtime-context',
  'time-context',
])

const DEFAULT_AFTER_MS = 30_000

/** 取会话所属工作区名：cwd 末段，否则 session id。与 event-listener 的标题回退规则一致。 */
export function workspaceNameOf(session) {
  const cwd = session?.header?.cwd
  if (typeof cwd !== 'string' || cwd.length === 0) return String(session?.id ?? '')
  const name = basename(cwd)
  return name !== '' ? name : String(session?.id ?? '')
}

/**
 * 取 Host 向用户展示的会话标签：持久 session title 优先，回退 workspace 末段，再回退 session id。
 * title service 读取失败时必须 fail-soft，不能阻断通知。
 * @param {object} session - Live session.
 * @param {{ get?: (session: object) => { title?: string } | undefined }} [sessionTitle] - Title projection.
 * @returns {string} Non-empty label used in titles and Telegram compact formatting.
 */
export function sessionLabelOf(session, sessionTitle) {
  try {
    const title = sessionTitle?.get?.(session)?.title
    if (typeof title === 'string' && title.trim() !== '') return title.trim()
  } catch { /* title projection 不可用时走稳定回退 */ }
  return workspaceNameOf(session)
}

/** Whether a session event belongs to a delegated subagent Session. */
export function isSubagentSession(session) {
  return session?.header?.origin === 'subagent'
}

/**
 * 区分后台记忆整理与真正的用户输入。
 * @param {object} event - Session event.
 * @returns {boolean} True for meow-memory plugin user/message events.
 */
export function isMemoryMaintenanceMessage(event) {
  return event?.type === 'user/message'
    && (event.data?.source?.kind === 'plugin:meow-memory'
      || (event.data?.source?.kind === 'plugin' && event.data.source.plugin === 'meow-memory'))
}

/**
 * Context supplied by DSH is not another human request inside a memory turn.
 * @param {object} event - Session event.
 * @returns {boolean} True for injected DSH context user/message events.
 */
export function isBackgroundContextMessage(event) {
  return event?.type === 'user/message'
    && BACKGROUND_CONTEXT_KINDS.has(event.data?.source?.kind)
}

/** Whether a user/message-like event is memory maintenance or injected DSH context. */
export function isBackgroundUserEvent(event) {
  return isMemoryMaintenanceMessage(event) || isBackgroundContextMessage(event)
}

/**
 * Whether a session event proves a human is typing/active. Memory maintenance
 * and injected DSH context must not cancel a pending grace window.
 * @param {object} event - Session event.
 * @returns {boolean} True for non-background user/* events.
 */
export function isHumanActivityEvent(event) {
  return typeof event?.type === 'string' && event.type.startsWith('user/') && !isBackgroundUserEvent(event)
}

/**
 * 跟踪每个会话最近一轮 turn 的用户来源。只有「本轮全由 meow-memory 整理与
 * DSH 注入上下文组成，且以 completed 正常结束」才属于后台完成，既不发
 * turn/end 通知，也不触发 idle 通知。
 * @returns {object} Tracker with observe/isBackgroundCompletion/get.
 */
export function createTurnOriginTracker() {
  const origins = new WeakMap()
  const isObject = (value) => value !== null && typeof value === 'object'
  const backgroundCompletion = (origin) => origin !== undefined
    && origin.completed === true && origin.onlyBackground === true && origin.sawBackground === true

  const get = (session) => (isObject(session) ? origins.get(session) : undefined)

  return {
    /**
     * Record one session event and report how the event-listener should react.
     * @param {object} session - Live session.
     * @param {object} event - Session event.
     * @returns {{ event: string, cancelStart?: boolean, background?: boolean, human?: boolean, suppressCompletion?: boolean } | undefined}
     *   `cancelStart` asks the caller to cancel a pending `start:<sessionId>`
     *   debounce entry; `suppressCompletion` is true for a background-only
     *   completed turn/end.
     */
    observe(session, event) {
      if (!isObject(session) || !isObject(event)) return undefined
      if (event.type === 'turn/start') {
        origins.set(session, { onlyBackground: true, sawBackground: false, completed: false })
        return { event: 'turn/start', cancelStart: false }
      }
      if (event.type === 'user/message') {
        const origin = origins.get(session)
        const memory = isMemoryMaintenanceMessage(event)
        const background = memory || isBackgroundContextMessage(event)
        if (origin !== undefined) {
          if (background) origin.sawBackground = true
          else origin.onlyBackground = false
        }
        return {
          event: 'user/message',
          cancelStart: memory && origin !== undefined,
          background,
          human: !background,
        }
      }
      if (event.type === 'turn/end') {
        const origin = origins.get(session)
        if (origin !== undefined) origin.completed = event.data?.reason?.kind === 'completed'
        return {
          event: 'turn/end',
          cancelStart: true,
          suppressCompletion: backgroundCompletion(origin),
        }
      }
      return undefined
    },
    /** Whether the latest completed turn was background-only. */
    isBackgroundCompletion(session) {
      return backgroundCompletion(get(session))
    },
    /** Copy of the tracked origin state for diagnostics/tests. */
    get(session) {
      const origin = get(session)
      return origin === undefined ? undefined : { ...origin }
    },
  }
}

/** Idle notification intent; detail carries only the short session id. */
export function idleIntentOf(agent) {
  const id = String(agent?.id ?? '')
  return {
    event: 'agent/idle',
    kind: 'idle',
    headline: IDLE_HEADLINE,
    level: 'active',
    detail: `Session ${id.slice(0, 8)} is waiting for input.`,
  }
}

/**
 * Assemble the idle notification exactly like `intentToMessage` with a session
 * label: `[prefix ]⏸ Session idle — <label>`, optional summary truncation.
 * Non-Telegram channels keep this full title.
 * @param {object} session - Session used for the short id when no agent is given.
 * @param {object} [options]
 * @param {string} [options.sessionLabel] - Resolved label to append.
 * @param {object} [options.config] - Resolved config (`titlePrefix`, `summaryMaxChars`).
 * @param {object} [options.agent] - Agent whose id is used in the detail (defaults to session).
 * @returns {{ title: string, content: string, level: string }} Notification message.
 */
export function idleMessageOf(session, { sessionLabel = '', config = {}, agent } = {}) {
  const prefix = typeof config?.titlePrefix === 'string' ? config.titlePrefix.trim() : ''
  const label = typeof sessionLabel === 'string' ? sessionLabel.trim() : ''
  const title = `${prefix.length > 0 ? `${prefix} ` : ''}${IDLE_HEADLINE}${label.length > 0 ? ` — ${label}` : ''}`
  const id = String(agent?.id ?? session?.id ?? '')
  let content = `Session ${id.slice(0, 8)} is waiting for input.`
  const maxChars = typeof config?.summaryMaxChars === 'number' && Number.isFinite(config.summaryMaxChars)
    ? Math.max(0, Math.trunc(config.summaryMaxChars))
    : 500
  if (maxChars > 0 && content.length > maxChars) content = `${content.slice(0, maxChars)}…`
  return { title, content, level: 'active' }
}

/**
 * Telegram compact-format options for an idle notification. The notify layer
 * contracts expect `title` to end with ` — <label>` and `compactTitle` to end
 * with ` <label>`, then Telegram bolds only the label using `entities`.
 * @param {string} sessionLabel - Non-empty resolved session label.
 * @returns {{ telegramBoldSessionLabel: string, telegramCompactTitle: string } | object}
 */
export function idleTelegramOptionsOf(sessionLabel) {
  const label = typeof sessionLabel === 'string' ? sessionLabel.trim() : ''
  if (label.length === 0) return {}
  return {
    telegramBoldSessionLabel: label,
    telegramCompactTitle: `⏸ ${label}`,
  }
}

function normalizeAfterMs(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : DEFAULT_AFTER_MS
}

/**
 * Create the idle feature. Subscription happens only when
 * `options.idle.enabled === true` AND `options.onIdle` is a function; otherwise
 * the returned feature is inert for idle delivery but still tracks turn origins
 * for background suppression.
 * @param {object} ctx - Cordis context (`ctx.on`, `ctx.get`, `ctx.agents`).
 * @param {object} [options]
 * @param {{ enabled?: boolean, afterMs?: number }} [options.idle] - Explicit opt-in idle config.
 * @param {(agent: object) => unknown} [options.onIdle] - Explicit notification callback.
 * @param {(message: string) => void} [options.warn] - Warning sink.
 * @param {ReturnType<typeof createTurnOriginTracker>} [options.tracker] - Shared origin tracker.
 * @param {Function} [options.setTimeoutFn] - Injectable timer for tests.
 * @param {Function} [options.clearTimeoutFn] - Injectable timer for tests.
 * @returns {object} Feature handle: `enabled`, `observeSessionEvent`, `isBackgroundCompletion`, `isHumanActivity`, `tracker`, `dispose`.
 */
export function createIdleFeature(ctx, options = {}) {
  const tracker = options.tracker ?? createTurnOriginTracker()
  const warn = typeof options.warn === 'function' ? options.warn : () => {}
  const setTimeoutFn = typeof options.setTimeoutFn === 'function'
    ? options.setTimeoutFn
    : globalThis.setTimeout?.bind(globalThis)
  const clearTimeoutFn = typeof options.clearTimeoutFn === 'function'
    ? options.clearTimeoutFn
    : globalThis.clearTimeout?.bind(globalThis)
  const idleConfig = (options.idle !== null && typeof options.idle === 'object') ? options.idle : {}
  const requested = idleConfig.enabled === true
  const onIdle = typeof options.onIdle === 'function' ? options.onIdle : null
  const afterMs = normalizeAfterMs(idleConfig.afterMs)
  let active = requested
  let disposed = false
  const idleTimers = new Map()

  if (requested && onIdle === null) {
    active = false
    warn('events.idle 已启用但未提供 onIdle 回调，空闲通知未注册')
  }

  const clearIdleTimer = (id) => {
    const entry = idleTimers.get(id)
    if (entry?.timer != null) {
      try { clearTimeoutFn(entry.timer) } catch { /* 定时器清理失败不致命 */ }
    }
    idleTimers.delete(id)
  }

  const getService = (name) => {
    try {
      return typeof ctx?.get === 'function' ? ctx.get(name, false) : undefined
    } catch { return undefined }
  }

  const hasWorkingChild = async (root) => {
    const subagents = getService('subagents')
    if (subagents === null || subagents === undefined) return false
    if (typeof subagents.waitForTreeWork === 'function') return subagents.waitForTreeWork(root)
    if (typeof subagents.waitForChildren === 'function') return subagents.waitForChildren(root)
    return false
  }

  const rootHasWork = (agent) => {
    if (agent?.status !== 'idle' || !isLiveRoot(ctx, agent)) return true
    const inbox = agent.inbox
    if ((inbox?.nextTurn?.length ?? 0) > 0 || (inbox?.nextStep?.length ?? 0) > 0) return true
    const goal = getService('goals')?.get?.(agent)
    if (goal?.phase === 'active' && goal.activation === 'armed') return true
    const jobs = getService('jobs')?.list?.(agent.id) ?? []
    return Array.isArray(jobs) && jobs.some((job) => job?.owner === agent.id
      && (job.status === 'running' || job.status === 'stopping'))
  }

  const idleListener = ({ agent, status } = {}) => {
    if (!active || disposed || agent?.id === undefined || agent?.id === null) return
    const id = String(agent.id)
    clearIdleTimer(id)
    if (status !== 'idle' || !isLiveRoot(ctx, agent)) return
    const entry = { timer: null }
    const check = async () => {
      entry.timer = null
      try {
        if (typeof agent.whenIdle === 'function') await agent.whenIdle()
        if (idleTimers.get(id) !== entry) return
        if (rootHasWork(agent) || await hasWorkingChild(agent)) {
          if (idleTimers.get(id) === entry) entry.timer = setTimeoutFn(check, afterMs)
          return
        }
        if (typeof agent.whenIdle === 'function') await agent.whenIdle()
        if (idleTimers.get(id) !== entry) return
        if (rootHasWork(agent) || await hasWorkingChild(agent)) {
          if (idleTimers.get(id) === entry) entry.timer = setTimeoutFn(check, afterMs)
          return
        }
        if (idleTimers.get(id) !== entry) return
        if (rootHasWork(agent)) {
          entry.timer = setTimeoutFn(check, afterMs)
          return
        }
        idleTimers.delete(id)
        if (tracker.isBackgroundCompletion(agent.session)) return
        try {
          const result = onIdle(agent)
          if (result !== null && typeof result?.then === 'function') {
            result.catch((error) => warn(`idle notification failed: ${error instanceof Error ? error.message : String(error)}`))
          }
        } catch (error) {
          warn(`idle notification failed: ${error instanceof Error ? error.message : String(error)}`)
        }
      } catch (error) {
        if (idleTimers.get(id) === entry) idleTimers.delete(id)
        warn(`idle check failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    entry.timer = setTimeoutFn(check, afterMs)
    idleTimers.set(id, entry)
  }

  const disposedListener = (payload) => {
    const agent = payload?.agent ?? payload
    const id = agent?.id
    if (id !== undefined && id !== null) clearIdleTimer(String(id))
  }

  const subscribe = (event, listener, required) => {
    if (typeof ctx?.on !== 'function') {
      if (required) warn(`idle event registration failed: ${event} (ctx.on unavailable)`)
      return null
    }
    try {
      return ctx.on(event, listener, { global: true })
    } catch (firstError) {
      try {
        return ctx.on(event, listener)
      } catch {
        if (required) {
          warn(`idle event registration failed: ${event} (${firstError instanceof Error ? firstError.message : String(firstError)})`)
        }
        return null
      }
    }
  }

  let disposeStatus = null
  let disposeDisposed = null
  if (active) {
    disposeStatus = subscribe('agent/status', idleListener, true)
    if (disposeStatus === null) active = false
    disposeDisposed = subscribe('agent/disposed', disposedListener, false)
  }

  const dispose = () => {
    if (disposed) return
    disposed = true
    for (const id of [...idleTimers.keys()]) clearIdleTimer(id)
    try { disposeStatus?.() } catch { /* 反注册失败不致命 */ }
    try { disposeDisposed?.() } catch { /* 反注册失败不致命 */ }
  }

  return {
    get enabled() { return active },
    tracker,
    observeSessionEvent(session, event) { return tracker.observe(session, event) },
    isBackgroundCompletion(session) { return tracker.isBackgroundCompletion(session) },
    isHumanActivity(event) { return isHumanActivityEvent(event) },
    dispose,
  }
}
