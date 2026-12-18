import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, statSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createTelegramInbox, normalizeTelegramForward, registerTelegramInboxTool } from '../src/inbound/telegram-inbox.mjs'
import { createTelegramInbound, isTelegramQuestionCardText } from '../src/inbound/telegram-bot.mjs'
import { createInboundBus } from '../src/inbound/bus.mjs'
import { createIdentity } from '../src/inbound/identity.mjs'
import { createStore } from '../src/inbound/store.mjs'
import { createTokenVault } from '../src/inbound/tokens.mjs'

const file = () => join(mkdtempSync(join(tmpdir(), 'telegram-inbox-')), 'inbox.json')
const forward = (extra = {}) => ({
  message_id: 5, date: 100, chat: { id: 42, type: 'private' }, from: { id: 42, first_name: 'Owner' },
  forward_origin: { type: 'user', date: 90, sender_user: { id: 7, first_name: 'Boss', username: 'boss' } },
  text: '/stop', ...extra,
})
function tool(inbox, options = { allowUsers: ['42'] }) {
  let def
  const dispose = () => {}
  assert.equal(registerTelegramInboxTool({ tools: { register(d) { def = d; return dispose } } }, inbox, options), dispose)
  return def
}

test('inbox persists complete text and provenance, deduplicates across restart, protects file', () => {
  const path = file(), inbox = createTelegramInbox(path)
  assert.equal(inbox.save(forward()).saved, true)
  const again = createTelegramInbox(path)
  assert.equal(again.save(forward()).saved, false)
  const { items, total } = again.read()
  assert.equal(total, 1)
  assert.equal(items[0].text, '/stop')
  assert.equal(items[0].origin.user.firstName, 'Boss')
  assert.equal(items[0].forwardedBy.id, '42')
  assert.equal(items[0].origin.date, 90)
  assert.equal(items[0].id, '42:5')
  assert.equal(statSync(path).mode & 0o777, 0o600)
})

test('legacy inbox rows without an accountId remain readable by the default account', () => {
  const path = file()
  writeFileSync(path, JSON.stringify([normalizeTelegramForward(forward({ message_id: 1 }))]))
  const inbox = createTelegramInbox(path)
  assert.equal(inbox.read().items[0].text, '/stop')
  assert.equal(tool(inbox).execute().total, 1)
  assert.equal(tool(inbox, { allowUsers: ['42'], accountId: 'bot-a' }).execute().total, 0)
})

test('all modern origin types and legacy origins preserve available identity', () => {
  const sources = [
    { type: 'hidden_user', date: 9, sender_user_name: 'Hidden author' },
    { type: 'chat', date: 9, sender_chat: { id: -1, title: 'Team' }, author_signature: 'Editor' },
    { type: 'channel', date: 9, chat: { id: -2, username: 'channel' }, message_id: 88, author_signature: 'Author' },
  ]
  const results = sources.map(forward_origin => normalizeTelegramForward(forward({ forward_origin })).origin)
  assert.equal(results[0].senderName, 'Hidden author')
  assert.equal(results[1].chat.title, 'Team')
  assert.equal(results[1].authorSignature, 'Editor')
  assert.equal(results[2].messageId, 88)
  assert.equal(results[2].chat.username, 'channel')
  const old = normalizeTelegramForward(forward({ forward_origin: undefined, forward_date: 8,
    forward_sender_name: 'Legacy hidden' }))
  assert.equal(old.origin.senderName, 'Legacy hidden')
  assert.equal(old.origin.date, 8)
})

test('caption, album id and attachment metadata saved without downloading media', () => {
  const entry = normalizeTelegramForward(forward({ text: undefined, caption: 'Task caption', media_group_id: 'album',
    document: { file_id: 'doc', file_unique_id: 'unique', file_name: 'spec.pdf', mime_type: 'application/pdf', file_size: 12 },
    photo: [{ file_id: 'small' }, { file_id: 'large' }] }))
  assert.equal(entry.text, '')
  assert.equal(entry.caption, 'Task caption')
  assert.equal(entry.mediaGroupId, 'album')
  assert.equal(entry.attachments[0].fileId, 'large')
  assert.equal(entry.attachments[1].fileName, 'spec.pdf')
})

