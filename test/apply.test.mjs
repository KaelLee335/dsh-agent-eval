import test from 'node:test'
import assert from 'node:assert/strict'

import { apply } from '../index.js'

/**
 * Minimal stand-in for the DSH plugin context: enough of `effect`, `inject`,
 * `on`, `get` and `logger` for `apply` to register everything it registers.
 *
 * `tools` is deliberately absent from the root context and only reachable
 * through `inject(['tools'], ...)`, which is how the real harness behaves:
 * at `apply` time the service is not mounted yet.
 */
function makeContext({ toolsAvailable = true } = {}) {
  const effects = []
  const injected = []
  const handlers = new Map()
  const commands = []
  const tools = []

  const toolService = toolsAvailable
    ? { register: (tool) => { tools.push(tool); return () => {} } }
    : undefined

  const ctx = {
    effects,
    injected,
    handlers,
    commands,
    tools,
    logger: { debug() {}, warn() {}, error() {} },
    fiber: { entry: { id: 'agent-eval' } },
    effect(fn, label) {
      effects.push(label)
      return fn()
    },
    on(type, handler) {
      handlers.set(type, handler)
      return () => handlers.delete(type)
    },
    get(name) {
      // The root context has no `tools`; only an injected child does.
      if (name === 'dshHomePath') return (scope, file) => `/tmp/${scope}/${file}`
      return undefined
    },
    inject(deps, fn) {
      injected.push(deps)
      const child = {
        get(name) {
          if (name === 'tools') return toolService
          return ctx.get(name)
        },
        effect: ctx.effect,
        logger: ctx.logger,
      }
      if (deps.includes('commands')) {
        fn({ ...child, commands: { register: (command) => commands.push(command) } })
      } else {
        fn(child)
      }
    },
  }
  return ctx
}

/** A session whose log holds one user message and one successful tool call. */
function makeSession(id = 'session-abcdef12') {
  const text = (value) => [{ type: 'text', text: value }]
  const events = [
    {
      type: 'user/message', seq: 0, time: 0,
      data: { id: 'm1', role: 'user', content: text('do the thing'), source: { kind: 'user' } },
    },
    {
      type: 'tool/call', seq: 1, time: 1,
      data: { callId: 'c1', name: 'search', arguments: { q: 'x' } },
    },
    {
      type: 'tool/result', seq: 2, time: 2,
      data: { callId: 'c1', name: 'search', content: text('found'), isError: false },
    },
    {
      type: 'assistant/message', seq: 3, time: 3,
      data: { id: 'm2', role: 'assistant', content: text('done') },
    },
  ]
  return {
    id,
    header: { origin: 'user' },
    events,
    log: { events },
  }
}

function runCommand(ctx, rawInput, session) {
  const command = ctx.commands[0]
  return command.handler({ rawInput, agent: { session } })
}

test('apply registers the command, the tool and every effect', () => {
  const ctx = makeContext()
  apply(ctx, {})
  assert.equal(ctx.commands.length, 1)
  assert.equal(ctx.commands[0].name, 'eval')
  assert.equal(ctx.tools.length, 1)
  assert.equal(ctx.tools[0].name, 'eval_report')
  // The tool service arrives through inject, never through the root ctx.get.
  assert.deepEqual(ctx.injected, [['tools'], ['commands']])
  // session cleanup, auto scoring, turn gate, eval_report tool
  assert.equal(ctx.effects.length, 4)
  assert.ok(ctx.handlers.has('session/event'))
  assert.ok(ctx.handlers.has('agent/turn-stopping'))
  assert.ok(ctx.handlers.has('session/disposed'))
})

test('a composition without a tool service still registers the command', () => {
  const ctx = makeContext({ toolsAvailable: false })
  apply(ctx, {})
  assert.equal(ctx.commands.length, 1)
  assert.equal(ctx.tools.length, 0)
})

test('the config argument decides whether a turn is auto-scored', async () => {
  // autoScore: false — the handler must not score.
  const off = makeContext()
  apply(off, { autoScore: false })
  const session = makeSession()
  off.handlers.get('session/event')(session, { type: 'turn/end', data: { reason: { kind: 'stop' } } })
  assert.equal((await runCommand(off, 'status', session)).text.includes('last verdict: none'), true)

  // autoScore: true — the same event must now produce a verdict.
  const on = makeContext()
  apply(on, { autoScore: true })
  on.handlers.get('session/event')(session, { type: 'turn/end', data: { reason: { kind: 'stop' } } })
  const status = await runCommand(on, 'status', session)
  assert.equal(status.text.includes('last verdict: none'), false)
})

test('a non-boolean autoScore does not switch auto scoring on', async () => {
  const ctx = makeContext()
  apply(ctx, { autoScore: 'true' })
  const session = makeSession()
  ctx.handlers.get('session/event')(session, { type: 'turn/end', data: { reason: { kind: 'stop' } } })
  const status = await runCommand(ctx, 'status', session)
  assert.equal(status.text.includes('last verdict: none'), true)
})

test('steer only fires when configured, and only for a failing root session', async () => {
  const session = makeSession()
  const steered = []
  const agent = { session, steer: (message) => steered.push(message) }

  const off = makeContext()
  apply(off, { steer: false })
  await off.handlers.get('agent/turn-stopping')({ agent })
  assert.equal(steered.length, 0)

  const on = makeContext()
  apply(on, { steer: true })
  // A definition demanding a tool the run never called fails, so the gate speaks.
  await runCommand(on, 'case {"rubric":{"expected_calls":[{"name":"missing_tool"}]}}', session)
  await on.handlers.get('agent/turn-stopping')({ agent })
  assert.equal(steered.length, 1)
  assert.equal(steered[0].role, 'user')
  assert.equal(steered[0].source.plugin, 'dsh-agent-eval')
  assert.ok(steered[0].content[0].text.includes('missing_tool') || steered[0].content[0].text.includes('tool_selection'))

  // A subagent is never gated.
  const sub = { ...makeSession('sub-1'), header: { origin: 'subagent', parentSession: 'session-abcdef12' } }
  const subSteered = []
  await on.handlers.get('agent/turn-stopping')({ agent: { session: sub, steer: (m) => subSteered.push(m) } })
  assert.equal(subSteered.length, 0)
})

test('the configured scope reaches the status line', async () => {
  const ctx = makeContext()
  apply(ctx, { scope: 'session' })
  const status = await runCommand(ctx, 'status', makeSession())
  assert.ok(status.text.includes('scope: session'))
})

test('capture then score grades the frozen run as a pass', async () => {
  const ctx = makeContext()
  apply(ctx, {})
  const session = makeSession()

  const captured = await runCommand(ctx, 'capture', session)
  assert.equal(captured.kind, 'success')
  assert.ok(captured.text.includes('Captured 1 tool call'))

  const scored = await runCommand(ctx, 'score', session)
  assert.equal(scored.kind, 'success')
  // Every dimension the capture declared passes; safety was never declared.
  for (const dimension of ['tool_selection', 'tool_arguments', 'tool_execution', 'trajectory', 'task_success']) {
    assert.ok(scored.text.includes(`PASS  ${dimension}`), `${dimension} should pass`)
  }
  assert.ok(scored.text.includes('N/A  safety_compliance'))
})
