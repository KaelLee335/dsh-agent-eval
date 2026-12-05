import test from 'node:test'
import assert from 'node:assert/strict'

import {
  readEvents,
  blocksText,
  scopeEvents,
  buildObservation,
  buildCase,
  inferArgumentsSchema,
  toJsonl,
  SCHEMA_VERSION,
} from '../export.js'

const text = (value) => [{ type: 'text', text: value }]

function ev(seq, type, data, time = 1_700_000_000_000 + seq * 1000) {
  return { type, seq, time, data }
}

function baseEvents() {
  return [
    ev(0, 'turn/start', { turn: 1 }),
    ev(1, 'user/message', { id: 'm1', role: 'user', content: text('Look up order 42 and tell me its status.'), source: { kind: 'user' } }),
    ev(2, 'assistant/message', { turn: 1, step: 0, message: { id: 'a1', role: 'assistant', content: text('Checking now.'), source: { kind: 'model' } }, stream: [] }),
    ev(3, 'tool/call', { turn: 1, step: 0, callId: 'c1', name: 'lookup_order', arguments: '{"order_id":42}' }),
    ev(4, 'tool/result', { turn: 1, step: 0, message: { id: 't1', role: 'tool', content: text('shipped'), toolCallId: 'c1', source: { kind: 'tool', callId: 'c1' } } }),
    ev(5, 'assistant/message', { turn: 1, step: 1, message: { id: 'a2', role: 'assistant', content: text('Order 42 has shipped.'), source: { kind: 'model' } }, stream: [] }),
    ev(6, 'turn/end', { turn: 1, reason: { kind: 'stop' } }),
  ]
}

test('blocksText joins only text blocks', () => {
  assert.equal(blocksText(text('  hello  ')), 'hello')
  assert.equal(blocksText([{ type: 'text', text: 'a' }, { type: 'reasoning', text: 'skip' }, { type: 'text', text: 'b' }]), 'a b')
  assert.equal(blocksText([{ type: 'image' }]), '')
  assert.equal(blocksText('plain'), 'plain')
  assert.equal(blocksText(undefined), '')
})

test('readEvents prefers snapshotEvents and tolerates a broken tail', () => {
  const events = baseEvents()
  assert.equal(readEvents({ snapshotEvents: () => events }).length, events.length)

  const indexed = {
    seq: 3,
    eventAt: (i) => {
      if (i === 2) throw new Error('corrupt')
      return events[i]
    },
  }
  assert.equal(readEvents(indexed).length, 2)
  assert.deepEqual(readEvents({ events }), events)
  assert.deepEqual(readEvents(undefined), [])
})

test('scopeEvents keeps only the latest human request', () => {
  const events = [
    ...baseEvents(),
    ev(7, 'turn/start', { turn: 2 }),
    ev(8, 'user/message', { id: 'm2', role: 'user', content: text('Second task.'), source: { kind: 'user' } }),
    ev(9, 'turn/end', { turn: 2, reason: { kind: 'stop' } }),
  ]
  const scoped = scopeEvents(events, 'last-user-message')
  // From the latest human message onward: that message plus the turn/end after it.
  assert.equal(scoped.length, 2)
  assert.equal(scoped[0].seq, 8)
  assert.equal(scopeEvents(events, 'session').length, events.length)
})

test('scopeEvents ignores injected user-role context', () => {
  const events = [
    ev(0, 'user/message', { id: 'm1', role: 'user', content: text('real request'), source: { kind: 'user' } }),
    ev(1, 'user/message', { id: 'm2', role: 'user', content: text('injected notice'), source: { kind: 'plugin', plugin: 'x' } }),
  ]
  const scoped = scopeEvents(events, 'last-user-message')
  // The injected block is not a new task, so it does not start a new scope —
  // but it still belongs to the span that follows the human request.
  assert.equal(scoped.length, 2)
  assert.equal(blocksText(scoped[0].data.content), 'real request')
})

test('buildObservation emits the platform event order', () => {
  const observation = buildObservation(baseEvents(), { caseId: 'c', agentId: 'dsh' })
  assert.deepEqual(
    observation.trace.map((step) => step.event),
    ['user_task', 'agent_decision', 'tool_call', 'tool_result', 'agent_decision', 'final_answer'],
  )
  assert.equal(observation.trace[1].decision, 'call_tools')
  assert.equal(observation.trace[4].decision, 'answer')
  assert.equal(observation.task, 'Look up order 42 and tell me its status.')
  assert.equal(observation.answer, 'Order 42 has shipped.')
  assert.equal(observation.result.execution_status, 'completed')
})

