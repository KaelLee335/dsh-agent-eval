# dsh-agent-eval

**English** | [简体中文](README.zh-CN.md)

A DeepSeek Harness plugin that exports a session as an agent-evaluation
benchmark case and trace, and scores the current run deterministically.

It is a bridge, not an evaluator: LLM judging, regression comparison and
reporting stay in the evaluation platform. See `docs/DETAIL.md` for the full
behaviour, configuration keys and limitations.

## Install

```
git clone https://github.com/KaelLee335/dsh-agent-eval.git
```

Then in DeepSeek Harness: Plugins > Add plugin > install the directory
containing this package.

## Use

```
/eval capture     # freeze the current run as the expectation
/eval score       # score the current run
/eval export      # append case + trace JSONL
```

## Layout

| File | Role |
|---|---|
| `export.js` | The only module that knows both vocabularies: session events in, `GeneralCase` 1.0 and platform trace out. Schema changes are made here. |
| `score.js` | Deterministic scoring, mirroring the platform's evaluator semantics. |
| `index.js` | Harness wiring: events, `/eval` command, `eval_report` tool, turn gate. |

## Tests

```
node --test test/*.test.mjs
```

`test/make-crosscheck.mjs` writes fixtures that the evaluation platform loads
with its own Pydantic models; `test/crosscheck.py` runs the platform's
evaluators over them and compares every dimension against the plugin's verdict.
Both must agree.
