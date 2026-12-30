# 自主编排与三层脱敏：从试运行到无人值守

**决策：** Neon 接收目标与边界；一个非 Pirten 的 Autonomous Supervisor 独占登记、派发、接力和集成；每路 Codex 只做一个可独立验收的工程闭环。正常路径不需要 Neon 盯盘。只有在授权、计量、历史连续性和三层防护都可证明时才能无人值守；工程回归可以自纠，策略、传输或证据故障必须停派。

**交付边界：** 本文是升级设计。配套 `templates/supervisor-subagent-prompt.md` 作为父任务的 `task`，`templates/autopilot-state.schema.json` 定义运行时 `.pirten-autopilot/state.json`。控制面、Hook、代理、看门狗及新命令均待实施；不能据此声称已安装、已接通上游或保证通过率。下文路径以仓库根为基准，任务卡中标为新增的路径仅是写入契约。

## 1. 当前基线与准入差异

依据 `README.md`、`docs/neon-codex-pirten-architecture.md`、`templates/codex-agents-pirten.md`、`templates/gemini-rule-snippet.md` 和 `templates/neon-skill/codex-pirten-orchestrator/SKILL.md`。当前由 Neon 独占登记与人工复核。上线前须由项目所有者明确启用替代策略，把可自动验证的准入、五节复核和停止确认委托给唯一 Supervisor；原规则仍要求 Neon 确认的场合保留该门，不能靠子提示覆盖。

| 已有实现（以下相对 `tools/pirten-guard/`） | 实测或代码约束 | 升级切入点 |
| --- | --- | --- |
| `cli.mjs` | 只读，四个子命令；每文件最多 1 MiB，严格 UTF-8、拒重复键；退出 0 仅表示本地 PASS，1 是限制结论，2 是无效输入 | 保留原接口，新增独立入口，控制面不能把任意快照直接喂给旧 CLI |
| `lib/documents.mjs` | `fixtures/config.toml` 窗口 272000，阈值 250000 通过；仅改阈值为 1000000 会报 `COMPACTION_RISK`。现有地址仅接受两个指定直连域名 | 增设精确阈值策略与独立本地路由证明；禁止放宽为任意大值或任意本地地址 |
| `lib/session.mjs`、`lib/policy.mjs` | `fixtures/session.json` 在 8 次助手回复、7 次工具调用下，1 个有效用户轮次为 `NEED_SECOND_TURN`，2 个为 PASS；75 和 85 次调用均为 `HANDOFF_NOW / warn`，100 次为 `rotate_required` | 分离退役决策、计分、交接阶段，三项计量独立判定 |
| `lib/tasks.mjs` | `check-dispatch` 只接收 `prompt,scope` 与登记数组。规范化指纹、字符二元组相似度 ≥0.75、相同或父子路径均检查；关闭项仍查重 | 保留原规则，增加文件身份校验、原子占位、实际写入审计和跨周期历史索引 |

## 2. 三层职责与模型选择

```mermaid
flowchart TB
    U["用户 / 轻量 Neon：目标、授权、验收"] --> S["非 Pirten Supervisor：唯一决策者"]
    S --> P["第 2 层：仓库与派发前扫描、占位"]
    P --> W["1～16 路 Codex CLI：gpt-6.3-astra / ultra"]
    W --> H["第 1 层：PreToolUse + 工具沙箱"]
    H --> F["独占文件与隔离单测"]
    F --> W
    W --> L["第 3 层：本地发前检查 HTTP / WebSocket"]
    L --> R["Pirten Responses"]
    W -->|完成、预算或故障事件| S
    D["低频看门狗：仅异常恢复"] --> S
    S <--> J["本地快照、意图日志、互斥锁"]
    S --> G["串行构建 → 本地冒烟 → 授权的本地提交"]
    G --> U
```

下表是依据现有角色分工的选型顺序，不是性能排名。相同脱敏回放必须覆盖重复回调、重启、读写冲突、85% 交接、一次失败停派；错误派发和漏停均须为零，再比较成本和时延。

