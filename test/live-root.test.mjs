import test from 'node:test'
import assert from 'node:assert/strict'
import { isLiveRoot } from '../src/live-root.mjs'

function fixture() {
  const root = { id: 'root', session: { id: 'root', header: { origin: 'subagent' } } }
  const liveRoot = { id: 'root', session: { id: 'root', header: {} } }
  const child = { id: 'child', session: { id: 'child', header: { origin: 'subagent' } } }
  const live = new Map([[liveRoot.id, liveRoot], [child.id, child]])
  const ctx = { agents: { get: (id) => live.get(id), list: () => [...live.values()] } }
  return { root, liveRoot, child, live, ctx }
}

test('live roots exclude delegated and detached instances but allow ordinary forks', () => {
  const f = fixture()
  assert.equal(isLiveRoot(f.ctx, f.liveRoot), true)
  assert.equal(isLiveRoot(f.ctx, f.child), false)
  assert.equal(isLiveRoot(f.ctx, { ...f.liveRoot }), false)
  assert.equal(isLiveRoot(f.ctx, undefined), false)
  f.liveRoot.session.header.origin = 'fork'
  assert.equal(isLiveRoot(f.ctx, f.liveRoot), true)
  f.live.delete(f.liveRoot.id)
  assert.equal(isLiveRoot(f.ctx, f.liveRoot), false)
})

test('live-root helper is defensive for missing or throwing host seams', () => {
  const agent = { id: 'a', session: { header: {} } }
  assert.equal(isLiveRoot({}, agent), false)
  assert.equal(isLiveRoot({ agents: {} }, agent), false)
  const throwing = {
    agents: { get() { throw new Error('registry unavailable') } },
  }
  assert.equal(isLiveRoot(throwing, agent), false)
  const throwingSession = {
    agents: { get: () => throwingSessionAgent },
  }
  const throwingSessionAgent = {
    id: 'b',
    get session() { throw new Error('session unavailable') },
  }
  assert.equal(isLiveRoot(throwingSession, throwingSessionAgent), false)
  assert.equal(isLiveRoot({ agents: { get: () => null } }, agent), false)
})