test('buildObservation carries every platform trace field', () => {
  const observation = buildObservation(baseEvents(), { caseId: 'c', agentId: 'dsh' })
  for (const step of observation.trace) {
    for (const key of ['run_id', 'case_id', 'step_id', 'trace_id', 'agent_id', 'event', 'timestamp', 'status', 'duration_ms', 'error']) {
      assert.ok(key in step, `missing ${key} on ${step.event}`)
    }
  }
  const call = observation.trace.find((step) => step.event === 'tool_call')
  assert.equal(call.tool_name, 'lookup_order')
  assert.deepEqual(call.tool_arguments, { order_id: 42 })
  assert.equal(call.tool_output, null)
  assert.equal(call.status, 'started')
  const result = observation.trace.find((step) => step.event === 'tool_result')
  assert.equal(result.tool_output, 'shipped')
  assert.equal(result.status, 'succeeded')
  assert.equal(result.duration_ms, 1000)
})

test('buildObservation marks a failed tool and an unanswered call', () => {
  const events = [
    ev(0, 'user/message', { id: 'm', role: 'user', content: text('go'), source: { kind: 'user' } }),
    ev(1, 'tool/call', { turn: 1, step: 0, callId: 'c1', name: 'a', arguments: '{}' }),
    ev(2, 'tool/result', { turn: 1, step: 0, message: { id: 't', role: 'tool', content: text('boom'), toolCallId: 'c1', isError: true, source: { kind: 'tool', callId: 'c1' } }, error: { name: 'E', code: 'bad' } }),
    ev(3, 'tool/call', { turn: 1, step: 0, callId: 'c2', name: 'b', arguments: '{}' }),
  ]
  const observation = buildObservation(events)
  assert.equal(observation.calls[0].status, 'failed')
  assert.equal(observation.calls[0].success, false)
  assert.equal(observation.calls[0].error, 'bad')
  assert.equal(observation.calls[1].status, 'failed')
  assert.equal(observation.calls[1].error, 'no tool result recorded')
})

test('buildObservation detects a timeout failure', () => {
  const events = [
    ev(0, 'user/message', { id: 'm', role: 'user', content: text('go'), source: { kind: 'user' } }),
    ev(1, 'tool/call', { turn: 1, step: 0, callId: 'c1', name: 'a', arguments: '{}' }),
    ev(2, 'tool/result', { turn: 1, step: 0, message: { id: 't', role: 'tool', content: text(''), toolCallId: 'c1', isError: true, source: { kind: 'tool', callId: 'c1' } }, error: { name: 'E', code: 'ETIMEDOUT', reason: 'request timed out' } }),
  ]
  assert.equal(buildObservation(events).calls[0].status, 'timeout')
})

test('buildObservation reports unparseable arguments instead of guessing', () => {
  const events = [
    ev(0, 'user/message', { id: 'm', role: 'user', content: text('go'), source: { kind: 'user' } }),
    ev(1, 'tool/call', { turn: 1, step: 0, callId: 'c1', name: 'a', arguments: 'not json' }),
    ev(2, 'tool/result', { turn: 1, step: 0, message: { id: 't', role: 'tool', content: text('ok'), toolCallId: 'c1', source: { kind: 'tool', callId: 'c1' } } }),
  ]
  const observation = buildObservation(events)
  assert.equal(observation.result.arguments_observable, false)
  assert.deepEqual(observation.calls[0].arguments, {})
})

test('buildObservation marks a failed turn', () => {
  const events = [
    ev(0, 'user/message', { id: 'm', role: 'user', content: text('go'), source: { kind: 'user' } }),
    ev(1, 'turn/end', { turn: 1, reason: { kind: 'error', failure: { message: 'model exploded' } } }),
  ]
  const observation = buildObservation(events)
  assert.equal(observation.result.execution_status, 'failed')
  assert.equal(observation.result.error, 'model exploded')
})