| 实例 / 模型 | 建议职责 | 取舍 |
| --- | --- | --- |
| `antigravity / gemini-pro-orchestrator-neon` | 首选 Supervisor | 与现有 Neon 委托链衔接；先验证子线程跨提供商派发、计划任务绑定和完成唤醒 |
| `antigravity / gemini-pro-orchestrator` | 第一备选 | 可沿用编排契约，需独立验收授权继承与故障恢复 |
| `antigravity / gemini-4-neon` | 第二备选 | 现有文档使用该入口，迁移时可回放老流程；角色必须与父线程分离 |
| `antigravity / gemini-4-carbon`、`gemini-helium` | 候选摘要与分类模型 | 未通过完整演练前不授予派发权；不额外引入常驻代理 |
| `antigravity / claude-opus-5-5`、`claude-sonnet-5-5` | 复杂故障复核备选 | 单独验证工具调用、结构化输出及预算；仅在新周期显式选择 |
| `acpRegistry_dsh / DeepSeek-V4-Pro`、`DeepSeek-V41-Flash` | 独立提供商备选 | 先确认数据边界、跨提供商委派和可用性；不自动降级 |
| `codex / gpt-6.3-astra`、`gpt-6.2-sol` | 本方案仅前者以 `reasoningEffort: "ultra"` 执行 | 即使目录还列出 low、medium、high、xhigh、max 也不替换。Pirten 监控会产生大量短会话或长历史，消耗执行预算，且不能接触登录态、担任自身审计者或递归委派 |

父线程和 Supervisor 各自在本线程首次 `delegate_task` 前调用一次 `orchestrator_capabilities`，仅在出错或明确更换提供商后重新发现。核对实例、模型、选项、跨提供商能力、增量读取、取消、调度和权限上限。父任务显式授权 Supervisor 再委派一层；Worker 禁止委派。模型目录不证明实际路由。Supervisor 要有非 Pirten 路由证明，Worker 要有 Codex CLI → Pirten 的证据。T3 自动标题单独切到非 Codex 或关闭；`t3_thread_update` 仅可 `rename` 安全标题，不负责设置标题模型。

## 3. 一个事件源驱动工作，一个看门狗处理失联

### 3.1 正常路径

1. 持锁检查周期、`revision`、`fence`、可用槽位和范围；对最终派发正文运行预检。落盘 `INTENT`，内含唯一 `clientRequestId`、任务指纹、写集摘要、动作类型和截止时间，释放短锁。每个外部动作执行前由唯一执行器复查租约和熔断状态。
2. 调一次 `delegate_task`，用 `mode: "async"`、`role: "implementation"` 和固定目标，记录 `taskId → childThreadId → runId → sessionRef`。尚未返回的标识保留 null；启动确认前不推断会话连续。每次调用后按 `next` 处理；若要求结束本轮则立即交回调度器，未发项保持占位。**没有运行时轮询**：不用 `task_status`、`sleep`、定时读取线程或看守循环。
3. T3 完成通知，或本地可信执行器推送的预算、写集、阻断事件才唤醒处理。T3 完成回调不能替代逐次预算检查；没有实时推送时必须在 Worker 本地逐次强制执行并以完成事件报告，否则不启动。每次只消费未确认事件；同一会话顺序处理，重复事件无副作用。审批请求保持人工路径，不能代答。
4. 回调对应的运行已终止且无未结任务才验收。一个任务可有多次续发，一条线程不代表一个底层会话。旧事件仅补历史，不能覆盖更新的终态或解除熔断。

### 3.2 异常恢复

仅在用户授权调度且已验证能绑定 Supervisor 时创建一次。建议配置（`prompt` 必须替换成下方模板中的恢复指令）：

```json
{
  "clientRequestId": "mock-placeholder",
  "schedule": { "type": "interval", "everyMs": 900000 },
  "bindToCurrentThread": true,
  "freshSession": false,
  "sendMode": "queue",
  "enabled": true,
  "prompt": "mock-placeholder"
}
```

`interval` 下限 60000 ms，建议 15 分钟；可改用 `once` 对一次明确截止时间唤醒、`fixed_time` 做低频恢复或已验证来源的 `webhook` 通知。外部载荷只能提供事件标识。`queue` 避免 `auto` 插入正在执行的回合；绑定线程本身卡死时队列不能保证及时执行，必须由本地到期租约撤销写入、派发和发前许可，重启再核实。

