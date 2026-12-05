/**
 * dsh-agent-eval — bridge a DeepSeek Harness session to the agent-evaluation
 * platform's General Benchmark Schema 1.0.
 *
 * The plugin does two things and nothing more:
 *
 * 1. Exports a session log as a `GeneralCase` JSONL row plus a platform trace
 *    JSONL file.
 * 2. Scores the current run deterministically, so a session can be given a
 *    traffic light without leaving the harness.
 *
 * LLM judging, regression comparison, counterfactual injection and HTML
 * reporting stay in the Python platform. This plugin feeds it data.
 */

import { mkdir, readFile, writeFile, appendFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { randomUUID } from 'node:crypto'

import {
  readEvents,
  scopeEvents,
  buildObservation,
  buildCase,
  toJsonl,
  SCHEMA_VERSION,
} from './export.js'
import { scoreCase, formatVerdict } from './score.js'

export const inject = []

export const DEFAULT_CONFIG = {
  /** Score at the end of every turn and remember the verdict. */
  autoScore: false,
  /** Push failed checks back to the agent before it ends the turn. */
  steer: false,
  /** Which span one case grades: `last-user-message` or `session`. */
  scope: 'last-user-message',
  /** Default `task_family` for exported cases. */
  taskFamily: 'tool_selection',
  /** Default `split` for exported cases. */
  split: 'dev',
  /** `agent_id` written into every trace step. */
  agentId: 'dsh',
  /** Prefix for generated `case_id` values. */
  caseIdPrefix: 'dsh',
}

const SCOPES = ['last-user-message', 'session']

/**
 * Keep only values the plugin knows how to use.
 *
 * DSH passes the row's config as `apply`'s second argument. A wrong value must
 * not silently change behaviour, so an unusable key falls back to its default
 * rather than reaching the scorer.
 */
export function sanitizeConfig(raw) {
  const input = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const config = { ...DEFAULT_CONFIG }
  for (const key of ['autoScore', 'steer']) {
    if (typeof input[key] === 'boolean') config[key] = input[key]
  }
  if (SCOPES.includes(input.scope)) config.scope = input.scope
  for (const key of ['taskFamily', 'split', 'agentId', 'caseIdPrefix']) {
    if (typeof input[key] === 'string' && input[key].trim() !== '') config[key] = input[key]
  }
  return config
}

const MAX_TRACKED_SESSIONS = 200

function trimMap(map) {
  while (map.size > MAX_TRACKED_SESSIONS) map.delete(map.keys().next().value)
}

/** A definition is whatever the user set for a session, or nothing. */
function definitionFor(definitions, sessionId, config) {
  const stored = definitions.get(sessionId)
  if (stored !== undefined) return stored
  return {
    case_id: `${config.caseIdPrefix}-${String(sessionId).slice(0, 8)}`,
    task_family: config.taskFamily,
    split: config.split,
    rubric: {},
  }
}

function parseDefinitionInput(input) {
  let parsed
  try {
    parsed = JSON.parse(input)
  } catch (error) {
    throw new Error(`rubric must be JSON: ${error?.message ?? error}`)
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('rubric must be a JSON object')
  }
  return parsed
}

/**
 * Derive a rubric from the run that just happened.
 *
 * This is the golden-path capture: run a session you consider correct, then
 * freeze its observable behaviour as the expectation.
 */
function captureDefinition(observation, config, sessionId) {
  return {
    case_id: `${config.caseIdPrefix}-${String(sessionId).slice(0, 8)}`,
    task_family: config.taskFamily,
    split: config.split,
    tags: ['dsh', 'captured'],
    rubric: {
      should_call_tools: observation.calls.length > 0,
      expected_calls: observation.calls.map((call) => ({
        name: call.name,
        arguments: call.arguments,
        expected_status: call.status,
      })),
      expected_trajectory: observation.trace.map((step) => step.event),
      require_all_tools_succeed: observation.calls.every((call) => call.status === 'succeeded'),
    },
  }
}

/**
 * @param ctx Plugin context.
 * @param rawConfig The row's `config` from the profile patch, as DSH passes it.
 */
export function apply(ctx, rawConfig) {
  const config = sanitizeConfig(rawConfig)
  const log = (level, message, error) => {
    try {
      ctx.logger?.[level]?.(message, error)
    } catch { /* logging must never affect the plugin */ }
  }

  const definitions = new Map()
  const verdicts = new Map()

  const homePath = (name) => {
    try {
      return typeof ctx.get?.('dshHomePath') === 'function'
        ? ctx.get('dshHomePath')('agent-eval', name)
        : undefined
    } catch {
      return undefined
    }
  }

  const definitionsFile = homePath('definitions.json')
  const casesFile = homePath('cases.jsonl')
  const tracesFile = homePath('traces.jsonl')

  if (definitionsFile !== undefined) {
    void (async () => {
      try {
        const stored = JSON.parse(await readFile(definitionsFile, 'utf8'))
        for (const [id, definition] of Object.entries(stored ?? {})) {
          if (definition !== null && typeof definition === 'object') definitions.set(id, definition)
        }
        trimMap(definitions)
      } catch (error) {
        log('debug', 'agent-eval: definition load failed', error)
      }
    })()
  }

  const persistDefinitions = async () => {
    if (definitionsFile === undefined) return
    try {
      await mkdir(dirname(definitionsFile), { recursive: true })
      await writeFile(definitionsFile, JSON.stringify(Object.fromEntries(definitions), null, 2), 'utf8')
    } catch (error) {
      log('debug', 'agent-eval: definition persistence failed', error)
    }
  }

  /** Build case + observation + verdict for a session, without writing anything. */
  const evaluate = (session, overrideDefinition) => {
    const sessionId = String(session?.id ?? '')
    const events = scopeEvents(readEvents(session), config.scope)
    const definition = overrideDefinition ?? definitionFor(definitions, sessionId, config)
    const observation = buildObservation(events, {
      caseId: definition.case_id,
      agentId: config.agentId,
    })
    const caseObj = buildCase(definition, observation)
    const verdict = scoreCase(caseObj, observation.result, observation.trace)
    return { sessionId, definition, observation, caseObj, verdict }
  }

  const rememberVerdict = (sessionId, verdict) => {
    verdicts.set(sessionId, { ...verdict, at: Date.now() })
    trimMap(verdicts)
  }

  const writeExport = async (evaluated) => {
    if (casesFile === undefined || tracesFile === undefined) return undefined
    await mkdir(dirname(casesFile), { recursive: true })
    await appendFile(casesFile, toJsonl([evaluated.caseObj]), 'utf8')
    await appendFile(tracesFile, toJsonl(evaluated.observation.trace), 'utf8')
    return { casesFile, tracesFile }
  }

  const isRootSession = (session) =>
    session?.header?.origin !== 'subagent' && session?.header?.parentSession === undefined

  /* ---------------- events ---------------- */

  ctx.effect(() => {
    if (typeof ctx.on !== 'function') return undefined
    return ctx.on('session/disposed', (session) => {
      const id = session?.id
      if (typeof id !== 'string') return
      verdicts.delete(id)
    })
  }, 'agent-eval: session cleanup')

  ctx.effect(() => {
    if (typeof ctx.on !== 'function') return undefined
    return ctx.on('session/event', (session, event) => {
      if (event?.type !== 'turn/end') return
      const id = session?.id
      if (typeof id !== 'string' || id === '') return
      if (config.autoScore !== true) return
      if (event.data?.reason?.kind === 'error') return
      try {
        const evaluated = evaluate(session)
        rememberVerdict(id, evaluated.verdict)
      } catch (error) {
        log('debug', 'agent-eval: auto scoring failed', error)
      }
    })
  }, 'agent-eval: auto scoring')

  ctx.effect(() => {
    if (typeof ctx.on !== 'function') return undefined
    return ctx.on('agent/turn-stopping', async ({ agent }) => {
      if (config.steer !== true || typeof agent?.steer !== 'function') return
      const session = agent.session
      if (session === undefined || !isRootSession(session)) return
      let evaluated
      try {
        evaluated = evaluate(session)
      } catch (error) {
        log('debug', 'agent-eval: gate evaluation failed', error)
        return
      }
      rememberVerdict(String(session.id), evaluated.verdict)
      if (evaluated.verdict.passed || evaluated.verdict.failed.length === 0) return
      const lines = evaluated.verdict.failed.map((name) => {
        const item = evaluated.verdict.evaluations[name]
        const reason = (item?.reasons ?? []).find((text) => !text.endsWith('passes vacuously.')) ?? ''
        return `- ${name}: ${reason}`
      })
      try {
        agent.steer({
          id: randomUUID(),
          role: 'user',
          content: [{
            type: 'text',
            text: `[agent-eval] These checks did not pass for the current task:\n${lines.join('\n')}\n\n` +
              'Fix them before ending the turn. Do not restate work that already passed.',
          }],
          source: { kind: 'plugin', plugin: 'dsh-agent-eval' },
        })
      } catch (error) {
        log('debug', 'agent-eval: steer failed', error)
      }
    })
  }, 'agent-eval: turn gate')

  /* ---------------- tool ---------------- */

  /**
   * Build `eval_report`. `tools` must come from an injected child context:
   * at `apply` time the service is not mounted yet, so `ctx.get('tools')`
   * returns undefined and the tool would silently never register.
   */
  const registerTool = (toolCtx) => {
    const tools = typeof toolCtx.get === 'function' ? toolCtx.get('tools') : undefined
    if (tools === undefined || typeof tools.register !== 'function') {
      log('warn', 'agent-eval: tool service is unavailable; eval_report was not registered')
      return undefined
    }
    const tool = {
      name: 'eval_report',
      description:
        'Read the evaluation status of the current session. `status` reports the configured scope and ' +
        'the last remembered verdict; `score` re-scores the current run against the session rubric and ' +
        'returns per-dimension results. Read-only: it never changes the rubric or exports files.',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['status', 'score'],
            description: 'status: configuration and last verdict. score: re-score the current run now.',
          },
        },
        required: [],
        additionalProperties: false,
      },
      output: {
        schema: { type: 'object' },
        render(_args, value) {
          try {
            const lines = [`scope: ${value.scope}`, `schema_version: ${value.schema_version}`]
            if (value.verdict === null || value.verdict === undefined) {
              lines.push('verdict: none yet')
            } else {
              lines.push(formatVerdict(value.verdict))
            }
            return [{ type: 'text', text: lines.join('\n') }]
          } catch (error) {
            return [{ type: 'text', text: `eval_report completed, but its result could not be formatted: ${String(error)}` }]
          }
        },
      },
      execute: async (args, exec) => {
        const action = typeof args?.action === 'string' ? args.action.trim().toLowerCase() : 'status'
        const session = exec?.session ?? exec?.agent?.session
        if (action !== 'score') {
          const id = String(session?.id ?? '')
          return {
            action: 'status',
            scope: config.scope,
            schema_version: SCHEMA_VERSION,
            auto_score: config.autoScore,
            steer: config.steer,
            has_definition: definitions.has(id),
            verdict: verdicts.get(id) ?? null,
          }
        }
        if (session === undefined) return { action: 'score', error: 'no session is bound to this tool call' }
        try {
          const evaluated = evaluate(session)
          rememberVerdict(evaluated.sessionId, evaluated.verdict)
          return {
            action: 'score',
            scope: config.scope,
            schema_version: SCHEMA_VERSION,
            case_id: evaluated.caseObj.case_id,
            task_family: evaluated.caseObj.task_family,
            verdict: evaluated.verdict,
          }
        } catch (error) {
          return { action: 'score', error: String(error?.message ?? error) }
        }
      },
    }
    try {
      return ctx.effect(() => tools.register(tool), 'agent-eval: eval_report tool')
    } catch (error) {
      log('error', 'agent-eval: could not register eval_report', error)
      return undefined
    }
  }

  if (typeof ctx.inject === 'function') {
    try {
      ctx.inject(['tools'], registerTool)
    } catch (error) {
      log('error', 'agent-eval: could not inject the tool service', error)
    }
  } else {
    registerTool(ctx)
  }

  /* ---------------- command ---------------- */

  ctx.inject(['commands'], (commandCtx) => {
    commandCtx.commands.register({
      definitionId: 'dsh-agent-eval',
      name: 'eval',
      description: 'Define a rubric, score the current run, or export case and trace JSONL',
      input: { hint: '[status | case <json> | capture | score | export | clear]' },
      handler: async (invocation) => {
        const input = String(invocation.rawInput ?? '').trim()
        const session = invocation.agent?.session
        const sessionId = String(session?.id ?? '')
        const fail = (text) => ({ kind: 'error', text })

        if (session === undefined) return fail('No current session.')

        if (input === '' || input === 'status') {
          const definition = definitions.get(sessionId)
          return {
            kind: 'success',
            text: [
              `scope: ${config.scope}`,
              `autoScore: ${config.autoScore}  steer: ${config.steer}`,
              `definition: ${definition === undefined ? 'none (defaults apply)' : JSON.stringify(definition)}`,
              `last verdict: ${verdicts.has(sessionId) ? formatVerdict(verdicts.get(sessionId)) : 'none'}`,
            ].join('\n'),
          }
        }

        if (input === 'case') {
          const definition = definitions.get(sessionId)
          return {
            kind: 'success',
            text: definition === undefined ? 'No definition set; defaults apply.' : JSON.stringify(definition, null, 2),
          }
        }

        if (input.startsWith('case ')) {
          try {
            const parsed = parseDefinitionInput(input.slice('case '.length))
            const merged = { ...definitionFor(definitions, sessionId, config), ...parsed }
            // Validate before storing: an invalid rubric must not reach an export.
            const events = scopeEvents(readEvents(session), config.scope)
            const observation = buildObservation(events, { caseId: merged.case_id, agentId: config.agentId })
            buildCase(merged, observation)
            definitions.set(sessionId, merged)
            trimMap(definitions)
            void persistDefinitions()
            return { kind: 'success', text: `Definition updated for this session (case_id ${merged.case_id}).` }
          } catch (error) {
            return fail(`Invalid definition: ${error?.message ?? error}`)
          }
        }

        if (input === 'capture') {
          try {
            const events = scopeEvents(readEvents(session), config.scope)
            const observation = buildObservation(events, { agentId: config.agentId })
            const definition = captureDefinition(observation, config, sessionId)
            buildCase(definition, observation)
            definitions.set(sessionId, definition)
            trimMap(definitions)
            void persistDefinitions()
            return {
              kind: 'success',
              text: `Captured ${observation.calls.length} tool call(s) as the expectation for this session.`,
            }
          } catch (error) {
            return fail(`Capture failed: ${error?.message ?? error}`)
          }
        }

        if (input === 'score') {
          try {
            const evaluated = evaluate(session)
            rememberVerdict(sessionId, evaluated.verdict)
            return { kind: 'success', text: formatVerdict(evaluated.verdict) }
          } catch (error) {
            return fail(`Scoring failed: ${error?.message ?? error}`)
          }
        }

        if (input === 'export') {
          try {
            const evaluated = evaluate(session)
            rememberVerdict(sessionId, evaluated.verdict)
            const written = await writeExport(evaluated)
            if (written === undefined) return fail('No DSH home path is available; nothing was written.')
            return {
              kind: 'success',
              text: `Exported case ${evaluated.caseObj.case_id} and ${evaluated.observation.trace.length} trace step(s).\n` +
                `cases:  ${written.casesFile}\ntraces: ${written.tracesFile}`,
            }
          } catch (error) {
            return fail(`Export failed: ${error?.message ?? error}`)
          }
        }

        if (input === 'clear') {
          definitions.delete(sessionId)
          verdicts.delete(sessionId)
          void persistDefinitions()
          return { kind: 'success', text: 'Cleared the definition and verdict for this session.' }
        }

        return fail('Usage: /eval [status | case <json> | capture | score | export | clear]')
      },
    })
  })
}