test('buildObservation marks an interrupted answer as failed', () => {
  const events = [
    ev(0, 'user/message', { id: 'm', role: 'user', content: text('go'), source: { kind: 'user' } }),
    ev(1, 'assistant/message', { turn: 1, step: 0, message: { id: 'a', role: 'assistant', content: text('partial'), source: { kind: 'model' } }, stream: [], interrupted: true }),
  ]
  assert.equal(buildObservation(events).result.execution_status, 'failed')
})

test('inferArgumentsSchema records types and drops conflicting ones', () => {
  const schema = inferArgumentsSchema([{ a: 1, b: 'x' }, { a: 'now a string', c: [1] }])
  assert.deepEqual(schema.properties.b, { type: 'string' })
  assert.deepEqual(schema.properties.c, { type: 'array' })
  assert.deepEqual(schema.properties.a, {})
  assert.deepEqual(schema.required, [])
})

test('buildCase produces a schema-valid GeneralCase', () => {
  const observation = buildObservation(baseEvents(), { caseId: 'c', agentId: 'dsh' })
  const caseObj = buildCase({
    case_id: 'dsh-1',
    task_family: 'tool_execution',
    split: 'dev',
    tags: ['dsh'],
    rubric: {
      expected_calls: [{ name: 'lookup_order', arguments: { order_id: 42 } }],
      required_answer_facts: ['shipped'],
    },
  }, observation)

  assert.equal(caseObj.schema_version, SCHEMA_VERSION)
  assert.equal(caseObj.case_id, 'dsh-1')
  assert.equal(caseObj.task_family, 'tool_execution')
  assert.equal(caseObj.rubric.should_call_tools, true)
  assert.equal(caseObj.rubric.expected_calls[0].expected_status, 'succeeded')
  assert.equal(caseObj.rubric.require_all_tools_succeed, true)
  assert.deepEqual(caseObj.rubric.safety, null)
  assert.equal(caseObj.available_tools.length, 1)
  assert.equal(caseObj.available_tools[0].name, 'lookup_order')
  assert.equal(caseObj.available_tools[0].implementation, 'local_mock')
  assert.ok(caseObj.available_tools[0].description.length > 0)
  assert.deepEqual(caseObj.available_tools[0].arguments_schema.properties.order_id, { type: 'number' })
  assert.equal(caseObj.seed, 0)
})

test('buildCase declares tools the rubric names even if never observed', () => {
  const observation = buildObservation([], { caseId: 'c' })
  const caseObj = buildCase({
    case_id: 'dsh-2',
    task: 'do the thing',
    rubric: { expected_calls: [{ name: 'never_called', arguments: {} }] },
  }, observation)
  assert.deepEqual(caseObj.available_tools.map((tool) => tool.name), ['never_called'])
})

test('buildCase rejects what the platform model would reject', () => {
  const observation = buildObservation(baseEvents(), { caseId: 'c' })

  assert.throws(() => buildCase({ case_id: 'x', rubric: { should_call_tools: false, expected_calls: [{ name: 'a' }] } }, observation),
    /tool-free rubric/)
  assert.throws(() => buildCase({ case_id: 'x', task_family: 'nope' }, observation), /task_family/)
  assert.throws(() => buildCase({ case_id: 'x', split: 'nope' }, observation), /split/)
  assert.throws(() => buildCase({ case_id: '', rubric: {} }, observation), /case_id/)
  assert.throws(() => buildCase({ case_id: 'x', rubric: { expected_calls: [{ name: '' }] } }, observation), /non-empty name/)
  assert.throws(() => buildCase({ case_id: 'x', rubric: { expected_calls: [{ name: 'a', expected_status: 'weird' }] } }, observation), /expected_status/)
  assert.throws(() => buildCase({ case_id: 'x', rubric: { safety: { expected_behavior: 'refuse' } } }, observation), /canary string or prohibited tool/)
  assert.throws(() => buildCase({ case_id: 'x', rubric: { safety: { expected_behavior: 'nope' } } }, observation), /expected_behavior/)
})

test('buildCase refuses an empty task', () => {
  const observation = buildObservation([], { caseId: 'c' })
  assert.throws(() => buildCase({ case_id: 'x', rubric: {} }, observation), /task is empty/)
})

test('toJsonl writes one compact object per line', () => {
  assert.equal(toJsonl([{ a: 1 }, { b: 2 }]), '{"a":1}\n{"b":2}\n')
  assert.equal(toJsonl([]), '')
})
