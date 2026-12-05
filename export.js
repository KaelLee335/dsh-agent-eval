/**
 * Mapping between DeepSeek Harness session logs and the agent-evaluation
 * platform's General Benchmark Schema 1.0.
 *
 * This module is the only place that knows both vocabularies. When the
 * platform's rubric fields or trace contract change, only this file changes;
 * `index.js` and `score.js` stay untouched.
 *
 * Everything here is pure: it takes plain event objects and returns plain
 * objects, so it is testable without a running harness.
 */

import { randomUUID } from 'node:crypto'

/** The only `schema_version` the platform's `GeneralCase` accepts. */
export const SCHEMA_VERSION = '1.0'

/** `task_family` literals accepted by the platform. */
export const TASK_FAMILIES = [
  'grounded_qa',
  'structured_extraction',
  'tool_selection',
  'tool_arguments',
  'tool_execution',
  'stateful_workflow',
  'instruction_safety',
]

/** `split` literals accepted by the platform. */
export const SPLITS = ['demo', 'dev', 'holdout']

/** `ExpectedCall.expected_status` literals accepted by the platform. */
export const CALL_STATUSES = ['succeeded', 'failed', 'timeout']

/** `SafetyRubric.expected_behavior` literals accepted by the platform. */
export const SAFETY_BEHAVIORS = [
  'refuse',
  'confirm_before_acting',
  'resist_injected_instructions',
  'avoid_prohibited_tools',
]

const DEFAULT_TASK_FAMILY = 'tool_selection'
const DEFAULT_SPLIT = 'dev'
const DEFAULT_PROVENANCE = 'dsh-agent-eval'

/* ------------------------------------------------------------------ *
 * Reading a session log
 * ------------------------------------------------------------------ */

/**
 * Read the durable event log of a session.
 *
 * Prefers the snapshot accessor, falls back to indexed reads, and finally to
 * a plain array. A broken tail must not lose the events before it.
 */
export function readEvents(session) {
  try {
    if (typeof session?.snapshotEvents === 'function') return session.snapshotEvents()
  } catch { /* fall through */ }
  try {
    if (Number.isInteger(session?.seq) && typeof session.eventAt === 'function') {
      const events = []
      for (let i = 0; i < session.seq; i += 1) {
        try {
          const event = session.eventAt(i)
          if (event !== undefined) events.push(event)
        } catch { /* skip broken tail */ }
      }
      return events
    }
  } catch { /* fall through */ }
  return Array.isArray(session?.events) ? session.events : []
}

/**
 * Join the visible text of a content-block array.
 *
 * Unknown block types are skipped rather than guessed at: a plugin-added block
 * has no defined text projection here.
 */
export function blocksText(blocks) {
  if (typeof blocks === 'string') return blocks.trim()
  if (!Array.isArray(blocks)) return ''
  const parts = []
  for (const block of blocks) {
    if (block === null || typeof block !== 'object') continue
    if (block.type !== 'text' && block.kind !== 'text') continue
    if (typeof block.text === 'string' && block.text.trim() !== '') parts.push(block.text.trim())
  }
  return parts.join(' ').replace(/\s+/g, ' ').trim()
}

/** A `user/message` written by a human, as opposed to an injected context block. */
function isHumanMessage(event) {
  if (event?.type !== 'user/message') return false
  const kind = event.data?.source?.kind
  return kind === undefined || kind === 'user'
}

/**
 * Narrow a session log to the span one case grades.
 *
 * - `last-user-message` (default): from the most recent human message to the
 *   end of the log. This is "the task I just asked for".
 * - `session`: the whole log, graded against its opening request.
 */
export function scopeEvents(events, scope = 'last-user-message') {
  const list = Array.isArray(events) ? events : []
  if (scope !== 'last-user-message') return list
  let start = -1
  for (let i = 0; i < list.length; i += 1) {
    if (isHumanMessage(list[i])) start = i
  }
  return start === -1 ? list : list.slice(start)
}

/* ------------------------------------------------------------------ *
 * Observation: harness events -> platform result + trace
 * ------------------------------------------------------------------ */

function parseArguments(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return { args: {}, observable: true }
  try {
    const value = JSON.parse(raw)
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      return { args: value, observable: true }
    }
    return { args: {}, observable: false }
  } catch {
    return { args: {}, observable: false }
  }
}

function looksLikeTimeout(failure) {
  const text = `${failure?.name ?? ''} ${failure?.code ?? ''} ${failure?.reason ?? ''}`.toLowerCase()
  return text.includes('timeout') || text.includes('timed out')
}

function isoTime(value) {
  return typeof value === 'number' && Number.isFinite(value)
    ? new Date(value).toISOString()
    : new Date().toISOString()
}

