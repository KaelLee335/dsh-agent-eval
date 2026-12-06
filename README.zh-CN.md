# dsh-agent-eval

[English](README.md) | **简体中文**

一个 DeepSeek Harness 插件：把一次会话导出为 Agent 评测基准用例与 trace，并对当前运行做确定性评分。

它是桥接层，不是评测器：LLM 评判、回归对比与报告仍由评测平台负责。完整行为、配置项与限制见 `docs/DETAIL.md`。

## 安装

```
git clone https://github.com/KaelLee335/dsh-agent-eval.git
```

然后在 DeepSeek Harness 中：Plugins > Add plugin，安装包含本包的目录。

## 使用

```
/eval capture     # 把当前运行固化为期望
/eval score       # 对当前运行评分
/eval export      # 追加用例与 trace 的 JSONL
```

## 目录结构

| 文件 | 职责 |
|---|---|
| `export.js` | 唯一同时理解两套词汇的模块：输入会话事件，输出 `GeneralCase` 1.0 与平台 trace。schema 变更都在这里完成。 |
| `score.js` | 确定性评分，对齐平台 evaluator 的语义。 |
| `index.js` | Harness 接线：事件、`/eval` 命令、`eval_report` 工具、回合门禁。 |

## 测试

```
node --test test/*.test.mjs
```

`test/make-crosscheck.mjs` 生成 fixture，评测平台用自己的 Pydantic 模型加载；`test/crosscheck.py` 在这些 fixture 上运行平台的 evaluator，并把每个维度与插件的判定逐项比对。两者必须一致。
