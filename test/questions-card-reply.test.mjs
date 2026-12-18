import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createQuestionBridge } from '../src/questions/router.mjs'
import { createControlEntry } from '../src/control/entry.mjs'
import { createInboundBus, MESSAGE_PRIORITY } from '../src/inbound/bus.mjs'
import { createTokenVault } from '../src/inbound/tokens.mjs'
import { createStore } from '../src/inbound/store.mjs'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
async function waitFor(predicate, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await sleep(5)
  }
  return predicate()
}

const SINGLE = { question: '选一个部署环境', options: [{ label: '测试环境' }, { label: '生产环境' }] }
const MULTI = { question: '选择多个环境', options: [{ label: '甲' }, { label: '乙' }, { label: '丙' }], multiSelect: true }

function makeRig() {
  const store = createStore(join(mkdtempSync(join(tmpdir(), 'dsh-notifier-qcr-')), 'state.json'))
  const vault = createTokenVault({ secret: 'test-secret' })
  const bus = createInboundBus({ allowUsers: ['42', '100', '999'], store, vault })
  const control = createControlEntry({})
  const cards = []
  const texts = []
  const edits = []
  const ordinary = []
  let replySeq = 0
  const raw = {
    channel: 'telegram',
    accountId: 'TG_ACCT',
    capabilities: { buttons: true },
    notifyTargets: () => [{ chatId: '100', userId: '100' }],
    async sendQuestionCard(payload) {
      const messageId = cards.length + 1
      cards.push({ ...payload, messageId })
      return { messageId }
    },
    async editResolved(target, text) { edits.push({ target, text }) },
    async sendText(chatId, text) { texts.push({ chatId, text }); return true },
  }
  const notifier = { channels: [], notifyAll: async () => ({ ok: true, delivered: [], skipped: [], failed: [] }) }
  const bridge = createQuestionBridge({
    bus,
    vault,
    store,
    notifier,
    control,
    interactive: () => [raw],
    config: { timeoutMs: 1000, escalation: { enabled: false } },
  })
  bridge.attach()
  bus.onMessage((envelope) => { ordinary.push(envelope); return false }, { priority: MESSAGE_PRIORITY.conversation })
  const reply = ({ card, text, chatId = '100', userId = '100', accountId = 'TG_ACCT', marked = true, replyToMessageId = card?.messageId, messageId } = {}) => {
    const id = messageId ?? `reply-${++replySeq}`
    return bus.accept({
      channel: 'telegram',
      accountId,
      userId,
      chatId,
      chatType: 'private',
      messageId: id,
      ...(replyToMessageId === undefined ? {} : { replyToMessageId }),
      ...(marked ? { replyToQuestionCard: true } : {}),
      text,
    })
  }
  const cardReady = (card) => {
    const row = store.get(card.qKey)
    return Array.isArray(row?.pushedTo) && row.pushedTo.some((target) => (
      target.channel === 'telegram'
      && String(target.chatId) === '100'
      && String(target.messageId) === String(card.messageId)
    ))
  }
  const cardFor = (question) => cards.find((card) => store.get(card.qKey)?.question === question)
  const ready = async (card) => {
    assert.equal(await waitFor(() => cardReady(card)), true, 'card ownership persisted')
    return card
  }
  const ask = async (question) => {
    const before = cards.length
    const pending = bridge.askQuestions({ questions: [question] })
    assert.equal(await waitFor(() => cards.length > before), true, 'card delivered')
    const card = await ready(cards[cards.length - 1])
    return { card, pending }
  }
  return { bridge, bus, store, cards, texts, edits, ordinary, reply, cardFor, ready, ask }
}

test('exact-card reply with direct custom text answers only that card and is consumed', async () => {
  const rig = makeRig()
  try {
    const first = rig.bridge.askQuestions({ questions: [SINGLE] })
    const second = rig.bridge.askQuestions({ questions: [{ question: '第二问', options: [{ label: 'X' }, { label: 'Y' }] }] })
    assert.equal(await waitFor(() => rig.cards.length === 2), true)
    const card1 = await rig.ready(rig.cardFor('选一个部署环境'))
    const card2 = await rig.ready(rig.cardFor('第二问'))
    rig.reply({ card: card1, text: '直接自定义回答' })
    const result1 = await first
    assert.equal(result1.answered, true)
    assert.deepEqual(result1.results[0].answers, ['直接自定义回答'])
    assert.equal(result1.results[0].via, 'telegram:text')
    assert.equal(rig.store.get(card1.qKey).custom, true)
    assert.equal(rig.store.get(card2.qKey).status, 'pending', 'another pending question stays unanswered')
    rig.reply({ card: card2, text: '1' })
    const result2 = await second
    assert.equal(result2.answered, true)
    assert.deepEqual(result2.results[0].answers, ['X'])
    assert.equal(rig.ordinary.length, 0, 'card replies never become conversation prompts')
    assert.ok(rig.texts.some((entry) => entry.text.includes('直接自定义回答')))
  } finally { rig.bridge.dispose() }
})