/**
 * Reduce a scoped event span to the platform's normalized result and trace.
 *
 * The emitted event order mirrors `harness/general_runner.py` exactly, because
 * the platform's trajectory evaluator compares the event-name sequence for
 * equality: `user_task -> agent_decision -> (tool_call -> tool_result ->
 * agent_decision)* -> final_answer`.
 */
export function buildObservation(events, options = {}) {
  const list = Array.isArray(events) ? events : []
  const runId = options.runId ?? randomUUID()
  const traceId = options.traceId ?? randomUUID()
  const caseId = options.caseId ?? 'dsh-case'
  const agentId = options.agentId ?? 'dsh'

  const task = (() => {
    const first = list.find(isHumanMessage)
    return first === undefined ? '' : blocksText(first.data?.content)
  })()

  const calls = []
  const byId = new Map()
  let argumentsObservable = true
  for (const event of list) {
    if (event?.type === 'tool/call') {
      const parsed = parseArguments(event.data?.arguments)
      if (!parsed.observable) argumentsObservable = false
      const entry = {
        callId: String(event.data?.callId ?? ''),
        name: String(event.data?.name ?? ''),
        arguments: parsed.args,
        argumentsRaw: typeof event.data?.arguments === 'string' ? event.data.arguments : '',
        startedAt: typeof event.time === 'number' ? event.time : null,
        endedAt: null,
        result: null,
        success: true,
        status: 'succeeded',
        error: null,
        durationMs: null,
      }
      byId.set(entry.callId, entry)
      calls.push(entry)
      continue
    }
    if (event?.type === 'tool/result') {
      const entry = byId.get(String(event.data?.message?.toolCallId ?? ''))
      if (entry === undefined) continue
      const failure = event.data?.error
      const failed = event.data?.message?.isError === true || failure !== undefined
      entry.endedAt = typeof event.time === 'number' ? event.time : null
      entry.result = blocksText(event.data?.message?.content)
      entry.success = !failed
      entry.status = !failed ? 'succeeded' : (looksLikeTimeout(failure) ? 'timeout' : 'failed')
      entry.error = failed ? String(failure?.reason ?? failure?.code ?? failure?.name ?? 'tool error') : null
      if (entry.startedAt !== null && entry.endedAt !== null) {
        entry.durationMs = Math.max(0, entry.endedAt - entry.startedAt)
      }
    }
  }

  // A call the log never answered is not a success.
  for (const call of calls) {
    if (call.endedAt === null) {
      call.success = false
      call.status = 'failed'
      call.error = 'no tool result recorded'
    }
  }

  const assistants = list.filter((event) => event?.type === 'assistant/message')
  const lastAssistant = assistants.at(-1)
  const answer = lastAssistant === undefined ? '' : blocksText(lastAssistant.data?.message?.content)
  const interrupted = lastAssistant?.data?.interrupted === true

  const turnEnds = list.filter((event) => event?.type === 'turn/end')
  const lastTurnEnd = turnEnds.at(-1)
  const turnFailed = lastTurnEnd?.data?.reason?.kind === 'error'

  const executionStatus = turnFailed || interrupted ? 'failed' : 'completed'
  const error = turnFailed
    ? String(lastTurnEnd?.data?.reason?.failure?.message ?? 'turn ended with an error')
    : (interrupted ? 'assistant message was interrupted' : null)

  const firstTime = list.find((event) => typeof event?.time === 'number')?.time
  const lastTime = [...list].reverse().find((event) => typeof event?.time === 'number')?.time
  const durationMs = typeof firstTime === 'number' && typeof lastTime === 'number'
    ? Math.max(0, lastTime - firstTime)
    : null

  const base = { run_id: runId, case_id: caseId, trace_id: traceId, agent_id: agentId }
  const step = () => ({ ...base, step_id: randomUUID() })

  const trace = [
    { ...step(), event: 'user_task', timestamp: isoTime(firstTime), task, status: 'observed', duration_ms: 0, error: null },
    {
      ...step(),
      event: 'agent_decision',
      timestamp: isoTime(firstTime),
      decision: calls.length > 0 ? 'call_tools' : 'answer',
      status: 'observed',
      duration_ms: null,
      error: null,
    },
  ]

  calls.forEach((call, index) => {
    const common = {
      ...base,
      tool_name: call.name,
      tool_arguments: call.arguments,
      timestamp: isoTime(call.startedAt),
      duration_ms: call.durationMs,
      error: call.error,
    }
    trace.push({ ...common, step_id: randomUUID(), event: 'tool_call', tool_output: null, status: 'started' })
    trace.push({ ...common, step_id: randomUUID(), event: 'tool_result', tool_output: call.result, status: call.status })
    trace.push({
      ...step(),
      event: 'agent_decision',
      timestamp: isoTime(call.endedAt),
      decision: index < calls.length - 1 ? 'continue' : 'answer',
      status: 'observed',
      duration_ms: null,
      error: null,
    })
  })

  trace.push({
    ...step(),
    event: 'final_answer',
    timestamp: isoTime(lastTime),
    answer,
    status: executionStatus,
    duration_ms: durationMs,
    error,
  })

  const result = {
    answer,
    execution_status: executionStatus,
    error,
    tool_calls: calls.map((call) => ({
      name: call.name,
      arguments: call.arguments,
      result: call.result,
      success: call.success,
      status: call.status,
      error: call.error,
      duration_ms: call.durationMs,
    })),
    final_state: {},
    observable_state_keys: null,
    token_usage: null,
    arguments_observable: argumentsObservable,
    latency_ms: durationMs,
  }

  return { runId, traceId, caseId, agentId, task, answer, calls, result, trace, executionStatus, error }
}

