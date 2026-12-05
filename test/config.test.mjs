import test from 'node:test'
import assert from 'node:assert/strict'

import { sanitizeConfig, DEFAULT_CONFIG } from '../index.js'

test('an absent config yields the documented defaults', () => {
  for (const raw of [undefined, null, {}, [], 'nonsense', 42]) {
    assert.deepEqual(sanitizeConfig(raw), DEFAULT_CONFIG)
  }
})

test('the row config reaches the plugin', () => {
  const config = sanitizeConfig({
    autoScore: true,
    steer: true,
    scope: 'session',
    taskFamily: 'multi_step',
    split: 'test',
    agentId: 'dsh-main',
    caseIdPrefix: 'eval',
  })
  assert.equal(config.autoScore, true)
  assert.equal(config.steer, true)
  assert.equal(config.scope, 'session')
  assert.equal(config.taskFamily, 'multi_step')
  assert.equal(config.split, 'test')
  assert.equal(config.agentId, 'dsh-main')
  assert.equal(config.caseIdPrefix, 'eval')
})

test('an unusable value falls back instead of changing behaviour', () => {
  // A truthy string is not a boolean: it must not switch autoScore on.
  const config = sanitizeConfig({
    autoScore: 'true',
    steer: 1,
    scope: 'whole-session',
    taskFamily: '   ',
    split: null,
    agentId: 7,
    caseIdPrefix: '',
  })
  assert.deepEqual(config, DEFAULT_CONFIG)
})

test('a partial config keeps defaults for the keys it omits', () => {
  const config = sanitizeConfig({ steer: true })
  assert.equal(config.steer, true)
  assert.equal(config.autoScore, false)
  assert.equal(config.scope, DEFAULT_CONFIG.scope)
})

test('unknown keys are dropped', () => {
  const config = sanitizeConfig({ autoScore: true, notAKey: 'x' })
  assert.equal('notAKey' in config, false)
  assert.deepEqual(Object.keys(config).sort(), Object.keys(DEFAULT_CONFIG).sort())
})

test('false is a real value, not a missing one', () => {
  const config = sanitizeConfig({ autoScore: false, steer: false })
  assert.equal(config.autoScore, false)
  assert.equal(config.steer, false)
})
