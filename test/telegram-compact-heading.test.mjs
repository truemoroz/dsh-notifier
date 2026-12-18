import test from 'node:test'
import assert from 'node:assert/strict'
import { createNotifier } from '../src/notify.mjs'
import { resolveConfig } from '../src/config.mjs'
import * as telegram from '../src/adapters/telegram.mjs'
import './helpers/urlguard-public.mjs'

const TELEGRAM_CHANNEL = { type: 'telegram', botToken: 'TEST_TOKEN', chatId: '7' }
const WEBHOOK_CHANNEL = { type: 'webhook', url: 'http://hook.example.test/hook' }

function makeNotifier(channels, options = {}) {
  const resolved = resolveConfig({ channels })
  assert.equal(resolved.skipped.length, 0)
  return createNotifier({ logger: { warn() {} } }, resolved.channels, options)
}

function captureFetch(calls) {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    const parsed = JSON.parse(init.body)
    calls.push({ url: String(url), body: parsed })
    if (String(url).includes('/bot')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: 1 } }) }
    }
    return { ok: true, status: 200, json: async () => ({}) }
  }
  return () => { globalThis.fetch = originalFetch }
}

function telegramBodyOf(calls) {
  return calls.find((call) => call.url.includes('/botTEST_TOKEN/')).body
}

function webhookBodyOf(calls) {
  return calls.find((call) => call.url === WEBHOOK_CHANNEL.url).body
}

test('notifyAll gives Telegram a compact bold heading without changing other channels', async () => {
  const label = 'Ручная приёмка приватного хранилища AKV-103'
  const title = `⏸ Session idle — ${label}`
  const compactTitle = `⏸ ${label}`
  const content = 'Session s-idle is waiting for input.'
  const calls = []
  const restore = captureFetch(calls)
  try {
    const notifier = makeNotifier([TELEGRAM_CHANNEL, WEBHOOK_CHANNEL])
    const outcome = await notifier.notifyAll({ title, content, level: 'active' }, {
      telegramBoldSessionLabel: label,
      telegramCompactTitle: compactTitle,
    })
    assert.equal(outcome.ok, true)
    assert.deepEqual(outcome.accepted.sort(), ['telegram', 'webhook'])
    assert.deepEqual(outcome.delivered.sort(), ['telegram', 'webhook'])
    assert.deepEqual(outcome.failed, [])
    const telegramBody = telegramBodyOf(calls)
    assert.equal(telegramBody.text, `${compactTitle}\n\n${content}`)
    assert.deepEqual(telegramBody.entities, [{ type: 'bold', offset: compactTitle.length - label.length, length: label.length }])
    assert.equal(telegramBody.parse_mode, undefined, 'Telegram must not parse Markdown')
    const webhookBody = webhookBodyOf(calls)
    assert.equal(webhookBody.title, title)
    assert.equal(webhookBody.content, content)
  } finally {
    restore()
  }
})

test('notifyAll supports the question prefix and leaves unmatched titles untouched', async () => {
  const label = 'Named session'
  const calls = []
  const restore = captureFetch(calls)
  try {
    const notifier = makeNotifier([TELEGRAM_CHANNEL])
    await notifier.notifyAll({ title: `❓ — ${label}`, content: 'Choose?', level: 'timeSensitive' }, {
      telegramBoldSessionLabel: label,
      telegramCompactTitle: `❓ ${label}`,
    })
    const compactBody = telegramBodyOf(calls)
    assert.equal(compactBody.text, `❓ ${label}\n\nChoose?`)
    assert.deepEqual(compactBody.entities, [{ type: 'bold', offset: 2, length: label.length }])
    assert.equal(compactBody.parse_mode, undefined)

    calls.length = 0
    await notifier.notifyAll({ title: 'Task completed', content: 'Done', level: 'active' }, {
      telegramBoldSessionLabel: label,
      telegramCompactTitle: `❓ ${label}`,
    })
    const plainBody = telegramBodyOf(calls)
    assert.equal(plainBody.text, 'Task completed\n\nDone')
    assert.equal(plainBody.entities, undefined)
    assert.equal(plainBody.parse_mode, undefined)
  } finally {
    restore()
  }
})

