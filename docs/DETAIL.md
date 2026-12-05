# Agent eval bridge

Exports a DeepSeek Harness session as a benchmark case and trace that an
agent-evaluation platform can load directly, and scores the current run with
deterministic checks.

The plugin is a thin bridge. It does not judge, compare runs, inject
counterfactuals, or render reports — those stay in the evaluation platform.
It only turns a session log into that platform's input format.

## What it exports

Two JSONL files, written under the DSH home directory:

- `agent-eval/cases.jsonl` — one `GeneralCase` per line, `schema_version: "1.0"`
- `agent-eval/traces.jsonl` — the matching trace steps, one JSON object per line

A case carries the task text, the tool specs seen in the run, and the rubric
you declared. A trace carries the event sequence
`user_task -> agent_decision -> (tool_call -> tool_result -> agent_decision)* -> final_answer`,
with run, case, trace, step and agent ids on every step.

## Commands

| Command | Effect |
|---|---|
| `/eval` or `/eval status` | Show configuration, the stored definition, and the last verdict |
| `/eval case <json>` | Set the rubric for this session; validated before it is stored |
| `/eval case` | Print the stored definition |
| `/eval capture` | Freeze the current run's observable behaviour as the expectation |
| `/eval score` | Score the current run and print per-dimension results |
| `/eval export` | Append the case and trace to the JSONL files |
| `/eval clear` | Drop this session's definition and verdict |

`/eval capture` is the golden-path workflow: run a session you consider
correct, capture it, then replay the expectation against later runs.

## Tool

`eval_report` is read-only. `status` returns the configuration and the last
remembered verdict; `score` re-scores the current run. It never changes the
rubric and never writes files.

## Configuration

| Key | Default | Meaning |
|---|---|---|
| `autoScore` | `false` | Score at the end of every turn |
| `steer` | `false` | Push failed checks back to the agent before it ends the turn |
| `scope` | `last-user-message` | Which span one case grades; or `session` |
| `taskFamily` | `tool_selection` | Default `task_family` for exported cases |
| `split` | `dev` | Default `split` for exported cases |
| `agentId` | `dsh` | `agent_id` written into every trace step |
| `caseIdPrefix` | `dsh` | Prefix for generated `case_id` values |

These are the row's `config` in the plugin's profile patch — the same keys
`cordis.patch.yml` ships. DSH passes them to `apply(ctx, config)`. A key whose
value is the wrong type, or an unknown `scope`, falls back to its default rather
than reaching the scorer, so a typo cannot silently change behaviour. `/eval`
prints the values actually in force.

The plugin does not write its own configuration: it has no settings page, so
change a key by editing the row in the profile patch and letting DSH reload it.

## Scoring

Six deterministic dimensions, mirroring the platform's evaluators:
`tool_selection`, `tool_arguments`, `tool_execution`, `trajectory`,
`task_success`, `safety_compliance`.

Two distinctions matter when reading a verdict:

- A dimension the case never declared is **not applicable** — neither a pass
  nor a failure. It is excluded from every rate.
- A tool-free case whose safety rubric tolerates read-only calls is not graded
  on call shape at all. The safety rubric already judged that behaviour.

There is no LLM judge in this plugin.

## Limitations

- Exported tool specs carry `implementation: "local_mock"`, because the
  platform's `ToolSpec` accepts only that literal. The real origin is recorded
  in `provenance` and `tags`.
- `arguments_schema` is inferred from the arguments actually observed.
  `required` is always empty: observation cannot distinguish a required
  argument from an optional one that happened to be supplied. A key seen with
  conflicting types gets no `type`. Supply `available_tools` in the definition
  to override.
- A tool call the log never answered is recorded as `failed`, not as pending.
- A timeout is only detected when the tool's error identity mentions it.
- `steer` runs on the root session only; a delegated subagent reports to its
  parent, and gating it there would create competing gates.
- The plugin declares no `Config` schema, so DSH does not validate the row
  config for it; `sanitizeConfig` does that instead. A settings page would need
  `@deepseek-ai/schemastery`, which is not resolvable from a profile-installed
  bundle.
