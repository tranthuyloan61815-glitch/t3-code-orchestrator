---
name: codex-pirten-orchestrator
description: Neon 在 T3 Code 中准备委派、续发、审查或轮换 Pirten Codex CLI 工程任务时使用。先检查配置、独占范围和脱敏证据，再监督原会话复验与交接。短问答由 Neon 自办。
---

# Neon 的派发与收尾程序

以可信工具包根目录为工作目录，执行 `node tools/pirten-guard/cli.mjs`。从工具包 README 获取 JSON 字段约定，参照 `docs/neon-codex-pirten-architecture.md` 核对计量。没有工具包、使用量来源、用户参与条件或权限就停止派发。只接受预先脱敏的白名单材料，不把活动流、用户隐私、私有代码或认证信息传给 CLI。工具只读，Neon 独占登记表写入权。

## 首次准入

1. 保留短问答、查一行、微调、**含密钥正则或合成假密钥夹具的安全测试任务**（易触发 Pirten 上游 `400` 密钥风控拦截并污染会话）、**带登录态本地冒烟**，以及无法完成扎实工程闭环（≥15 次助手回复与工具调用）的工作。确认 T3 自动标题模型已切离 Codex。不得为凑数拆分、诱导对话或重复验证。
2. 首次委派前调用 `orchestrator_capabilities`，以返回的目标实例、模型与选项为准。默认选 `codex / gpt-6.3-astra / reasoningEffort: ultra`；独立新任务可预选 `gpt-6.2-sol`，不可用就报告，不擅自替换。确认 Codex CLI 经 Pirten（`https://api.pirten.com/v1` 或 `https://free.pirten.com/v1`）的 `/v1/responses`，顶层含 `approvals_reviewer = "user"` 与 `model_auto_compact_token_limit = 1000000` 防自动压缩兜底，且具备计量与会话连续性证据。
3. 对照 `t3_thread_list`（包含子线程及后续页）、历史登记及待派发范围。串行执行 `check-dispatch --task 任务.json --registry 历史.json` → 人工复核同义题、相对路径、共用文件和隐私 → 占位。只允许 PASS，拒绝重复、重叠、证据不全。记录唯一 clientRequestId、任务指纹与范围；不要存原始消息。缺乏可靠互斥就串行。

## 发起与监督

- 调一次 `delegate_task`：`mode: "async"`、`role: "implementation"`、`target: {providerInstanceId: "codex", model: "gpt-6.3-astra", options: {reasoningEffort: "ultra"}}`（须与能力一致）。并发总数不超过账号上限（方案 B 默认 3 队 × [1 队长 + 4 Worker] = 15 ≤ 16）。`task` 必须内嵌 6 条 Pirten 会话质量硬规则、`mock-placeholder` 脱敏要求、独占路径、验收命令与 5 节交接规范。仅当明确委派 Squad Lead 时才授权其再委派一层 ≤4 个 Worker；禁止 Worker 递归委派。
- 保存 taskId、childThreadId、运行映射与占位，遵循返回的 next。运行中由执行端自检，使用已有事件通知，不轮询。派发、自动续接、传输或 `400/403` 任何一次失败或超时即冻结熔断，按原请求号对账，不补发。取消只用 task_cancel 和当前 taskId。
- **单轮达标即退役**：Codex CLI 首轮自带环境 `user` + 任务 `user`，完成工程闭环且有效活动 ≥15 次即退役，绝不往旧线程堆新任务；仅步数不足 15 或存在真实阻塞/遗留项时才续发。
- **75% 预警 / 85% 强制交接**：接近 75%（75 次调用 / 75 助手轮 / 187500 输入或 `warn`）冻结扩展并留可编译状态；接近 85%（85 / 85 / 212500）强制写五节 `HANDOFF.md` 停旧换棒；达到 100 / 100 / 250000 或 `rotate_required` 禁止继续调用。禁止 `/compact`、折叠改写历史、篡改推理密文、误点撤回非「不重复计奖」会话或用 `t3_thread_configure` 改模型。

## 审阅并决定是否续发

1. 在安全范围用 `t3_thread_read` 核对 messages，再用 `view: "activity", afterPosition: -1` 按 nextPosition 读完整活动，按 itemId 去重；核对实际执行模型、会话连续性、文件、根因、测试结果和故障。不能保证原文安全则只使用可信脱敏计量。仅统计真实用户消息；工具返回、流式片段、继承项和代理消息不得充数。服务端调用次数和累计输入必须由可信计量提供。
2. 运行 `audit-session --session 摘要.json --registry 其他任务.json`。排除本次占位自身，保留其他全部记录。BLOCK_VIOLATION 冻结；HANDOFF_NOW 立即交接；NEED_SECOND_TURN 仅说明证据缺口。PASS 仍须检查实际工程结果和用户来源。任何异常禁止自动重试。
3. 仅在有实际补测或修正需求、预算充足、无违规，且原子线程已完成、无待办、可写时，复核脱敏与原范围，再调用 `t3_thread_send`，使用原 childThreadId、唯一新请求号、`mode: "auto", freshContext: false`。示例：“空数组用例已过，请补测首个流分片为空、后续有数据时表头仅一次；失败则修复并复验，汇报实际断言及结果。”记录新 taskId，核实底层会话延续，再按完成事件复审。不得把代理发言当作真实用户对话，不自动循环补轮；没有实质缺口就如实记未达标。

## 交接与计分

按工具包 `templates/HANDOFF.template.md` 填写独占的 HANDOFF.md；到硬限由 Neon 从安全检查点接管。`audit-handoff --handoff HANDOFF.md` 通过且人工复核后，确认旧会话停止，再对独立剩余工作重新准入，防止重派原题。按已终止的独立会话统计，失败及证据不足不剔除；仅证据完整、工程真实闭环、无违规且审计通过才记通过。目标通过率 ≥95%、零硬违规，不承诺外部评级。