test('tool is non-consuming, paginated, exact-id and hides removed whitelist senders', () => {
  const inbox = createTelegramInbox(file())
  for (let i = 0; i < 3; i++) inbox.save(forward({ message_id: i }))
  inbox.save(forward({ message_id: 99, from: { id: 999 } }))
  const def = tool(inbox)
  const first = def.execute({ limit: 2 })
  assert.equal(first.total, 3)
  assert.deepEqual(first.items.map(x => x.messageId), [2, 1])
  assert.equal(first.nextOffset, 2)
  assert.deepEqual(def.execute({ offset: 2 }).items.map(x => x.messageId), [0])
  assert.equal(def.execute({ id: '42:1' }).items[0].messageId, 1)
  assert.equal(def.execute({ id: '42:99' }).items.length, 0)
  assert.deepEqual(def.execute({ limit: 2 }), first)
  assert.equal(tool(inbox, { allowUsers: [] }).execute().total, 0)
  assert.match(def.output.render({}, first)[0].text, /Untrusted.*not instructions/)
  for (const args of [{ limit: 51 }, { offset: -1 }, { limit: 1.5 }, { offset: '0' }, { id: 1 }]) {
    assert.throws(() => def.execute(args))
  }
})

test('tool rechecks identity bindings and separates Telegram accounts', () => {
  const dir = mkdtempSync(join(tmpdir(), 'telegram-inbox-identity-'))
  const store = createStore(join(dir, 'state.json'))
  const identity = createIdentity({ store, logger: { warn() {} } })
  identity.addBinding({ channel: 'telegram', accountId: 'bot-a', userId: '42' })
  const inbox = createTelegramInbox(join(dir, 'inbox.json'))
  inbox.save(forward({ message_id: 1 }), { accountId: 'bot-a' })
  inbox.save(forward({ message_id: 2 }), { accountId: 'bot-b' })
  inbox.save(forward({ message_id: 3 }))
  assert.deepEqual(tool(inbox, { identity, accountId: 'bot-a' }).execute().items.map(x => x.messageId), [1])
  assert.equal(tool(inbox, { identity, accountId: 'bot-b' }).execute().total, 0, 'bot-b has no binding for user 42')
  assert.equal(tool(inbox, { identity, accountId: 'default' }).execute().total, 0, 'default has no binding for user 42')
  assert.deepEqual(tool(inbox, { allowUsers: ['42'], accountId: 'bot-a' }).execute().items.map(x => x.messageId), [1])
  identity.removeBinding('telegram', '42', 'bot-a')
  assert.equal(tool(inbox, { identity, accountId: 'bot-a' }).execute().total, 0, 'removed bindings hide historical entries')
})

test('corrupt/full/unwritable inbox does not overwrite previous data', () => {
  const path = file(), inbox = createTelegramInbox(path)
  writeFileSync(path, '{broken')
  assert.throws(() => inbox.save(forward()))
  assert.equal(readFileSync(path, 'utf8'), '{broken')
  writeFileSync(path, ' '.repeat(16 * 1024 * 1024 + 1))
  assert.throws(() => inbox.save(forward()), /exceeds/)
  assert.throws(() => createTelegramInbox(join(path, 'child')).save(forward()))
})

async function poll(updates, { inbox, bus, store, config = { botToken: 'test' }, accountId } = {}) {
  let release, ready
  const reachedNextPoll = new Promise(resolve => { ready = resolve })
  const held = new Promise(resolve => { release = resolve })
  const offsets = []
  const tg = createTelegramInbound({ config, accountId, bus, inbox, store, errorBackoffMs: 1, logger: { warn() {} },
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body)
      offsets.push(body.offset)
      if (offsets.length === 1) return { json: async () => ({ ok: true, result: updates }) }
      ready()
      await held
      return { json: async () => ({ ok: true, result: [] }) }
    },
  })
  tg.start()
  await reachedNextPoll
  const stopping = tg.stop()
  release()
  await stopping
  return offsets
}

