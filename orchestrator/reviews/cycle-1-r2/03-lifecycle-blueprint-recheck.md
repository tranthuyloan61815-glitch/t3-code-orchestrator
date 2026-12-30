# Cycle 1 M00 复审 03：生命周期、运行时常量与绑定定位

2026-12-30｜**本范围仍有 1 项 MAJOR 未关闭，2 项 MINOR 关闭。** 判据取自 `orchestrator/reviews/cycle-1/summary.md:15,27,31,37`。以下路径相对仓库根，`spec/` 和 `scripts/` 分别简写 `orchestrator/spec/` 和 `orchestrator/scripts/`。

| 原项 | 分级 | 裁定 | 对后续实现的影响 |
| --- | --- | --- | --- |
| R08（02-5、01-4 合并） | MAJOR | 未关闭 | M07 可表达冻结决策，M05 没有接收矛盾采样、恢复核验状态的公开契约。 |
| 02 次要问题 1 | MINOR | 关闭 | 本轮公开常量及嵌套值在运行时只读。此项不评价 R04 的许可撤销与熔断顺序。 |
| 03-N2 | MINOR | 关闭 | 校验结果可进入编辑器的结构组，保留来源和字段指针。 |

## R08：快照规则已补齐，原始采样仍无处入账

`spec/lifecycle.ts:26–54,66–107,216–217` 把无阶段的采样与历史最高风险、最后可信预算和待核验标记分开。规则要求风险不回退；冲突时保留完整旧记录、另记本次原样采样、禁止自动解冻。待核验期间仍执行限额。`spec/runtime.ts:103–123,191–196` 区分已知与缺测；受管预算对象封闭，不能加附账字段（`templates/autopilot-state.schema.json:434–459`）。

**反例一：区分“单条合法”和“允许覆盖”。** 对照 `spec/lifecycle.ts:11–17,38–63` 的水位与服务端下限，用 Schema 第 460–547 行的实际条件检查以下完整计量。时间为 2026-12-30 的 UTC，另设 `userTurns=0, toolCalls=5`。只枚举四种非 UNKNOWN 阶段。

| 时间 | calls / assistantTurns / inputTokens | handoffStatus | contextHeadroom | 单条风险 / 唯一匹配阶段 |
| --- | --- | --- | ---: | --- |
| 00:00:00Z | 10 / 10 / 1000 | warn | 10000 | 75 / WARN_75 |
| 00:00:01Z | 11 / 11 / 1100 | ok | 9900 | 0 / NORMAL |

三项计数均上升。第二条硬拼 `WARN_75` 不满足任何预警触发条件；单独写 `NORMAL` 则违反历史最高风险 75。按契约应保留第一条连同原时间，记录第二条并置 `reviewPending=true`。实跑还确认：给旧预算加该标记不符合封闭结构；分别只将第二条的调用数改为 75、助手轮次改为 85、输入量改为 250000、状态改为 `rotate_required`，依次只匹配 WARN_75、RELAY_85、HARD_STOP、HARD_STOP。以上是对静态规则的求值，`assessBudget` 只有接口声明。

**反例二：检查能否原样入账。** 将第二条复制一份，仅把余量 9900 改成 9899。从 `spec/events.ts:17–20,60,80–96` 的 `budget.sampled` 声明提取五字段，按相同阶段分别投影，两份原始采样得到相同结果。将余量临时加入投影即可区分。该事件缺少 `userTurns、toolCalls、handoffStatus、contextHeadroom`；无损投递也只能保住已选的字段。此对照说明事件不能代替附账，不建议扩大对外事件。

`docs/t3-visual-orchestrator-plan.md:96–97,190–194,221,291,301–303` 要求同一日志重建投影，M05 和 M07 共用冻结接口。`spec/store.ts:127–135,144–177,187–209` 的提交只收动作、命令、事件、写入保护条件和下一份受管状态；本地决策没有预算记录，`CHECKPOINT` 只有尝试号和摘要，恢复结果也没有预算历史。冻结后快照保留旧值，摘要没有对应的原文取回契约。仅靠这些接口无法保证冲突原样入账并在重启后恢复待核验状态。没有据此推断生产系统发生了解冻。

