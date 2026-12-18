import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { inject } from '../src/index.mjs'
import { cordisRootOf } from '../src/host-events.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const packageJson = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'))

test('DSH 0.3.0-rc.1 manifest target: engines.dsh, Cordis 4.2 and package identity', () => {
  assert.equal(packageJson.name, 'dsh-notifier-telegram')
  assert.equal(packageJson.engines.dsh, '0.3.0-rc.1')
  assert.equal(packageJson.peerDependencies['@deepseek-ai/cordis'], '4.2.0')
  assert.equal(packageJson.peerDependencies['@deepseek-ai/dsh-session'], '0.3.0-rc.1')
  assert.deepEqual(packageJson.dshWorkshop.compatibility.dshVersions, ['0.3.0-rc.1'])
})

test('plugin injection requires core services but leaves web-only connection optional', () => {
  assert.deepEqual(inject, ['tools', 'agents', 'sessionTitle', 'subagents'])
  assert.equal(inject.includes('connection'), false)
  assert.equal(inject.includes('webServer'), false)
})

test('cordisRootOf supports current symbol and legacy property but never throws on removed ctx.root', () => {
  const rootSymbol = Symbol.for('cordis.root')
  const symbolRoot = { on() {} }
  symbolRoot[rootSymbol] = symbolRoot
  assert.equal(cordisRootOf({ [rootSymbol]: symbolRoot }), symbolRoot)
  const legacyRoot = { on() {} }
  legacyRoot.root = legacyRoot
  assert.equal(cordisRootOf({ root: legacyRoot }), legacyRoot)
  const proxy = new Proxy({}, {
    get() { throw new Error('cannot get property "root" without inject') },
  })
  assert.equal(cordisRootOf(proxy), undefined)
})