- 启动或人工恢复时按项目使用 `list_scheduled_tasks` 核对唯一映射、绑定线程和启用状态；定时回调直接读快照，不再查找自己。平时只看本地期限与异常标记，健康即退出。仅在重启、孤立意图、缺失回调超过期限或一次性超时事件时，按 `cycleId + laneId + attemptId + deadline` 去重，执行**一次有界对账**；不得每个定时点读活跃线程。
- `t3_thread_list({includeSubagents:true})` 按 `nextCursor` 翻页，检查项目、父子关系、未结工作；未知派发按原 `clientRequestId` 定位。查不到可能仍在途，绝不重发。读取最终结果可能标记送达，先记 `pendingRead`。在安全投影边界内分别对 `messages` 和 `activity` 从各自 `afterPosition: -1` 或已提交游标起读，`limit:100`，按 `nextPosition` 前进；只在完整页持久化后推进。`itemId` 去重，关联 `messageId/runId`，状态更新按版本归并；跨视图同一消息只计一次。截断仅由可信本地适配器用 `itemId/textOffset` 补齐，绝不让原始活动进入提示。翻页不前进、截断未解、来源不清或不安全时停派。`recentRuns` 不能证明全历史。
- 已终止且证据完整：把缺失事件按原事件键补入一次。已确认仍在运行且未到期：等待正常回调。超时、结果未知、迁移或存在多个映射：冻结，按风险取消已知在途任务。服务端重启只恢复已证实的工作；**已发生的传输、派发或续发故障，即使随后找回映射也不自动恢复**。
- 终态或熔断先在本地禁止调度，再 `schedule_task({scheduledTaskId,enabled:false})`；暂停未确认记 `pausePending:true` 并上报，已排队事件无权再派发。`delete_scheduled_task` 仅用于已核准的退役清理。

## 4. 控制面、事务与交接

```mermaid
stateDiagram-v2
    [*] --> IDLE
    IDLE --> PLANNING
    PLANNING --> READY_TO_DISPATCH: 准入通过并占位
    READY_TO_DISPATCH --> EXECUTING_LANES: 首个派发意图
    EXECUTING_LANES --> HANDOFF_RELAY: 预警收尾或强制交接
    HANDOFF_RELAY --> READY_TO_DISPATCH: 停旧且差量重新准入
    HANDOFF_RELAY --> EXECUTING_LANES: 无差量，归并其他结果
    EXECUTING_LANES --> SERIAL_CHECK_GATE: 全部工程退役
    SERIAL_CHECK_GATE --> SUPERVISOR_SMOKE: 构建及回归通过
    SUPERVISOR_SMOKE --> LOCAL_COMMIT: 冒烟通过
    SERIAL_CHECK_GATE --> PLANNING: 可修复且未满两轮
    SUPERVISOR_SMOKE --> PLANNING: 可复现的工程回归
    LOCAL_COMMIT --> CYCLE_DONE: 本地提交或按授权跳过
    PLANNING --> CIRCUIT_OPEN: 准入证据异常
    READY_TO_DISPATCH --> CIRCUIT_OPEN: 占位失效
    EXECUTING_LANES --> CIRCUIT_OPEN: 任一硬故障
    HANDOFF_RELAY --> CIRCUIT_OPEN: 连续性或证据缺失
    SERIAL_CHECK_GATE --> CIRCUIT_OPEN: 修复耗尽
    SUPERVISOR_SMOKE --> CIRCUIT_OPEN: 环境或策略故障
    LOCAL_COMMIT --> CIRCUIT_OPEN: 基线漂移或结果未知
    CIRCUIT_OPEN --> [*]
    CYCLE_DONE --> [*]
```

### 4.1 单写者和崩溃一致性

`.pirten-autopilot/` 是未来运行目录，仅本地控制服务可写，排除在 Worker 范围、提交和提示之外。用项目级系统互斥锁和单调递增的 `lease.fence` 阻止双写。进程休眠或重启不能单凭过期时间抢锁；须确认旧执行器失效，并让工具沙箱与提交执行器拒绝旧代号。没有可靠隔离就不并行。

1. 在短锁内校验旧版本、Schema 和跨记录约束，向只追加的本地事件日志写入去重键、意图或结果、版本与摘要并刷盘。用同目录唯一临时文件写新快照，刷盘后原子替换 `state.json`，平台支持时同步父目录。不得先删旧文件。失败则关闭外部动作；重启校验日志序号与摘要，只重放本地归并，不重放外部动作。
2. 不跨网络持有短锁。`eventLog.pendingEffects` 表示外部结果未确认；回执必须匹配请求号、持有者与版本。意图已刷盘却无回执时先对账；无法证明提交是否发生时比对本地基线、目标树和提交证据，不能自动再提交。禁止以空状态覆盖损坏快照。
3. `lanes` 最多 16 个逻辑槽，每路 `attempts` 按时间追加，`predecessorId` 指向上次已停止的尝试；`deliveries` 保留同会话续发。拒绝重复 ID、环、重复指纹、错误的 `currentAttemptId`、未交接即换棒或无效的运行映射。上线前执行 Draft 2020-12 校验，启用日期格式断言。Schema 不能验证上一个版本、路径实体或跨字段求和，归并器必须补查。达到数组容量或周期截止时间就停止，不丢弃历史。
4. `PLANNING` 时确定 1～16 路，受实际能力、隔离和工程量约束。锁内逐路预检，前一占位立即可见；已有未结路继续持锁。`READY_TO_DISPATCH` 要求三层均验证、真实路由成立、计量可用、调度已授权绑定。`HANDOFF_RELAY` 是汇总状态，先处理故障和到期路，其他路只归并事件，不重发。任意阶段均可故障终止。

