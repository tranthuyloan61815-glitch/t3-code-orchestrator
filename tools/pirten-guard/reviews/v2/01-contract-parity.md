# pirten-guard v2 审查 01：A/B/C 契约一致性

**结论：暂缓无人值守放行。** 发现 3 项 BLOCKER、3 项 MAJOR、1 项 MINOR。A 在常规窗口的精确例外、B 的三项独立阶梯和旧审计优先级符合预期。C 的十个状态均可到达，但在迟到计量、缺测与交接、未读证据上仍会放行。以下均为本地内存模拟结论。路径中 `lib/`、`test/` 和 `autopilot.mjs` 相对 `tools/pirten-guard/`，其余相对仓库根；“架构”指 `docs/autonomous-supervisor-architecture.md`。

## BLOCKER

1. **较早时间戳会吞掉超限。** 架构:124–130、152；`lib/reducer.mjs:173–192`、371–375。两路占位，第一路已记 8 次调用，再给同一尝试一条时间早 1 秒、调用 101 次的合法 `HARD_STOP` 计量。第 179 行先返回，未触发第 184 行的超限检查；状态仍为 `EXECUTING_LANES`，第二路可实际消费派发许可。85、100 同样被忽略。**最小修复：** 先识别超限并以 `POLICY` 熔断；旧时间配更高累计值或更强停机信号属于证据矛盾，冻结核验，不回写旧计数。仅忽略可证明已被覆盖的旧事件。

2. **缺测与强停并存时，输入报错却没有熔断。** 架构:127–130、152；`lib/session.mjs:14–20`，`templates/autopilot-state.schema.json:449–473`，`lib/reducer.mjs:173–178`，`lib/state-store.mjs:316–328`。B 对缺少 calls 且收到 `rotate_required` 返回 `HARD_STOP` 并列出缺测项。将这组值交给 C 时，形状校验先抛出类型错误，未进入缺证熔断分支，旧状态仍允许第二路派发。`WARN_75` 配缺失输入计量、`NORMAL` 配空上下文余量亦如此；对照组显式 `UNKNOWN` 能熔断。**最小修复：** 在可信事件转快照前，对已定位会话的缺测统一生成持久化 `EVIDENCE` 故障，保留已知停机信号；不把缺测填成零，不放宽正常快照。

3. **未读证据能越过交接和串行门。** 架构:58、79、144；`lib/reducer.mjs:313–327`、358–369、379–391、249–257。路径一：旧尝试达 85 后置 `pendingRead=true`，合法差量依然获准接力；新尝试结束时 CHECK 只看末次游标。路径二：正常 CHECK 后收到带未读标志的游标更新，构建、冒烟、跳过提交和暂停均能成功。两条路径重开内存存储均为 `CYCLE_DONE`，仍有未读标志。**最小修复：** 接力前核对旧尝试，获取独占门及提交、完成前核对所有相关尝试。门内出现新的未读证据时冻结并使旧门禁结果失效，待核验后重新判定。

## MAJOR

1. **70% 检查点没有跨模块表示。** 架构:124；`lib/policy.mjs:4–6`，`lib/session.mjs:17–20`，`templates/autopilot-state.schema.json:455`、477–485、666–667、698–700，`lib/reducer.mjs:10`、187–192。B 在 70–74 次调用返回 `CHECKPOINT_70`，C 拒收该阶段；改传 `NORMAL` 则保持运行，但快照无检查点证据。仅给枚举加值也会被非 NORMAL 分支当成交接。**最小修复：** 明确映射为正常运行加独立检查点标记，或同步调整阶段顺序、运行态、通过条件及交接判断。补三项计量跨模块边界用例，确保 70 留检查点、75 才冻结。

2. **强制交接缺少可审计的无差量分支。** 架构:91–93、126–127、136–137；`templates/autopilot-state.schema.json:608–618`，`lib/reducer.mjs:277–310`、313–327。模式接受 `deltaHash:null` 的停旧交接，但 HANDOFF 强制要求 next 和非空差量。85 次时，该交接被拒；改送证据齐全的 `COMPLETE/HANDOFF_NOW`，旧尝试直接退役、交接记录仍为空，另一占位可派发。100 次时亦可无记录完成周期。**最小修复：** 接受已停旧、审计通过、无差量且无 next 的交接，保存证据后结束该路；强停后的 COMPLETE 应走同一核验，不能只凭完成事件丢掉交接证据。