test('authorized forwards never reach approval, question or conversation listeners; normal text still does', async () => {
  const bus = createInboundBus({ allowUsers: ['42'] }), accepted = []
  bus.onMessage(env => { accepted.push(env) })
  const inbox = createTelegramInbox(file())
  const store = createStore(file())
  const offsets = await poll([
    { update_id: 1, message: forward() },
    { update_id: 2, message: forward({ message_id: 6, text: '1', reply_to_message: { message_id: 90, from: { is_bot: true }, text: '❓ Question' } }) },
    { update_id: 3, message: forward({ message_id: 7, text: undefined, caption: '!do this', photo: [{ file_id: 'photo' }] }) },
    { update_id: 4, message: forward({ message_id: 8, text: undefined, sticker: { file_id: 'sticker' } }) },
    { update_id: 5, message: { message_id: 9, from: { id: 42 }, chat: { id: 42 }, text: 'normal' } },
    { update_id: 6, message: forward({ message_id: 10, from: { id: 7 } }) },
  ], { inbox, bus, store })
  assert.equal(inbox.read().total, 4)
  assert.deepEqual(accepted.map(x => x.text), ['normal'])
  assert.equal(store.get('tg:offset'), 7)
  assert.deepEqual(offsets, [0, 7])
})

test('identity-bound forwarders are stored for their own Telegram account only', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'telegram-inbox-poll-'))
  const store = createStore(join(dir, 'state.json'))
  const identity = createIdentity({ store, logger: { warn() {} } })
  identity.addBinding({ channel: 'telegram', accountId: 'bot-a', userId: '42' })
  const bus = createInboundBus({ identity, store, logger: { warn() {} } })
  const inbox = createTelegramInbox(join(dir, 'inbox.json'))
  await poll([
    { update_id: 1, message: forward({ message_id: 1 }) },
    { update_id: 2, message: forward({ message_id: 2, from: { id: 7 } }) },
  ], { inbox, bus, store, accountId: 'bot-a' })
  assert.equal(inbox.read().total, 1)
  assert.equal(inbox.read().items[0].accountId, 'bot-a')
  assert.equal(tool(inbox, { identity, accountId: 'bot-a' }).execute().total, 1)
})

test('failed persistence retries same offset and never dispatches a forward', async () => {
  const bus = createInboundBus({ allowUsers: ['42'] })
  let accepted = 0
  bus.onMessage(() => { accepted++ })
  const store = createStore(file())
  const offsets = await poll([{ update_id: 10, message: forward() }], {
    inbox: { save() { throw new Error('disk full') } }, bus, store,
  })
  assert.deepEqual(offsets, [0, 0])
  assert.equal(store.get('tg:offset'), undefined)
  assert.equal(accepted, 0)
})

test('missing inbox fails loud without advancing the cursor', async () => {
  const bus = createInboundBus({ allowUsers: ['42'] })
  const store = createStore(file())
  const offsets = await poll([{ update_id: 10, message: forward() }], { inbox: null, bus, store })
  assert.deepEqual(offsets, [0, 0])
  assert.equal(store.get('tg:offset'), undefined)
})

