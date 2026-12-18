import test from 'node:test'
import assert from 'node:assert/strict'
import { createInboundChannelRegistry } from '../src/assembly/inbound-channels.mjs'

function registryWith(telegramFactory, extra = {}) {
  const options = {}
  const registry = createInboundChannelRegistry({
    inboundBotToken: 'SECRET_TOKEN',
    bus: {}, vault: {}, store: { get() { return undefined } }, identity: {}, control: {},
    factories: { telegram: (received) => { options.received = received; return telegramFactory() } },
    warn: () => {},
    ...extra,
  })
  return { registry, options }
}

test('assembly passes telegramInbox to the Telegram factory as the inbox option', async () => {
  const inbox = { save() {} }
  const { registry, options } = registryWith(() => ({ start() {}, async stop() {} }), { telegramInbox: inbox })
  assert.equal(options.received.inbox, inbox)
  assert.equal(options.received.config.botToken, 'SECRET_TOKEN')
  await registry.dispose()
})

test('assembly defaults the Telegram inbox option to null when no inbox is supplied', async () => {
  const { registry, options } = registryWith(() => ({ start() {}, async stop() {} }))
  assert.equal(options.received.inbox, null)
  await registry.dispose()
})
