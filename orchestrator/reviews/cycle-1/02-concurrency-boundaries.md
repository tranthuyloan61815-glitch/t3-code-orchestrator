# 方案 B · 第 1 轮 · 02 并发、边界与异常审查

**结论：BLOCKER 0，MAJOR 5，MINOR 1。建议先补齐五处跨模块约束，再冻结相关接口。** 四个模块导出的是常量和类型；未发现枚举值与目标水位相悖，亦无运行实现可据以认定已经发生重复派发、断流丢失或熔断失效。下列反例是契约未排除的时序，不是线上事故。依据：`orchestrator/README.md:3,34`、`docs/t3-visual-orchestrator-plan.md:291,301-308,319-321`。下文 `spec/` 相对 `orchestrator/`，其他路径相对仓库根。

## 发现与最小修复

**MAJOR 1 · 熔断提交与锁外执行之间缺少明确的生效边界。** `spec/store.ts:9-25,87-90,102-110` 要求锁内复核、锁外执行，`spec/lifecycle.ts:140-157,167` 明确单次触发、四项原子动作及提交后三项保护动作；`spec/bridge.ts:35-45,143-150,229-235` 有持有者、代号与保护性调用。见规划第 186、192–194、243 行。

- 先取得 `ALLOWED`，再由另一事务提交熔断，随后原调用才送出。熔断无需换代，单验 fence 分不出这两种情况。反向若把开路解释成拒绝一切写入，又会拦下暂停、取消和终态回执。`trip` 返回状态，不能单凭此签名证明事务已提交。
- 最小修复：明确执行端消耗一次性许可的时点，按当前持有者、有效期、fence、熔断状态复核，未消耗许可在开路时一并撤销，已消耗的纳入在途集合。规定开路后的白名单，仅允许已绑定的保护动作、必要核验及相应归并，首因不可覆盖。并发两次故障时只保留先提交的首因，未确认仍冻结；网络期间不持项目锁。

**MAJOR 2 · 请求、意图、回执三种去重身份没有映射规则。** `spec/api.ts:12-15,38-39,50-56` 已规定项目内同号同内容复用、异内容 409；`spec/store.ts:23,48-64,74-89,105-108` 用六字段识别回执，写入方另传任意字符串 `dedupeKey`；`spec/bridge.ts:35-42,52-62,185-196` 使用 `actionId/holderId` 和任务绑定。见规划第 177、193、247 行。

- 同一意图与回执若只以请求号去重，回执会被误判为重复；若把最新归并版本当作原意图版本，穿插一次本地提交即可改变重投判定。已有注释明确两种版本有别，但未定义持久键的构造及冲突优先级。
- 最小修复：约定项目与请求号定位原命令，并持久化规范化内容摘要及原受理结果；另以周期、记录类别和稳定动作身份区分意图与回执。固定桥接动作、持有者到存储身份的映射，按原意图六元组匹配，最新版本只用于提交并发检查。相同终局只归并一次，互斥终局冻结核验；不把不确定回执当成可重发依据。

**MAJOR 3 · 日志补发与 SSE 断档恢复缺少可重建的事件记录。** `spec/store.ts:12,26-30,66-83,92-100` 先解锁再发布，恢复要求补发；`spec/runtime.ts:340-345` 只记日志位置、摘要、末事件标识和待定动作；`spec/events.ts:72-87,97-142` 定义信封、补放及重同步，`spec/api.ts:111-118,155-167` 定义快照与流。见规划第 194–195、266 行。

- 快照已替换、事件尚未发布即崩溃。以审批为例，日志中的 `APPROVAL` 只有审批号与决定，无法仅由它还原 `approval.requested` 的动作摘要、范围摘要和到期时间（`spec/events.ts:14-20`）。没有规定日志位置与序号一一对应，亦没有约定另存事件的原子关联。仅补读最新状态不能复原中间事件。
- 最小修复：在同一提交中持久化脱敏事件信封或可定位的等价记录，规定每周期连续分配序号、快照对应的高水位及补放到实时流的交接点。已确认 10 时先收到 12，即使关联号重复也先补 11；按序消费，业务去重与推进连续游标分开。窗口已过、代号变化或不可修复缺口返回 `resync` 并重新取快照；存储日志损坏仍须停机，不能用前端重同步掩盖。

**MAJOR 4 · 有界对账没有区分初始化列表与有送达影响的读取。** `spec/bridge.ts:7-12,70-81,89-110,128-140,203-222,237-240`；规划第 178–179、182、186 行。工具表没有 `task_status`，有订阅、截止时间、页限和双游标，但两个线程接口共享 `Reconciliation`。于是读取可选 `initialize` 而缺少泳道、尝试和原请求号；列表也可选 `verify_terminal`。反复传相同理由和新的截止时间仍符合输入形状。布尔值 `pendingRead: true` 不是已持久化的凭据。