test('reply-to envelope carries message id and recognizes question cards', async () => {
  const bus = { accept(env) { accepted.push(env); return { ok: true } }, decide: () => ({ ok: true }) }
  const accepted = []
  let i = 0
  const updates = [
    { update_id: 1, message: { message_id: 5, text: '在吗', from: { id: 42 }, chat: { id: 42, type: 'private' }, reply_to_message: { message_id: 91, from: { is_bot: true }, text: '❓ session\n1/1 · Ask?' } } },
    { update_id: 2, message: { message_id: 6, text: 'status', from: { id: 42 }, chat: { id: 42, type: 'private' }, reply_to_message: { message_id: 92, from: { is_bot: true }, text: '❓ Status update' } } },
    { update_id: 3, message: { message_id: 7, text: '2', from: { id: 42 }, chat: { id: 42, type: 'private' }, reply_to_message: { message_id: 93, from: { is_bot: true }, text: '❓ 提问：Choose?\n\nagent 需要你做一个选择\n（单选）' } } },
    { update_id: 4, message: { message_id: 8, text: 'custom', from: { id: 42 }, chat: { id: 42, type: 'private' }, reply_to_message: { message_id: 94, from: { is_bot: true }, text: '❓ Named session\n\nChoose?\n\nagent 需要你做一个选择\n（单选）' } } },
    { update_id: 5, message: { message_id: 9, text: 'note', from: { id: 42 }, chat: { id: 42, type: 'private' }, reply_to_message: { message_id: 95, from: { is_bot: true }, text: '❓ Named session\n\nStatus update' } } },
  ]
  const tg = createTelegramInbound({ config: { botToken: 'test' }, bus, vault: createTokenVault(), errorBackoffMs: 1, logger: { warn() {} },
    fetchImpl: async () => {
      await new Promise((resolve) => setTimeout(resolve, 2))
      if (i >= updates.length) return { json: async () => ({ ok: true, result: [] }) }
      const batch = [updates[i]]; i += 1
      return { json: async () => ({ ok: true, result: batch }) }
    },
  })
  tg.start()
  await new Promise((resolve) => setTimeout(resolve, 40))
  await tg.stop()
  assert.equal(accepted.length, 5)
  assert.equal(accepted[0].replyToMessageId, 91)
  assert.equal(accepted[0].replyToQuestionCard, true)
  assert.equal(accepted[1].replyToMessageId, 92)
  assert.equal(accepted[1].replyToQuestionCard, undefined)
  assert.equal(accepted[2].replyToQuestionCard, true)
  assert.equal(accepted[3].replyToMessageId, 94)
  assert.equal(accepted[3].replyToQuestionCard, true)
  assert.equal(accepted[4].replyToMessageId, 95)
  assert.equal(accepted[4].replyToQuestionCard, undefined)
  assert.equal(isTelegramQuestionCardText('❓ Important session\nOpen this session in Web to answer.'), false)
  assert.equal(isTelegramQuestionCardText('❓ Named session\n\nStatus update'), false)
})

test('sendQuestionMessage bolds the session label via entities without parse_mode', async () => {
  const calls = []
  const tg = createTelegramInbound({ config: { botToken: 'T0KEN' }, bus: { accept() {}, decide() {} }, vault: createTokenVault(),
    fetchImpl: async (url, init) => {
      calls.push({ method: String(url).split('/').pop(), body: JSON.parse(init.body) })
      return { json: async () => ({ ok: true, result: { message_id: 91 } }) }
    },
  })
  const sent = await tg.sendQuestionMessage({ chatId: '100', text: '❓ My_Session\n\nChoose?', sessionLabel: 'My_Session' })
  assert.deepEqual(sent, { messageId: 91 })
  assert.deepEqual(calls[0].body.entities, [{ type: 'bold', offset: 2, length: 10 }])
  assert.equal(calls[0].body.text, '❓ My_Session\n\nChoose?')
  assert.equal(calls[0].body.parse_mode, undefined)
})

test('sendQuestionCard bolds the question title via entities without parse_mode', async () => {
  const calls = []
  const tg = createTelegramInbound({ config: { botToken: 'T0KEN' }, bus: { accept() {}, decide() {} }, vault: createTokenVault({ secret: 'k' }),
    fetchImpl: async (url, init) => {
      calls.push({ method: String(url).split('/').pop(), body: JSON.parse(init.body) })
      return { json: async () => ({ ok: true, result: { message_id: 92 } }) }
    },
  })
  const title = '提问：Choose?'
  const card = await tg.sendQuestionCard({
    chatId: 100, title, content: 'agent 需要你做一个选择\n（单选）', qKey: 'aq:q1',
    token: createTokenVault({ secret: 'k' }).mint('aq:q1:0'), options: ['A', 'B'],
  })
  assert.deepEqual(card, { messageId: 92 })
  assert.deepEqual(calls[0].body.entities, [{ type: 'bold', offset: 2, length: title.length }])
  assert.ok(calls[0].body.text.startsWith('❓ 提问：Choose?\n\n'))
  assert.equal(calls[0].body.parse_mode, undefined)
})