### 4.2 预算先于完成率

| 最早触发条件（上游调用 / 助手轮次 / 累计输入任一） | 本地阶段与动作 |
| --- | --- |
| 70 / 70 / 175000 或下一步可能耗尽收尾余量 | 维护可编译或可定位的安全检查点，预留交接成本 |
| 75 / 75 / 187500 或 `X-Pirten-Handoff-Status: warn` | `WARN_75`：冻结扩展和续发，仅做预算内收尾、验证与五节交接，可提前退场 |
| 85 / 85 / 212500 | `RELAY_85`：强制换棒，停旧路，控制面用已保存摘要完成交接；不再要求旧 Worker 追加一次模型调用 |
| 100 / 100 / 250000 或 `rotate_required` | `HARD_STOP`：禁止任何旧会话调用，只能使用已有证据。超过硬限记录违规并熔断 |
| 任一计量或上下文余量未知、预计压缩、发生历史变化 | 缺测标 `UNKNOWN`，不估填；风险前提前停止，已经压缩、换模或无法验证则熔断 |

这里的“85 步”不是工具调用数。只接收可信的计量整数与枚举，独立取最高风险，低级别事件不降级。按下一次动作的成本上界和交接余量判断是否提前离场。`model_auto_compact_token_limit = 1000000` 是指定配置值，不是实际窗口或关闭开关。另查有效上下文、客户端阈值、回合末和服务端压缩策略；按最早风险点退出。禁止 `/compact`、中途换模、清空、折叠或撤回改写消息、工具参数与回复。顶层 `approvals_reviewer = "user"`、`wire_api = "responses"`、`supports_websockets = true` 必须从脱敏投影与实际运行证据双重验证。

### 4.3 退役、接力与统计

- 复核根因、相对路径、命令、结果、纠偏与未覆盖项。一次委派即使包含两条 `user` 角色消息，也要按来源去重：环境注入和代理消息不当作真人。**首轮工程已闭环、有效活动 ≥15 且无遗留即退役**，绝不向旧线程堆新题。真实有效用户轮次不足 2 时保留 `NEED_SECOND_TURN`，不能记通过；已知轮次不足与来源不可验证是不同情形，后者熔断。若项目要求每路必须满足两次真实参与，准入时无法满足就留给 Neon。
- 只有活动不足或确有未解问题，并且有具体工程复核价值，才可在原线程已完成、可写、无待办、预算正常时调用 `t3_thread_send`，使用新请求号、原 `childThreadId`、`mode:"auto", freshContext:false`。核对 `delivery`、新 `taskId/runId` 和底层会话。不能用“继续”、重复绿测、自动提醒或虚构用户凑数。无实质复核则如实结束，已退役路不得再续。
- 依据 `templates/HANDOFF.template.md`，每次尝试独占一个 `HANDOFF.md`，依次填写任务目标与范围、当前状态与已完成工作、验证结果与复现步骤、风险阻塞与剩余预算、下一步与接手指令，标题原样保留。中间检查点交给控制面保管；`audit-handoff` 通过后复核内容、基线和停止证据。`task_cancel({taskId})` 仅针对当前映射，`cancel_requested` 不是停止证明。没有已终止事件或可信终态，继续冻结；不直接中断子线程。
- 确认停旧、审计通过且基线可达才将旧登记转为 `handed_off`，原子接管范围。从第五节提取独立剩余差量，重新查重、占位，在干净的 `gpt-6.3-astra / ultra` 会话开始，独立计量，不复制历史。重复原题、差量不够独立或交接不全均不得派发。没有剩余则结束该路；短活交非 Pirten 侧。
- 审计优先级：`BLOCK_VIOLATION` → `HANDOFF_NOW` → `NEED_SECOND_TURN` → `PASS`。按独立底层会话去重，`started = running + terminated`；中断、轮换、未达标和证据不足全部计入终止分母。`passRate = passed / terminated`，零分母为 null。仅完整工程证据、有效用户 ≥2、助手回复与真实工具调用合计 ≥15、会话审计 PASS 且无违规才计通过。工具返回、流片和重复活动不计。目标 ≥95% 且零硬违规；`CYCLE_DONE` 仅表示工程完成。

