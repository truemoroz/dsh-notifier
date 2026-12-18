import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createQuestionBridge } from '../src/questions/router.mjs'
import { createInboundBus } from '../src/inbound/bus.mjs'
import { createTokenVault } from '../src/inbound/tokens.mjs'
import { createStore } from '../src/inbound/store.mjs'

const SINGLE = { question: '选一个部署环境', options: [{ label: '测试环境' }, { label: '生产环境' }] }
const CONTENT = 'agent 需要你做一个选择\n（单选）'
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(predicate, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await sleep(5)
  }
  return predicate()
}

const TARGETS = { telegram: '100', feishu: 'ou_100', qq: 'qq_10000' }

function makeRig({ sessionTitle, resolveSessionLabel, channels = ['telegram', 'feishu', 'qq'] } = {}) {
  const store = createStore(join(mkdtempSync(join(tmpdir(), 'dsh-notifier-qh-')), 'state.json'))
  const vault = createTokenVault({ secret: 'test-secret' })
  const bus = createInboundBus({ allowUsers: ['42', '100'], store, vault })
  const instances = channels.map((channel) => {
    const cards = []
    return {
      channel,
      cards,
      raw: {
        channel,
        accountId: `${channel}_acct`,
        notifyTargets: () => [{ chatId: TARGETS[channel], userId: '100' }],
        async sendQuestionCard(payload) { cards.push(payload); return { messageId: cards.length } },
        async editResolved() {},
        async sendText() { return true },
      },
    }
  })
  const notifier = { channels: [], notifyAll: async () => ({ ok: true, delivered: [], skipped: [], failed: [] }) }
  const bridge = createQuestionBridge({
    bus,
    vault,
    store,
    notifier,
    interactive: () => instances.map((item) => item.raw),
    ...(sessionTitle !== undefined ? { sessionTitle } : {}),
    ...(resolveSessionLabel !== undefined ? { resolveSessionLabel } : {}),
    config: { timeoutMs: 1000, escalation: { enabled: false } },
  })
  bridge.attach()
  return { bridge, instances }
}

async function ask(rig, execContext) {
  const pending = rig.bridge.askQuestions({ questions: [SINGLE] }, execContext)
  assert.equal(await waitFor(() => rig.instances.every((item) => item.cards.length === 1)), true, 'cards delivered')
  const telegram = rig.instances.find((item) => item.channel === 'telegram').cards[0]
  assert.equal(rig.bridge.decide({ qKey: telegram.qKey, optIdx: '0', token: telegram.token, via: 'telegram', userId: '100' }).ok, true)
  await pending
  return Object.fromEntries(rig.instances.map((item) => [item.channel, item.cards[0]]))
}

test('Telegram uses the session title heading and puts question text in the body; other channels stay unchanged', async () => {
  const rig = makeRig({ sessionTitle: { get: (session) => session.id === 's1' ? { title: 'Named session' } : undefined } })
  try {
    const cards = await ask(rig, { agent: { id: 'a1', session: { id: 's1', header: { cwd: '/tmp/project' } } } })
    assert.equal(cards.telegram.title, 'Named session')
    assert.equal(cards.telegram.content, `${SINGLE.question}\n\n${CONTENT}`)
    for (const channel of ['feishu', 'qq']) {
      assert.equal(cards[channel].title, '提问：选一个部署环境')
      assert.equal(cards[channel].content, CONTENT)
    }
  } finally { rig.bridge.dispose() }
})

test('Telegram heading falls back to workspace, session/agent id, then the original card title', async () => {
  const throwingTitle = makeRig({ sessionTitle: { get() { throw new Error('title service down') } } })
  try {
    const cards = await ask(throwingTitle, { agent: { id: 'a1', session: { id: 's2', header: { cwd: '/home/user/My Project' } } } })
    assert.equal(cards.telegram.title, 'My Project')
    assert.equal(cards.telegram.content, `${SINGLE.question}\n\n${CONTENT}`)
  } finally { throwingTitle.bridge.dispose() }

  const idFallback = makeRig()
  try {
    const cards = await ask(idFallback, { agent: { id: 'agent-fallback' } })
    assert.equal(cards.telegram.title, 'agent-fallback')
  } finally { idFallback.bridge.dispose() }

  const noContext = makeRig()
  try {
    const cards = await ask(noContext, undefined)
    assert.equal(cards.telegram.title, '提问：选一个部署环境')
    assert.equal(cards.telegram.content, CONTENT)
  } finally { noContext.bridge.dispose() }
})

test('resolveSessionLabel overrides the title projection and failure falls back safely', async () => {
  const custom = makeRig({ resolveSessionLabel: (session, agent) => `Custom ${agent.id}` })
  try {
    const cards = await ask(custom, { agent: { id: 'a9', session: { id: 's9', header: { cwd: '/tmp/x' } } } })
    assert.equal(cards.telegram.title, 'Custom a9')
  } finally { custom.bridge.dispose() }

  const failing = makeRig({ resolveSessionLabel: () => { throw new Error('resolver down') } })
  try {
    const cards = await ask(failing, { agent: { id: 'a10', session: { id: 's10', header: { cwd: '/tmp/fallback-ws' } } } })
    assert.equal(cards.telegram.title, 'fallback-ws')
  } finally { failing.bridge.dispose() }
})