test('notify(channel, msg, options) applies compact heading only to Telegram', async () => {
  const label = 'idle-label'
  const title = `⏸ Session idle — ${label}`
  const compactTitle = `⏸ ${label}`
  const content = 'waiting'
  const calls = []
  const restore = captureFetch(calls)
  try {
    const notifier = makeNotifier([TELEGRAM_CHANNEL, WEBHOOK_CHANNEL])
    const telegramResult = await notifier.notify('telegram', { title, content, level: 'active' }, {
      telegramBoldSessionLabel: label,
      telegramCompactTitle: compactTitle,
      source: { kind: 'test' },
    })
    const webhookResult = await notifier.notify('webhook', { title, content, level: 'active' }, {
      telegramBoldSessionLabel: label,
      telegramCompactTitle: compactTitle,
      source: { kind: 'test' },
    })
    assert.equal(telegramResult.ok, true)
    assert.equal(webhookResult.ok, true)
    const telegramBody = telegramBodyOf(calls)
    assert.equal(telegramBody.text, `${compactTitle}\n\n${content}`)
    assert.deepEqual(telegramBody.entities, [{ type: 'bold', offset: 2, length: label.length }])
    const webhookBody = webhookBodyOf(calls)
    assert.equal(webhookBody.title, title)
    assert.equal(webhookBody.content, content)
  } finally {
    restore()
  }
})

test('Telegram adapter emits UTF-16 bold entity offsets and ignores invalid ranges', async () => {
  const calls = []
  const restore = captureFetch(calls)
  try {
    const resolved = telegram.resolve({ botToken: 'TEST_TOKEN', chatId: '7' })
    const text = '⏸ 🚀 Launch\n\nbody'
    const offset = '⏸ 🚀 '.length
    const length = 'Launch'.length
    await telegram.send(resolved, { title: '⏸ 🚀 Launch', content: 'body' }, {
      boldRange: { offset, length },
    })
    const body = telegramBodyOf(calls)
    assert.equal(body.text, text)
    assert.equal(offset, 5, 'UTF-16 offset counts the astral emoji as two units')
    assert.deepEqual(body.entities, [{ type: 'bold', offset, length }])
    assert.equal(body.parse_mode, undefined)

    calls.length = 0
    await telegram.send(resolved, { title: '⏸ 🚀 Launch', content: 'body' }, {
      boldRange: { offset: 2, length: 1 },
    })
    assert.equal(telegramBodyOf(calls).entities, undefined, 'a range splitting a surrogate pair is dropped')

    calls.length = 0
    await telegram.send(resolved, { title: '⏸ 🚀 Launch', content: 'body' }, {
      boldRange: { offset: 0, length: 999 },
    })
    assert.equal(telegramBodyOf(calls).entities, undefined, 'an out-of-bounds range is dropped')
  } finally {
    restore()
  }
})

test('Long Telegram compact messages keep segmentation and bold the label in its segment', async () => {
  const label = 'SessionA'
  const title = `❓ — ${label}`
  const compactTitle = `❓ ${label}`
  const content = 'x'.repeat(220)
  const calls = []
  const restore = captureFetch(calls)
  try {
    const notifier = makeNotifier([TELEGRAM_CHANNEL], { segment: { enabled: true, maxCodepoints: 60 } })
    const outcome = await notifier.notifyAll({ title, content, level: 'timeSensitive' }, {
      telegramBoldSessionLabel: label,
      telegramCompactTitle: compactTitle,
    })
    assert.equal(outcome.ok, true)
    assert.ok(calls.length > 1, 'long content is still segmented')
    const total = calls.length
    const firstPrefix = `（1/${total}）`
    const firstBody = calls[0].body
    assert.ok(firstBody.text.startsWith(`${firstPrefix}${compactTitle}\n\n`))
    assert.deepEqual(firstBody.entities, [{
      type: 'bold',
      offset: firstPrefix.length + 2,
      length: label.length,
    }])
    assert.equal(firstBody.parse_mode, undefined)
    for (let i = 1; i < calls.length; i += 1) {
      assert.ok(calls[i].body.text.startsWith(`（${i + 1}/${total}）`))
      assert.equal(calls[i].body.entities, undefined)
    }
  } finally {
    restore()
  }
})