### 4.4 串行门禁与熔断矩阵

`shared` 需要能按进程归属写入；否则用从父提交创建的 `worktree`，未提交更改不随行，合并前核对基线与显式文件。没有可验证的 Git 基线只能串行，未满足提交条件不得提交。每路结束和每次集成前，用基线快照与实际写入事件核对新增、修改、删除、重命名两端、已暂存、未跟踪及生成物。预先存在的用户改动单独保留，无法归属就停止；最终差异无法发现“写后复原”，必须有写入时约束。

全部工程退役、无未结动作后，取得项目级独占门，从 `CHECK` 到 `SMOKE` 再到 `COMMIT` 不允许其他路修改。只跑预定构建、全套回归、数据一致性验证；非 Pirten Supervisor 调用隔离本地执行器完成带登录态冒烟，只接收断言和分类，不读取登录材料。绑定同一 `checkedTree`；任何漂移使证据失效。已授权才按显式写集暂存和本地 `git commit`，核验提交树及范围；无授权或无变更记录 `SKIPPED`。不推送，不动无关暂存内容。停用看门狗、清空待确认动作后完成。

| 级别与触发 | 决策 | 退出条件 |
| --- | --- | --- |
| 工程反馈：确定的断言、编译或功能失败 | 健康 Worker 在本次执行内定位、自纠、复验。集成失败释放门禁，`cycle.fixRounds` 先加一再回规划，废弃旧门禁结果 | 同一周期最多两轮集成 Fix；只派独立新缺陷，不能复活退役会话。第二轮后仍失败则 `FIX_LIMIT` 熔断 |
| 预算交接 | 冻结对应路，按阶段处理；写集保持占用 | 只在完整交接后接力，不能以交接冲销故障 |
| 单次 403（区域或策略）、400（压缩、限额或数据边界）、其他传输、派发或续发失败 | 全局 `CIRCUIT_OPEN`，暂停计划，锁定占位，不重试、不改路由、不改写重发 | 保留状态码类别，人工核实；不根据状态码猜具体原因 |
| 越界写、历史变化、配置或路由漂移、本地拒绝、三层失效 | 全局停派、撤销执行许可、隔离变更，不自动回滚 | 只报类别和已核验影响范围，人工处置 |
| 证据、计量、调度、权限或锁缺失，卡死超时，冒烟环境不可信 | 关闭提交与续发，冻结未知映射，已知在途路发一次取消 | 不以测试失败名义消耗 Fix，等终态证据和人工复核 |

全局熔断在同一事务内写原因、时间、影响路和 `manualResetRequired:true`，先禁派，再暂停调度、取消已知未结任务。暂停或取消失败保持熔断并上报。仅人工审核后开启**新周期**，保留历史登记与事故统计。

## 5. 三层子代理脱敏防线

### 第 1 层：工具执行前拒绝

未来由 `tools/pirten-guard/hooks/pre-tool-guard.mjs` 实现。安装时将审核过的只读副本与固定 Node 解释器绑定，合并到 `~/.codex/hooks.json` 的单一匹配组，避免重复执行。以下 `command` 值代表部署器填入的带引号绝对命令，不能原样启用。确认所装 CLI 已加载、信任且覆盖实际工具；并行的其他 Hook 也必须逐一核验。

```json
{
  "hooks": {
    "PreToolUse": [{
      "matcher": ".*",
      "hooks": [{ "type": "command", "command": "mock-placeholder", "timeout": 3 }]
    }]
  }
}
```

**同步协议。** stdin 仅一份有大小上限的 UTF-8 JSON。校验 `hook_event_name=PreToolUse`、`session_id`、`turn_id`、`tool_use_id`、`cwd`、`tool_name`、`tool_input`。`Bash`、`apply_patch` 读取 `tool_input.command`，其他已注册工具按各自结构解析。忽略会话记录路径，绝不打开。放行时退出 0、stdout 为空，保留原审批链。拒绝时退出 0、stdout 只输出：

```json
{
  "hookSpecificOutput": {
    "hookEventName": "PreToolUse",
    "permissionDecision": "deny",
    "permissionDecisionReason": "边界校验未通过"
  }
}
```