**最小关闭条件：** 在本地决策中提供绑定尝试与底层会话的预算记录，承载原始采样、冲突原因及可恢复的历史信息，或提供等价的同事务附账接口。恢复后重建 `previous`。复测上述两种余量：分别能取回各自的原值，旧可信预算及时间不变，最高风险仍为 75；重启后再来一次低计数 `ok` 仍冻结，达到 85 时仍须停旧。无需扩展受管快照。

## 02 次要问题 1：运行时只读

`spec/index.ts:1–55` 导出公开值；`spec/lifecycle.ts:3–17,38–64,109–133,150–166,177–214` 递归冻结无环元数据，`spec/runtime.ts:2–20` 同时冻结迁移表和目标数组。`scripts/verify-spec.mjs:24–28,52–61` 还核对叶模块和统一入口的引用一致性。

实跑遍历 28 个值导出，以对象身份去重，共 152 个对象（含 91 个数组）、844 个自有属性，全部冻结。对每个对象尝试新增键，每个自有属性分别用 `Reflect.set/deleteProperty/defineProperty` 改写、删除、重定义，数组长度使用原长度加一，其余替换值为 `mock-placeholder`。共 2,684 次均返回 false，前后序列化一致。严格模式下改写预警水位和向终态数组追加元素均抛出 TypeError。仅冻结外层的深复制品可改写 `projection.onConflict.automaticThaw`，原值仍为 false。结论限当前导出的数据对象，不涵盖业务入参、复制品或未来新增的可变容器。

## 03-N2：绑定归组后仍保留原定位

`docs/t3-visual-orchestrator-plan.md:49,128` 将变量绑定纳入结构校验。`spec/blueprint.ts:221–231` 定义分类、指针和分组常量，`spec/api.ts:87–99,227–228` 的校验响应复用该类型。`spec/view-models.ts:49–72,74–92` 通过映射联合把来源绑定到显示组，保留 `pointer`，并经 `IssueLocation → Validation → EditorViewModel` 接入编辑器。

内存输入：`binding` 与 `structure` 共用 `/variables/mock-placeholder`，另一条 `binding` 指向 `/nodes/1/params/arguments/mock-placeholder/variable`，`authorization` 指向 `/nodes/1/params/authorization`。读取实际 `BLUEPRINT_CHECK_GROUPS[category]`，并在对照投影中保留原分类和指针。四条显示组依次为结构、结构、结构、授权；按来源和指针可逐条还原。按三元组去重有 4 条，去掉来源或指针均只剩 3 条。此项验证接口表达能力；`spec/blueprint.ts:233–242,258–261` 的编解码错误路径到校验指针的转换、实际渲染和点击定位仍需实现验证。

## 复现方法与验证边界

在仓库根用 Node.js v22.21.0 的 `node --no-warnings --experimental-vm-modules --input-type=module -` 从标准输入执行。只读入 13 份 `spec/*.ts`（含入口）、两份指定 Schema 和 `scripts/verify-spec.mjs`。在内存中用 `stripTypeScriptTypes` 剥离类型、`vm.SourceTextModule` 按相对路径链接，向脚本提供上述文件的内存读取和目录清单。原脚本基线通过（12 个叶模块、28 个值、88 个类型）。按前述样本和字段复现投影；预算检查只递归求值 `$defs.budget` 用到的条件和本地引用，未作全量 Schema 验证。

每次从原文独立替换一处，重新加载值并让脚本读取同一份变异文本。以下 8 个变异分别触发断言：

- R08：允许自动解冻、替换追加原样采样指令、改名历史待核验字段。
- 运行时只读：去掉递归调用，脚本在 `BUDGET_WATERMARKS.0` 拒绝浅冻结。
- 03-N2：把绑定改归授权、改名来源字段、用分类替换指针、把校验响应问题改为字符串数组。

另有两种变异脚本仍通过：只移除冲突分支的 `reviewPending: true` 约束（未知分支仍保留）；从 `IssueLocation` 移除 `BlueprintIssueLocation` 分支（声明仍保留）。`scripts/verify-spec.mjs:8–22,244–272,318–326` 仅匹配局部结构，故以上结论还逐项复核了实际引用。未运行 TypeScript 编译、生产存储、故障重启、实派或界面测试。

本次可独立确认真实用户工程对话 0 轮，未计入代理派发、环境注入或工具回调，不申报双轮达标。服务端精确计量未透出，按可见活动与读取量估算低于预警线。
