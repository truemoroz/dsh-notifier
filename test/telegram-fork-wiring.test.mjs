import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { apply } from '../src/index.mjs'

test('the plugin preserves legacy Telegram settings and files a forward without routing it', async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), 'notifier-telegram-wiring-'))
  t.after(() => rm(stateDir, { recursive: true, force: true }))
  const tools = new Map()
  const cleanup = []
  const sends = []
  let delivered = false
  let sideEffects = 0
  const forward = {
    update_id: 42,
    message: {
      message_id: 9,
      from: { id: 123 },
      chat: { id: 123, type: 'private' },
      forward_origin: { type: 'hidden_user', sender_user_name: 'Example', date: 1234 },
      text: '/stop',
    },
  }
  t.mock.method(globalThis, 'fetch', async (url) => {
    const action = String(url).split('/').at(-1)
    if (action === 'getUpdates') {
      if (delivered) {
        await delay(5)
        return Response.json({ ok: true, result: [] })
      }
      delivered = true
      return Response.json({ ok: true, result: [forward] })
    }
    if (action === 'sendMessage') sends.push(action)
    return Response.json({ ok: true, result: { message_id: 99 } })
  })
  const ctx = {
    logger: { warn() {} },
    tools: { register(tool) { tools.set(tool.name, tool); return () => tools.delete(tool.name) } },
    agents: {
      list: () => [],
      get: () => ({ cancel() { sideEffects++ } }),
    },
    on: () => () => {},
    effect(fn) { cleanup.push(fn()) },
  }
  try {
    apply(ctx, {
      enabled: true,
      lang: 'en',
      modelTools: false,
      channels: [{ type: 'telegram', botToken: '123:synthetic-fixture', chatId: '123' }],
      inbound: { stateDir, allowUsers: ['123'] },
      approval: { routerEnabled: false },
    })
    assert.equal(tools.has('notify'), false)
    assert.equal(tools.has('notify_test'), false)
    const inbox = tools.get('telegram_inbox')
    assert.ok(inbox, 'the inbox is independent of model notification tools')
    let result
    for (let attempt = 0; attempt < 100; attempt++) {
      result = inbox.execute({})
      if (result.total !== 0) break
      await delay(5)
    }
    assert.equal(result.total, 1)
    assert.equal(result.items[0].text, '/stop')
    const archive = JSON.parse(await readFile(join(stateDir, 'telegram-inbox.json'), 'utf8'))
    assert.deepEqual(archive, result.items)
    assert.equal(sideEffects, 0)
    assert.deepEqual(sends, [])
  } finally {
    for (const dispose of cleanup.reverse()) await dispose()
  }
})