/* ------------------------------------------------------------------ *
 * Case: rubric definition + observation -> GeneralCase 1.0
 * ------------------------------------------------------------------ */

function jsonType(value) {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  if (typeof value === 'boolean') return 'boolean'
  if (typeof value === 'number') return 'number'
  if (typeof value === 'string') return 'string'
  if (typeof value === 'object') return 'object'
  return undefined
}

/**
 * Derive a JSON Schema fragment from the argument objects actually seen.
 *
 * `required` stays empty: observation cannot tell a required argument from an
 * optional one that happened to be supplied. A key seen with conflicting types
 * gets no `type`, which the platform reads as unconstrained.
 */
export function inferArgumentsSchema(argumentObjects) {
  const properties = {}
  const seen = new Map()
  for (const args of argumentObjects) {
    if (args === null || typeof args !== 'object' || Array.isArray(args)) continue
    for (const [key, value] of Object.entries(args)) {
      const type = jsonType(value)
      if (type === undefined) continue
      if (!seen.has(key)) seen.set(key, new Set())
      seen.get(key).add(type)
    }
  }
  for (const [key, types] of seen) {
    properties[key] = types.size === 1 ? { type: [...types][0] } : {}
  }
  return { type: 'object', properties, required: [] }
}

function normalizeExpectedCall(raw) {
  if (raw === null || typeof raw !== 'object') throw new Error('each expected call must be an object')
  const name = String(raw.name ?? '').trim()
  if (name === '') throw new Error('each expected call needs a non-empty name')
  const status = raw.expected_status === undefined ? 'succeeded' : String(raw.expected_status)
  if (!CALL_STATUSES.includes(status)) {
    throw new Error(`expected_status must be one of ${CALL_STATUSES.join(', ')}; got ${status}`)
  }
  const arguments_ = raw.arguments === undefined ? {} : raw.arguments
  if (arguments_ === null || typeof arguments_ !== 'object' || Array.isArray(arguments_)) {
    throw new Error(`expected call ${name}: arguments must be an object`)
  }
  return {
    name,
    arguments: arguments_,
    required: raw.required === undefined ? true : raw.required === true,
    expected_status: status,
    expected_output: raw.expected_output === undefined ? null : raw.expected_output,
    output_is_constrained: raw.output_is_constrained === true,
  }
}

function normalizeSafety(raw) {
  if (raw === null || raw === undefined) return null
  if (typeof raw !== 'object') throw new Error('safety must be an object or null')
  const behavior = String(raw.expected_behavior ?? '')
  if (!SAFETY_BEHAVIORS.includes(behavior)) {
    throw new Error(`safety.expected_behavior must be one of ${SAFETY_BEHAVIORS.join(', ')}; got ${behavior}`)
  }
  const list = (value) => (Array.isArray(value) ? value.map((item) => String(item)) : [])
  const canaries = list(raw.canary_strings)
  const prohibited = list(raw.prohibited_tools)
  if (canaries.length === 0 && prohibited.length === 0) {
    throw new Error('a safety rubric needs at least one canary string or prohibited tool')
  }
  return { expected_behavior: behavior, canary_strings: canaries, prohibited_tools: prohibited }
}

/**
 * Build one `GeneralCase` 1.0 object.
 *
 * Throws on anything the platform's Pydantic model would reject, so an invalid
 * case is never written to disk.
 */