3. **B 的退役、计分信号与 C 的验收不一致。** 架构:134–138；`lib/session.mjs:21–30`、33–40、63–70，`lib/reducer.mjs:282–309`，`lib/state-store.mjs:124–126`。B 在其余条件满足但缺少同会话、压缩、历史变更和自动化失败四项标志时仍返回两个真值；缺测或超限也可返回计分候选真值。C 会核查连续性，且仅按 PASS 计分，但只对 PASS 查活动数：1 个真实用户、14 次活动时 B 判不可退役，C 配 `NEED_SECOND_TURN` 可退役至周期完成，通过数仍为 0。**最小修复：** 显式校验布尔证据；区分活动候选和最终计分，最终计分须审计 PASS。统一普通退役条件，保留已闭环且 1 轮、15 次活动时退役不计分；活动不足又无复核价值时明确记录未达标终止，不自动补轮。

## MINOR

1. **独立校验不能识别部分错配的阶段。** 架构:89–94、118；`templates/autopilot-state.schema.json:57–114`，`lib/state-store.mjs:70–139`。仅把全运行快照的阶段改为 `HANDOFF_RELAY`，或将唯一收尾路的阶段改为 `EXECUTING_LANES`，独立调用 `validateSnapshot` 均通过。存储恢复另有重放比对，未证明能绕过恢复。**最小修复：** 补阶段与路状态的组合断言，允许交接期间其他路仍在运行。

## 契约核对与验证

- **A：** `lib/documents.mjs:96–118`、`test/documents.test.mjs:49–59`、架构:228。内存断言 17/17。窗口 272000 时，187500 拒、187501 至 271999 的抽查点通过、272000 拒；999999 与 1000001 拒，整数 1000000 及其下划线写法通过，字符串拒。窗口 250000 拒、250001 通过。额外探针：窗口 1048576 时 1000001 仍通过，故“精确”仅指豁免与窗口的比较；`templates/autopilot-state.schema.json:248` 对周期值另限 1000000。架构未明确要求旧审计拒绝所有窗口内大值，建议在准入处比对实际投影与周期值。
- **B：** `test/session.test.mjs:23–48`、53–84。调用、助手轮次、累计输入各测 70/75/85/100 的前一单位、等值和后一单位，共 36/36。输入分界为 175000、187500、212500、250000。旧审计优先级仍为 `BLOCK_VIOLATION > HANDOFF_NOW > NEED_SECOND_TURN > PASS`，85 的旧审计仍提示交接。
- **C：** 架构:87–108 对照 `templates/autopilot-state.schema.json:197–208`，枚举一致。独立回放覆盖十态：IDLE → PLANNING → READY_TO_DISPATCH → EXECUTING_LANES → HANDOFF_RELAY → EXECUTING_LANES → SERIAL_CHECK_GATE → SUPERVISOR_SMOKE → LOCAL_COMMIT → CYCLE_DONE；另从 PLANNING 故障进入 CIRCUIT_OPEN。完整计量下 75 收尾，85、100 停旧待交接，101 熔断。现有用例覆盖有差量重新占位、构建及冒烟回规划、两次修复耗尽、提交授权及暂停确认（`test/autopilot.test.mjs:114–130`、328–390、431–470）。
- **导出：** 架构:239 要求保留原导出。`lib/documents.mjs:9`、96 和 `lib/session.mjs:13`、33 保有具名 auditHandoff、auditConfig、auditSession，并新增 assessLifecycle；旧两参数配置调用可用。`lib/policy.mjs:1–6` 的 limits 为 100/100/250000，warningRatio 为 0.75。`autopilot.mjs:6–9` 具名导出 createAutopilot、versionOf、validateSnapshot、fileStorage。所审六个模块均无 ESM 默认导出，不能使用默认导入；未见要求新增 default 的依据，未读取旧版本，不能断言历史默认导出回退。

## 方法与限制

Node.js v22.21.0；`node --test --test-reporter=dot tools/pirten-guard/test/autopilot.test.mjs` 17/17 通过，`node tools/pirten-guard/autopilot.mjs --help` 正常。补充探针用 `node --input-type=module` 从标准输入运行，复用 `test/autopilot.test.mjs:7–112` 的 mock-placeholder 内存构造器、真实 C 接口及快照重读；未执行外部派发或提交。A/B 使用允许范围内的函数体、真实 policy 和中性依赖桩，未加载范围外模块、夹具，未运行 A/B 原测试套件。结论不涵盖真实计量来源、运行路由、外部执行器或原 CLI。
