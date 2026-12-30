# 内置工作流蓝图（Templates / Blueprints）

本目录存放与 [`orchestrator/spec/templates-catalog.ts`](../../orchestrator/spec/templates-catalog.ts) 中 `BUILTIN_TEMPLATES` 一一对应的 4 份开箱即用工作流蓝图，均严格遵循 [`templates/workflow-blueprint.schema.json`](../workflow-blueprint.schema.json)（Draft 2020-12，`schemaVersion: 1`）。

> **说明**：蓝图中的所有路径、测试引用与通知通道均使用 `mock-placeholder` 占位。在真实派发前，必须通过副本替换实际仓库路径、能力引用与显式授权；蓝图本身不授予运行或提交权限。

## 蓝图总览

| 顺序 | 模板 ID | 模板名称 | 文件 | 策略 Profile | 并发度 | 节点 / 边 |
| --- | --- | --- | --- | --- | ---: | ---: |
| 1 | `quick-fix` | 单路快修 | `single-quick-fix.json` | `general` | 1 | 7 / 6 |
| 2 | `parallel-4` | 4 路并行开发 + 串行构建 | `four-lane-parallel.json` | `pirten-autopilot-v1` | 4 | 13 / 15 |
| 3 | `unattended-16` | 16 路全自动无人值守闭环 | `sixteen-lane-autopilot.json` | `pirten-autopilot-v1` | 16 | 26 / 40 |
| 4 | `cross-model-review` | 多模型交叉审查 | `multi-model-cross-review.json` | `general` | 3 | 10 / 11 |

## 拓扑与适用场景

### 1. `single-quick-fix.json`（`quick-fix`）
- **拓扑**：`Trigger(manual) → Planner → Worker(non-pirten) → Gate → SmokeTest → HumanApproval(commit) → Commit`
- **适用场景**：单模块、小范围的快速修复与回归验证。短活走非 Pirten 通用执行策略，仅修改指定实现与测试文件，经人工审批后本地提交。
- **变量**：
  - `goal`（`string`，必填）：修复目标
  - `acceptance`（`string`，必填）：验收标准

### 2. `four-lane-parallel.json`（`parallel-4`）
- **拓扑**：`Trigger(manual) → Planner → FanOut(limit=4) → 4 × Worker(codex / gpt-6.3-astra / ultra, enforce, worktree) → Join → Reviewer(blocking, non-pirten) → Gate → SmokeTest → HumanApproval(commit) → Commit`
- **适用场景**：可拆分为 4 个零交集独占写集的并行开发任务。每路独立 `worktree` 与单测，汇合后经阻塞式只读审查与串行 `CHECK → SMOKE → COMMIT` 门禁。
- **变量**：
  - `goal`（`string`，必填）：并行研发目标
  - `baselineRef`（`string`，必填）：可达基线引用
  - `acceptance`（`string`，必填）：整体验收标准

### 3. `sixteen-lane-autopilot.json`（`unattended-16`）
- **拓扑**：`Trigger(interval=3600000ms) → Planner → HumanApproval(dispatch) → FanOut(limit=16) → 16 × Worker(codex / gpt-6.3-astra / ultra, enforce, worktree) → Join → Gate → SmokeTest → HumanApproval(commit) → Commit → Notifier(completion)`
- **适用场景**：获授权的 16 路受管无人值守研发闭环。使用 `guardrails.maxParallelism: 16` 与 `FanOut.params.limit: 16`（不使用 Schema 外字段），全部 Worker 锁定 `codex / gpt-6.3-astra / { reasoningEffort: "ultra" }`、`pirtenGuard.mode: "enforce"`，三层脱敏与 900s 看门狗全开，审批门禁不可自动跳过。默认仅用于设计与模拟。
- **变量**：
  - `goal`（`string`，必填）：周期研发目标
  - `baselineRef`（`string`，必填）：可达基线引用
  - `acceptance`（`string`，必填）：整体验收标准

### 4. `multi-model-cross-review.json`（`cross-model-review`）
- **拓扑**：`Trigger(manual) → Planner(scope-review) → FanOut(limit=3) → 3 × Reviewer(gemini-4-carbon / claude-opus-5-5 / DeepSeek-V4-Pro, 只读, non-pirten) → Join → HumanApproval(continue) → Notifier(completion | handoff)`
- **适用场景**：对同一基线进行多模型交叉只读审查。零可写 `Worker` 节点，保留不同模型的证据与分歧，通过人工裁决门给出通过或驳回分支通知。
- **变量**：
  - `targetSummary`（`string`，必填）：审查对象摘要
  - `baselineRef`（`string`，必填）：对比基线引用
  - `focus`（`string`，必填）：审查关注重点

## 契约与校验要点

1. **合法提交契约**：`Commit.params` 固定要求 `localOnly: true` 与 `authorization: "explicit"`，路径清单必须非空且仅含仓库相对路径。
2. **UTF-8 与无重复键**：所有 JSON 文件以无 BOM 的严格 UTF-8 编码保存，解析前检查不存在重复对象键。
3. **Schema 严格校验**：对照 `templates/workflow-blueprint.schema.json` 核验所有 `$ref`、`required`、`additionalProperties: false`、类型、枚举、数值范围、`if/then/else`、`oneOf` 与 `allOf`。
4. **图与写集语义**：
   - 恰好一个无入边 `Trigger`，所有节点从触发器可达；
   - 拓扑排序无环，`FanOut` 与 `Join` 双向引用且 `FanOut.params.limit <= guardrails.maxParallelism`；
   - 并行 `Worker` 的 `writeScope` 两两零交集（无相等或父子路径重叠）；
   - `Reviewer` 的 `reviewOf` 引用均存在且位于上游，只读审查节点 `writeScope` 为空；
   - 模板 `id`、`name` 与顺序与 `orchestrator/spec/templates-catalog.ts` 的 `BUILTIN_TEMPLATES` 完全一致。
5. **本地一键内存校验**：可在仓库根目录使用 `node --input-type=module` 读取 `templates/workflow-blueprint.schema.json`、`orchestrator/spec/templates-catalog.ts` 及本目录下 4 份 JSON，一次性执行 UTF-8/重复键解析、Schema 递归校验、DAG/FanOut/Join/写集互斥检查与目录对齐核验（不生成额外临时文件）。