备用拒绝契约是退出 2，仅 stderr 输出固定类别；二者择一。不得返回 `updatedInput`、批准审批、回显参数或写原始日志。解析失败显式拒绝。不能假设进程缺失、崩溃、超时或未知工具一定被 CLI 阻断；外层执行沙箱必须在没有有效授权时禁止文件访问、子进程与网络，启动拒绝探针失败则停派。

**先判禁区，再按白名单授权。**

1. 策略由 Supervisor 固定版本，按会话绑定仓库根、只读清单、独占写集、允许的工具及参数形状。对路径做 NFKC、大小写与分隔符统一，拒绝上跳、盘符、网络路径、数据流、尾点、设备名、别名和重解析点。核实最终实体、父目录、硬链接和打开时身份，不能依靠字符串前缀。补丁逐项解析创建、删除、移动两端。拒绝访问认证文件、用户配置、环境文件、浏览器资料、历史、原始日志和控制面。
2. 按目标 shell 语法树识别实际操作与参数，只接受固定的只读查询、授权补丁及隔离测试入口。禁止枚举或插值输出环境、打印认证头或会话数据、请求跟踪、任意脚本求值、未知命令包装、动态重定向与无法解析的组合操作。检查结构化文件工具、MCP 参数和补丁正文，不能只匹配命令名。普通文档提及“环境变量”不等于读取操作。测试代码本身仍在无登录态、无敏感挂载的隔离环境执行。
3. `UserPromptSubmit` 可作附加输入检查，`PostToolUse` 只能复核已发生的结果，`PermissionRequest` 不代用户批准，`Stop` 不强制追加回合。风险仅产生类别和事件号，触发全局停派。

**WebSocket 影响验证。** 第一层只消费工具事件，不持有网络句柄，不改写工具调用、不改端点或帧。用本地双端模拟器固定同一安全调用，分别启用和禁用 Hook，比对协商、应用消息字节、顺序、回执和连接复用；拒绝样本必须零工具副作用，允许正常生成拒绝反馈。记录额外时延。可验证的是放行路径协议零改写，不承诺零耗时，也不能用此证明第三层透明或实机链路已通。

### 第 2 层：仓库消特征与派发前扫描

- 明确可公开的源码、测试、文档、夹具、生成物清单。测试只用 `mock-placeholder` 或注入的分类结果；用断言验证类别、拒绝与不回显。禁止复制实际数据、仿真认证格式或把风险内容拼装进命令。必须处理敏感识别规则或非公开材料的工作由非 Pirten 本地侧承担。只清理未来输入，不修改已发送记录。
- 在非 Pirten 侧用 `scan(text)`、`scanValue(value)` 扫描允许的材料、最终任务、标题、路径、验收参数、交接、续发、登记投影与变更摘要。接口只返回类别，无匹配位置；未知内容、超限、不可读材料或风险命中均停止。对实际派发载荷计算摘要，发前重新核对，防止扫描后变更。
- 对最终 `{prompt,scope}` 和其他任务登记调用 `check-dispatch`；登记项仅投影 `status, scope, taskHash` 及可选的安全 `prompt`。`reserved/active/frozen` 保留占位，`closed/handed_off` 不释放历史指纹。仅存摘要不能做近似查重，须由受信本地索引补足语义与同义题复核；不确定不派。`audit-session` 仅排除自身登记。`lib/tasks.mjs` 当前上限为正文 16000 字符、100 个范围、5000 条历史，达到容量应停派或使用已验收的完整分片索引，不准截断。
- 固定预检、占位、发起的顺序。扫描和对账覆盖首次派发、跟进与接力；风险命中不能靠换句式或降低检测范围重发。

### 第 3 层：本地发前边界与历史一致性

规划在 `tools/pirten-guard/proxy/` 实现。拓扑为 `127.0.0.1:<port>/v1` → `https://api.pirten.com/v1`，端口由已批准的本地服务绑定；只允许指定进程接入、固定上游与证书验证，拒绝外部监听、任意转发、重定向及故障后直连。用受管传输组件处理必要的身份信息，扫描器、Worker、事件日志不接收认证头。`audit-config` 保留直连规则，另验实际回环地址、端口、进程身份、上游和双通道能力的对应关系；不得伪造直连投影放行。