test('exact-card reply supports numbers and option labels including multi-select labels', async () => {
  const rig = makeRig()
  try {
    for (const [question, text, expected] of [
      [SINGLE, '2', ['生产环境']],
      [SINGLE, '生产环境', ['生产环境']],
      [MULTI, '1,3', ['甲', '丙']],
      [MULTI, '甲、丙', ['甲', '丙']],
    ]) {
      const { card, pending } = await rig.ask(question)
      rig.reply({ card, text })
      const result = await pending
      assert.equal(result.answered, true, `text "${text}" answered`)
      assert.deepEqual(result.results[0].answers, expected)
      assert.equal(result.results[0].via, 'telegram:reply')
    }
    assert.equal(rig.ordinary.length, 0)
  } finally { rig.bridge.dispose() }
})

test('invalid exact-card number is consumed with feedback and keeps the question pending', async () => {
  const rig = makeRig()
  try {
    const { card, pending } = await rig.ask(SINGLE)
    rig.reply({ card, text: '9' })
    assert.equal(rig.store.get(card.qKey).status, 'pending')
    assert.ok(rig.texts.some((entry) => /编号需在 1-2/.test(entry.text)))
    rig.reply({ card, text: '1' })
    const result = await pending
    assert.deepEqual(result.results[0].answers, ['测试环境'])
    assert.equal(rig.ordinary.length, 0)
  } finally { rig.bridge.dispose() }
})

test('unknown and stale marked question-card replies are consumed without answering another question', async () => {
  const rig = makeRig()
  try {
    const p1 = rig.bridge.askQuestions({ questions: [SINGLE] })
    assert.equal(await waitFor(() => rig.cards.length === 1), true)
    const card1 = await rig.ready(rig.cardFor('选一个部署环境'))
    rig.reply({ text: '1', replyToMessageId: 9999 })
    assert.equal(rig.store.get(card1.qKey).status, 'pending', 'unknown marked card does not answer pending question')
    assert.ok(rig.texts.some((entry) => /已回答|已过期/.test(entry.text)))
    rig.reply({ card: card1, text: '1' })
    await p1

    const p2 = rig.bridge.askQuestions({ questions: [{ question: '第二问', options: [{ label: 'X' }, { label: 'Y' }] }] })
    assert.equal(await waitFor(() => rig.cards.length === 2), true)
    const card2 = await rig.ready(rig.cardFor('第二问'))
    rig.reply({ text: '2', replyToMessageId: card1.messageId })
    assert.equal(rig.store.get(card2.qKey).status, 'pending', 'stale resolved card does not answer another pending question')
    assert.ok(rig.texts.some((entry) => /已回答|已过期/.test(entry.text)))
    rig.reply({ card: card2, text: '2' })
    const result2 = await p2
    assert.deepEqual(result2.results[0].answers, ['Y'])
    assert.equal(rig.ordinary.length, 0)
  } finally { rig.bridge.dispose() }
})

test('exact-card reply enforces chat, account and user ownership', async () => {
  const rig = makeRig()
  try {
    const { card, pending } = await rig.ask(SINGLE)
    rig.reply({ card, text: '2', chatId: '999' })
    rig.reply({ card, text: '2', accountId: 'TG_OTHER' })
    rig.reply({ card, text: '2', userId: '42' })
    assert.equal(rig.store.get(card.qKey).status, 'pending', 'wrong scope never settles the card')
    assert.ok(rig.texts.some((entry) => /请到原会话操作/.test(entry.text)))
    rig.reply({ card, text: '2' })
    const result = await pending
    assert.deepEqual(result.results[0].answers, ['生产环境'])
    assert.equal(rig.ordinary.length, 0)
  } finally { rig.bridge.dispose() }
})