最小修复：按操作收窄原因，初始化只列表，终态核验只读已绑定尝试；异常对账固定原截止时间，按周期、泳道、尝试和该时间原子领用一次，对同一轮内的分页共用总上限。读取前核对当前租约与已登记读意图，整页成功才推进双游标。验收应覆盖健康唤醒零远端调用、两次同键异常只启动一轮、缺页或超时冻结且不补派。

**MAJOR 5 · 服务端预警回落时，风险不回退与快照可表示性存在冲突。** `spec/lifecycle.ts:21-40,46-51` 要求最高风险不回退，`spec/runtime.ts:103-123` 保留计量来源状态；`templates/autopilot-state.schema.json:459-509` 对低计数的预警阶段要求状态为 `warn`。规划第 221–229 行。

当三项均低于 75% 且仍有余量，先收到 `warn` 后收到 `ok`：沿用预警阶段并原样写入第二次状态无法满足 Schema；径直恢复正常又违背不回退。该反例以允许状态回落为前提，当前接口没有给出上游单调保证。最小修复：明确退档时保留最后可信快照、将矛盾采样记入附账并冻结核验，或明确约定原始状态与有效风险分别持久化；不得伪造测量值。增加低计数预警后回落用例。

**MINOR 1 · 常量运行时可变性不一致。** `spec/store.ts:4-36`、`spec/lifecycle.ts:4-16,141-158` 的只读断言在剥离类型后不冻结对象；对照 `spec/events.ts:50-69`、`spec/bridge.ts:7-12`。最小修复：对影响准入的常量及其嵌套列表统一冻结，或明确只读只在编译期生效。未尝试篡改导出值。

## 已核对的契约与验证范围

- 租约：项目互斥、先确认旧执行器停止再锁内递增代号、存储/沙箱/提交器拒绝旧代号，恢复不重放外部动作（`spec/store.ts:6-35,40-51,92-100`）。后续需实测到期瞬间、旧回执撞新持有者、两路接管只成功一路。
- 水位：按调用数、助手轮次、输入量分别取含等号的最高风险。70/70/175000 只增检查点；75/75/187500 或服务端预警只收尾；85/85/212500 强制交接且旧路零新增调用；100/100/250000 或强制轮换即停止。**等于硬限停止，超过才另记超限违规并熔断**；缺测或余量不明冻结熔断，不用工具数替代调用数（`spec/lifecycle.ts:3-32,46-51`）。实测仅覆盖表和静态界值，未执行预算判定器。
- 投递：共 16 种，只有进度允许合并渲染；心跳不推进游标。计划默认 900000 毫秒，下限 60000 毫秒。常量不能证明背压无损、下限已强制或健康路径调用次数为零。
- 本次可核实的真实工程用户轮次为 **0**。规则注入和代理派发均不计入，不申报会话通过（`spec/lifecycle.ts:60-68,75`）。上游精确计量未透出，按当前可见调用与读取量估算低于预警线。

## 复验命令与实测

从仓库根目录在 PowerShell 运行以下三段。均为 Node v22.21.0 内存命令，退出码均为 0。未运行项目测试或真实派发。

**一、常量与枚举。** 实测 21 个故障映射覆盖全部 17 种首因，原子动作、提交后动作、回执六字段、事件和桥接工具断言通过；存储协议、熔断策略顶层冻结检查均为假。

```powershell
@'
import assert from 'node:assert/strict'
import {STORE_PROTOCOL as s} from './orchestrator/spec/store.ts'
import {LIFECYCLE_CIRCUIT as c,LIFECYCLE_AUDIT as a} from './orchestrator/spec/lifecycle.ts'
import {CYCLE_TRANSITIONS as t,RUNTIME_CIRCUIT_REASONS as r} from './orchestrator/spec/runtime.ts'
import {EVENT_DELIVERY as d,EVENT_TYPES as e} from './orchestrator/spec/events.ts'
import {BRIDGE_TOOLS as b,WATCHDOG_INTERVAL_MS as w} from './orchestrator/spec/bridge.ts'
assert.deepEqual(s.receiptIdentity,['effectId','kind','clientRequestId','revision','ownerThreadId','fence'])
assert.deepEqual(s.fenceEnforcedBy,['STORE','SANDBOX','COMMITTER'])
assert.deepEqual(s.takeover,['CONFIRM_PREVIOUS_EXECUTOR_STOPPED','INCREMENT_FENCE_UNDER_LOCK','REJECT_STALE_WRITES'])
assert.deepEqual([s.lock,s.transaction.at(-1),s.replayExternalActions,s.overwriteWithEmptySnapshot],['PROJECT_MUTEX','PUBLISH_COMMITTED',false,false])
assert.deepEqual(new Set(Object.values(c.causes)),new Set(r))
assert.deepEqual([c.failuresToTrip,c.manualResetRequired,c.automaticRetry,c.automaticReroute,c.automaticReset,t.CIRCUIT_OPEN],[1,true,false,false,false,[]])
assert.deepEqual(c.atomic,['DISABLE_DISPATCH','FREEZE_RESERVATIONS','PRESERVE_FIRST_CAUSE','REQUIRE_MANUAL_RESET'])
assert.deepEqual(c.afterCommit,['PAUSE_SCHEDULE','CANCEL_KNOWN_IN_FLIGHT_PER_LANE','KEEP_UNCONFIRMED_FROZEN'])
assert.deepEqual(e.filter(k=>d[k]!=='lossless'),['progress.updated'])
assert.equal(d['progress.updated'],'coalesce-render')
assert.deepEqual([e.length,b.length,b.includes('task_status'),w.default,w.minimum],[16,8,false,900000,60000])
assert.ok(['AGENT_MESSAGE','ENVIRONMENT'].every(x=>a.session.exclude.includes(x)))
console.log(process.version,Object.keys(c.causes).length,r.length,e.length,b.length,Object.isFrozen(s),Object.isFrozen(c))
'@ | node --input-type=module
```