| 模式 | 首次发送前 | 适用与切换 |
| --- | --- | --- |
| `block-locally`（默认） | 命中或无法证明范围即本地拒绝，风险请求的应用数据零上送；安全载荷原样发送 | 无替换授权、只有分类结果、不能同步历史时唯一选择 |
| `deterministic-redact`（可选） | 仅经单独批准、可安全整字段替换的新增文本映射为 `mock-placeholder`，复扫并验证结构。真实敏感风险、语义关键字段或不确定性仍阻断 | 必须先在本地回放证明幂等和历史一致。仅在新会话选定并固定策略版本；失效时停派，新周期可恢复默认，禁止在旧会话切换 |

**双通道共同入口。** HTTP 仅接收 `POST /v1/responses`，先有界缓冲完整请求，再按 UTF-8 及无重复键的 JSON 解析；放行后按实际长度发送，返回的流式事件原样转送。WebSocket 仅允许同一路径升级，对每条 `response.create` 应用消息限长、排序、重组分片后再判定，未判定不转发任何数据片。控制帧由连接层处理，禁止未验证的压缩、二进制数据、并发复用和未知事件。每路独立连接与历史账本；禁止把分片逐段送出再检查。上游响应原样传递，仅提取允许的状态、回执与用量投影。两通道都要有超时、背压、缓冲上限、禁自动重试及断连熔断。拒绝时只返回固定本地分类；不伪造上游响应或自动回退。

**先证明新增，再扫描。**

1. 绑定 `cycleId/laneId/attemptId/sessionRef` 与策略摘要，单会话仅允许一个在途请求。只接受可确认的空白新会话，或与最后确认回执一致的恢复。全量请求逐项核对已确认前缀的原始字节摘要、顺序、类型、标识及回执关联；已确认的模型输出只作不透明一致性核验。增量请求验证 `previous_response_id` 与最后确认链一致，只接受追加项。不能证明续接、重复项、乱序或截断均本地阻断，不自行拼接历史。
2. 内容扫描白名单只有新增 `user` 的字符串或 `input_text.text` 和新增 `function_call_output.output` 中已识别的文本。纯字符串 `input` 仅在已证实等价于新增用户输入时接受。校验工具结果与待完成调用一一对应。未知附件、类型或未经核准的可变字段一律阻断。`assistant`、`function_call`（含参数）、`reasoning`（含密文）以及既有消息、角色、顺序和数组结构全部按原字节透传，不做内容扫描、解密、重新编码或日志记录。
3. 使用保留字节位置的解析器，只在首次发送前替换批准的**整个文本值**，保留其他原始片段，禁止对整包重新序列化。分类接口不足以支持局部替换。固定版本的映射满足 `R(R(x)) = R(x)`，占位本身不变；如果整字段替换影响命令、事实或结构，直接拒绝。二次检查所有不可变片段与数组边界，任何差异不发送。
4. **幂等不等于历史一致。** 首次发送前，客户端必须能将净化后的字节作为唯一待发版本并用于后续重放；纯透明代理若无法保证这一点，只能使用阻断模式。以不可逆摘要和序号记录待发意图，确认回执后推进前缀。后续完整历史必须已经逐字节一致，绝不再对已发送前缀做替换。无法验证模型输出回放格式、断线未确认、重启丢失账本或策略漂移时冻结，不缓存或恢复原始正文。字节一致指应用层 JSON 片段，不是传输帧头或连接级封装。

**本地验收门。** 用回环模拟器和分类桩比较连续三轮：用户输入、工具结果、前缀重放加新输入；HTTP 与 WebSocket 分别测试普通、跨分片、转义和多字节字符。验证不可变片段逐字节相同、二次映射不变、无原文日志。重复键、次序变化、前缀单字节变化、缺回执、未知事件、超限、断线和 400/403 均须停派，断言风险载荷首次转发次数为零、已到上游的失败请求重试次数为零。仅这些离线测试通过仍不能证明生产路由。

## 6. 下一阶段实施卡与验收

以下每个文件名都相对 `tools/pirten-guard/`，命令从仓库根运行。每行两列合起来是该卡**完整独占写集**，括号中为既有文件；其他均为计划新增。单测不得写共享产物。先冻结函数接口和分类枚举，再按卡并行，最后由 Supervisor 独占集成。每卡委派时附上明确故障、依赖投影和验收命令；不能把模板或演示数据当作真实准入。

