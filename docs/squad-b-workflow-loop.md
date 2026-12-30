# 方案 B：3 队 ×（1 队长 + 4 执行者）= 15 路「规划 → 执行 → 审查」工作流循环

> **适用目标**：在严格遵守 **Pirten 总并发 ≤16**、**单会话 250K / 100 轮预算** 与 **主会话只看精简战报** 的前提下，将 T3 可视化子智能体编排系统（`orchestrator/`）以稳定、可换棒、可闭环的方式推进。

---

## 一、编制与并发上限（总槽位 ≤15 < 16）

| 队伍（Squad） | 编制 | 模型 | 职责 | 写入边界 |
| --- | --- | --- | --- | --- |
| **规划队（Squad-Plan）** | 1 队长 + 4 Worker（共 5 路） | `codex / gpt-6.3-astra / ultra` | 拆解周期目标、冻结 TS 契约/接口、生成零重叠任务卡与验收脚本 | 仅写 `orchestrator/spec/`、`orchestrator/scripts/`、周期规划卡与配置骨架 |
| **执行队（Squad-Exec）** | 1 队长 + 4 Worker（共 5 路） | `codex / gpt-6.3-astra / ultra` | 按冻结契约零交集并行实现源码与单元测试；队长兼做分片联调与局部构建 | 仅写本波授权的 `orchestrator/packages/*` 或 `orchestrator/apps/*` |
| **审查队（Squad-Review）** | 1 队长 + 4 Worker（共 5 路） | `codex / gpt-6.3-astra / ultra` | 4 维度独立审查（契约一致 / 并发边界 / 测试断言 / 安全与写集越界）并执行回归验证 | 默认只读业务源码，仅写 `orchestrator/reviews/cycle-<N>/` 与审查验证记录 |

> **关键设计**：
> - **同一时刻单队运行（5 路）**：用于严格有前后依赖的阶段（如 Cycle 1 的 `M00 契约冻结 → 核心包实现 → 全维度审查`）。
> - **三队流水线并发（15 路）**：当存在多个独立模块时，允许 **Cycle N+1 规划（5）+ Cycle N 执行（5）+ Cycle N-1 审查（5）** 同时推进，峰值正好 **15 路 Codex ≤ 16**，主会话每次只收 **3 张 ≤15 行战报**。
> - **避免 Pirten 空壳调度**：每位队长必须亲手承担本队的契约汇总、集成检查、回归验证或 1 个小模块，确保队长会话本身也是完整的「读改/核验 → 跑测 → 纠偏」工程闭环。

---

## 二、闭环流转图

```mermaid
flowchart LR
    Main["本主会话（总控 / 换棒器）<br/>只收 ≤15 行战报"]
    P["Squad-Plan（1+4=5）<br/>冻结契约与任务卡"]
    E["Squad-Exec（1+4=5）<br/>零交集编码 + 单测"]
    R["Squad-Review（1+4=5）<br/>4 维度审查 + 回归验证"]
    Fix["定向 Fix 小波<br/>（最多 2 轮）"]
    Done["周期封板 / 进入下一周期"]

    Main --> P
    P -->|"SQUAD_DONE (≤15行)"| Main
    Main --> E
    E -->|"SQUAD_DONE (≤15行)"| Main
    Main --> R
    R -->|"REVIEW_PASS"| Done
    R -->|"REVIEW_BLOCKED (≤2轮)"| Fix
    Fix --> R
    R -->|"400/403/越界/超限"| Main
```

---

## 三、每队硬纪律（防撞顶、防冲突、防风控）

1. **主会话前置锁定互斥写集**：主会话在启动队长前必须写死本队总目录与 4 个 Worker 的零交集路径；队长仅获授权再委派 **一层 ≤4 个** `codex / gpt-6.3-astra / ultra` Worker，严禁 Worker 递归委派或队长自建下一代队长。
2. **禁止轮询**：队长发起 4 个 `delegate_task` 后必须遵循 `next` 等待完成事件自动唤醒，严禁用 `task_status` 轮询、`sleep` 或看守循环。
3. **75% 排空换棒**：队长或任意 Worker 接近 **75%（75 次调用 / 75 助手轮 / 187.5K 上下文或收到 `warn`）** 立即停止扩展新任务；队长等在途 Worker 全部回调落盘后汇报 `READY_TO_ROTATE`，由主会话平级启动新队长接班；Worker 到 **85%** 强制停笔写 5 节 `HANDOFF.md` 由本队队长接力。
4. **单次传输/策略/凭据拦截立即熔断**：遇到 `400` / `403` / 凭据风险 / 越界写，立刻上报 `CIRCUIT_OPEN`，绝不重试污染线程。
5. **精简回报契约（≤15 行）**：主会话不读过程日志或大段 Diff，只收如下卡片：

```markdown
## [Squad-<Plan|Exec|Review> · Cycle <N>] 状态：SQUAD_DONE | READY_TO_ROTATE | REVIEW_BLOCKED | CIRCUIT_OPEN
- **本队写集**：`<相对路径列表>`
- **完成情况**：`<完成卡数>/<总卡数>`（队长实做项 + 4 Worker 明细一行摘要）
- **验证结果**：`<检查/测试命令与通过/失败数>`
- **预算水位**：队长 `<调用数>/<上下文估算>`；Worker 最高 `<调用数>/<上下文估算>`
- **风险与下一步**：`<无 / 缺陷列表或交接文件路径>`
```

---

## 四、Cycle 1～Cycle 4 推进映射（对接 `orchestrator/` MVP M00–M17）

| 周期 | Squad-Plan（5 路） | Squad-Exec（5 路） | Squad-Review（5 路） |
| --- | --- | --- | --- |
| **Cycle 1（基建与契约）** | **M00**：4 域 TS 契约（蓝图/运行/桥接+API/UI+模板）+ 队长装配校验入口 | （按 M00 核准进入下一周期执行） | （审查契约自洽性、Schema 对齐与零遗漏） |
| **Cycle 2（内核与护栏）** | 细分 M01–M05 与依赖桩 | 并行实现 `M01 codec` / `M02 graph` / `M03 scope` / `M04 admission`（队长验收 + `M05 store`） | 4 维审查（契约 / 并发与崩溃 / 边界用例 / 安全脱敏） |
| **Cycle 3（调度、桥接与 API）** | 细分 M06–M12 接口与模拟夹具 | 并行实现 `M06 scheduler` / `M07 lifecycle` / `M08 bridge-mock` / `M09 bridge-t3`（第 2 小波 M10–M12） | 4 维审查（事件零轮询 / 熔断 / 重放幂等 / 越界审计） |
| **Cycle 4（前端 4 视图与总装）** | 冻结 4 视图组件与 SSE 联调卡 | 并行实现 `M13 workbench` / `M14 editor` / `M15 mission` / `M16 audit` → 串行 `M17` 总装 | 全链路端到端验收 + 44 项 `pirten-guard` 基线复核 |