**二、水位与快照约束。** 三项各四档，逐一取阈值前一单位、等值和后一单位，36/36 符合预期；另核对三个快照分界的上下界、低计数预警限定和服务端风险下限。此处用独立查表表达式读取常量，未调用业务实现，也未执行完整 Schema 校验。

```powershell
@'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {BUDGET_WATERMARKS as rows,LIFECYCLE_BUDGET_POLICY as p} from './orchestrator/spec/lifecycle.ts'
const rules=JSON.parse(readFileSync('templates/autopilot-state.schema.json','utf8')).$defs.budget.allOf
assert.deepEqual(p.meters,['calls','assistantTurns','inputTokens'])
assert.deepEqual(p.serverFloor,{ok:0,warn:75,rotate_required:100})
assert.deepEqual([p.freezeExpansionAndFollowupFrom,p.oldSessionCallsFromRelay,p.substituteToolCalls],[75,0,false])
assert.deepEqual(rows.map(x=>[x.percent,x.stage,x.action]),[[70,'NORMAL','CHECKPOINT'],[75,'WARN_75','CLOSE_ONLY'],[85,'RELAY_85','STOP_AND_RELAY'],[100,'HARD_STOP','STOP']])
const expected=[[0,70,70],[70,75,75],[75,85,85],[85,100,100]]
let count=0
for(const key of p.meters) for(const [i,row] of rows.entries()){
  const v=row.percent*(key==='inputTokens'?2500:1)
  assert.equal(row[key],v)
  if(i>0){
    const upper=rules[i].then.properties[key].maximum
    const next=rules[i+1].then
    const options=next.allOf?.[1].anyOf??next.anyOf
    const group=options.find(q=>q.anyOf)?.anyOf??options
    const entry=group.find(q=>q.properties[key])
    assert.deepEqual([upper,entry.properties[key].minimum],[v-1,v])
  }
  for(const delta of [-1,0,1]){
    assert.equal(rows.findLast(x=>v+delta>=x[key])?.percent??0,expected[i][delta+1])
    count++
  }
}
const warn=rules[2].then.allOf[1].anyOf
assert.equal(warn[0].properties.handoffStatus.const,'warn')
assert.ok(warn[1].anyOf.every(q=>Object.values(q.properties)[0].minimum>0))
console.log(count,p.risk,p.missingMeasurementOrHeadroom,p.overHardLimit)
'@ | node --input-type=module
```

**三、顶层字段对照。** 文本提取确认日志条目未直接包含 `seq/source/correlationId/payload`，对账公共部分在 `Origin` 外为 `cycleId/deadline/limit`。只对当前声明格式有效，不推断其他持久化机制，也不是类型检查。

```powershell
@'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
const src=n=>readFileSync('orchestrator/spec/'+n+'.ts','utf8')
const fields=(n,a,b)=>[...src(n).split(a)[1].split(b)[0].matchAll(/^\s*(?:readonly )?(\w+)\??:/gm)].map(m=>m[1])
const journal=fields('store','export type StoreJournalEntry =','}>')
const wire=fields('events','[T in K]: Readonly<{','}>')
const read=fields('bridge','type Reconciliation = Origin &','} & (')
const missing=wire.filter(k=>!journal.includes(k)&&['seq','source','correlationId','payload'].includes(k))
assert.deepEqual(missing,['seq','source','correlationId','payload'])
assert.deepEqual(read,['cycleId','deadline','limit'])
console.log(missing.join(','),read.join(','))
'@ | node --input-type=module
```