| 卡 | 独占实现文件 | 独占测试文件 | 目标及验收命令 |
| --- | --- | --- | --- |
| A | `lib/documents.mjs`（已有） | `test/documents.test.mjs`（已有） | `auditConfig` 精确兼容 1000000，保留低阈值、无效窗口、非指定大值拒绝；独立验证路由投影。`node --test tools/pirten-guard/test/documents.test.mjs` |
| B | `lib/session.mjs`、`lib/policy.mjs`（已有） | `test/session.test.mjs`（已有） | 新增 `assessLifecycle`，分离首轮退役、计分与预算；覆盖 74/75/84/85/100、令牌边界和缺测，保留原审计优先级。`node --test tools/pirten-guard/test/session.test.mjs` |
| C | `autopilot.mjs`、`lib/state-store.mjs`、`lib/reducer.mjs` | `test/autopilot.test.mjs` | 新入口 `node tools/pirten-guard/autopilot.mjs --help`；实现快照校验、原子归并、事务意图、互斥、两轮上限与熔断，测试崩溃重放。`node --test tools/pirten-guard/test/autopilot.test.mjs` |
| D | `audit-writes.mjs`、`lib/write-scope.mjs` | `test/write-scope.test.mjs` | 新命令 `node tools/pirten-guard/audit-writes.mjs --help`；审计基线与写入事件，覆盖父子路径、别名、删除、移动与归属缺失。`node --test tools/pirten-guard/test/write-scope.test.mjs` |
| E | `hooks/pre-tool-guard.mjs`、`hooks/tool-policy.mjs` | `test/pre-tool-guard.test.mjs` | 实现同步工具协议，覆盖允许、拒绝、异常、路径与结构化工具，验证放行路径无网络改写。`node --test tools/pirten-guard/test/pre-tool-guard.test.mjs` |
| F | `lib/preflight.mjs`、`lib/reservations.mjs` | `test/preflight.test.mjs` | 复用分类接口与 `checkDispatch`，覆盖最终载荷摘要、并发占位、冻结登记与近似查重不可用。`node --test tools/pirten-guard/test/preflight.test.mjs` |
| G | `proxy/policy.mjs`、`proxy/history.mjs` | `test/proxy-history.test.mjs` | 实现纯函数 `inspectEnvelope` 和确认账本，注入分类桩；覆盖三轮字节一致、幂等、未知前缀拒绝。`node --test tools/pirten-guard/test/proxy-history.test.mjs` |
| H | `proxy/server.mjs`、`proxy/http.mjs`、`proxy/websocket.mjs` | `test/proxy-transport.test.mjs` | 仅本地模拟双端，注入判定器，验证分片、背压、未决零发送、超限和断连无重试。`node --test tools/pirten-guard/test/proxy-transport.test.mjs` |
| I | `lib/t3-events.mjs`、`lib/watchdog.mjs` | `test/t3-events.test.mjs` | 用模拟 T3 事件测试双游标、回调去重、失联一次对账、暂停与取消未确认，健康唤醒零查询。`node --test tools/pirten-guard/test/t3-events.test.mjs` |
| J | `lib/serial-gate.mjs`、`lib/integration-evidence.mjs` | `test/serial-gate.test.mjs` | 注入模拟冒烟和提交器，覆盖锁竞争、目标树漂移、无授权跳过及失败后证据作废。`node --test tools/pirten-guard/test/serial-gate.test.mjs` |

**并行接口。** A、B 保留原导出，B 不改已有 `limits`、`warningRatio` 的语义。C 独占装配，消费 I 的规范化事件、F 的占位结果、D 的范围结论及 J 的门禁证据；G 接收字节和历史摘要，返回拒绝或已核准字节与待确认摘要，H 注入 G，E 独立。接口先用内存桩测试，不跨卡改入口、共享夹具、依赖锁或原 CLI。实机部署、登录态冒烟、敏感识别规则与真实路由验收只由非 Pirten 侧办理。

**放量顺序。** 先串行执行 `node --test "tools/pirten-guard/test/*.test.mjs"`；原 44 项不得回退，新用例必须实际被发现。再用本地模拟事件回放 1、4、16 路和重启乱序场景，检查任务卡写集两两无交集、零重复派发、零漏停、同一时刻最多一个集成门。通过后从单路阻断模式开始，验证实际 Hook、预算、历史与暂停回执，再按授权扩容。故障时冻结，不在存量会话上切模式。确定性替换单独验收。

协议对照：OpenAI 官方《Hooks》的 PreToolUse 和信任机制、《Configuration Reference》的自动压缩阈值、《WebSocket Mode》的增量输入，以及当前 T3 工具声明。本文的阶段阈值、分数、路由限制与默认阻断属于本项目策略。