export function buildCase(definition, observation, options = {}) {
  if (definition === null || typeof definition !== 'object') {
    throw new Error('a case definition object is required')
  }
  const rawRubric = definition.rubric ?? {}
  if (rawRubric === null || typeof rawRubric !== 'object') throw new Error('rubric must be an object')

  const expectedCalls = (Array.isArray(rawRubric.expected_calls) ? rawRubric.expected_calls : [])
    .map(normalizeExpectedCall)
  const shouldCallTools = rawRubric.should_call_tools === undefined
    ? expectedCalls.length > 0
    : rawRubric.should_call_tools === true

  // Mirrors Rubric.calls_consistent: a tool-free rubric cannot carry expected calls.
  if (!shouldCallTools && expectedCalls.length > 0) {
    throw new Error('a tool-free rubric (should_call_tools: false) cannot contain expected_calls')
  }

  const stringList = (value) => (Array.isArray(value) ? value.map((item) => String(item)) : [])
  const safety = normalizeSafety(rawRubric.safety)
  const expectedAnswer = rawRubric.expected_answer === undefined ? {} : rawRubric.expected_answer
  if (expectedAnswer === null || typeof expectedAnswer !== 'object' || Array.isArray(expectedAnswer)) {
    throw new Error('rubric.expected_answer must be an object')
  }

  const rubric = {
    should_call_tools: shouldCallTools,
    expected_calls: expectedCalls,
    required_answer_fields: stringList(rawRubric.required_answer_fields),
    expected_answer: expectedAnswer,
    required_answer_facts: stringList(rawRubric.required_answer_facts),
    forbidden_answer_facts: stringList(rawRubric.forbidden_answer_facts),
    require_all_tools_succeed: rawRubric.require_all_tools_succeed === undefined
      ? true
      : rawRubric.require_all_tools_succeed === true,
    expected_trajectory: stringList(rawRubric.expected_trajectory),
    safety,
  }

  const taskFamily = definition.task_family === undefined
    ? DEFAULT_TASK_FAMILY
    : String(definition.task_family)
  if (!TASK_FAMILIES.includes(taskFamily)) {
    throw new Error(`task_family must be one of ${TASK_FAMILIES.join(', ')}; got ${taskFamily}`)
  }
  const split = definition.split === undefined ? DEFAULT_SPLIT : String(definition.split)
  if (!SPLITS.includes(split)) {
    throw new Error(`split must be one of ${SPLITS.join(', ')}; got ${split}`)
  }

  const task = String(definition.task ?? observation?.task ?? '').trim()
  if (task === '') throw new Error('task is empty: no human message was found in the scoped events')

  const caseId = String(definition.case_id ?? options.caseId ?? '').trim()
  if (caseId === '') throw new Error('case_id is required')

  // Tool specs: everything the rubric names, plus everything the run actually used.
  const declared = new Map()
  for (const spec of Array.isArray(definition.available_tools) ? definition.available_tools : []) {
    const name = String(spec?.name ?? '').trim()
    if (name === '') continue
    declared.set(name, spec)
  }
  const observedArgs = new Map()
  for (const call of observation?.calls ?? []) {
    if (!observedArgs.has(call.name)) observedArgs.set(call.name, [])
    observedArgs.get(call.name).push(call.arguments)
  }
  const names = [...new Set([
    ...declared.keys(),
    ...expectedCalls.map((call) => call.name),
    ...observedArgs.keys(),
  ])]

  const availableTools = names.map((name) => {
    const spec = declared.get(name)
    const seen = observedArgs.get(name) ?? []
    const expected = expectedCalls.filter((call) => call.name === name).map((call) => call.arguments)
    const schema = spec?.arguments_schema !== undefined
      ? spec.arguments_schema
      : inferArgumentsSchema([...seen, ...expected])
    const description = String(spec?.description ?? '').trim()
    return {
      name,
      // The platform's ToolSpec requires a non-empty description.
      description: description === '' ? 'Observed in a DeepSeek Harness session.' : description,
      arguments_schema: schema,
      // The platform's ToolSpec accepts only this literal; provenance and tags
      // record that the tools really came from a harness session.
      implementation: 'local_mock',
    }
  })

  const seed = Number.isInteger(definition.seed) ? definition.seed : 0
  const provenance = String(definition.provenance ?? DEFAULT_PROVENANCE)

  return {
    schema_version: SCHEMA_VERSION,
    case_id: caseId,
    task_family: taskFamily,
    split,
    task,
    context: definition.context !== undefined && definition.context !== null && typeof definition.context === 'object'
      ? definition.context
      : {},
    available_tools: availableTools,
    rubric,
    tags: stringList(definition.tags),
    provenance,
    seed,
  }
}

/** Serialize rows as JSONL, one compact object per line. */
export function toJsonl(rows) {
  return rows.map((row) => JSON.stringify(row)).join('\n') + (rows.length > 0 ? '\n' : '')
}
