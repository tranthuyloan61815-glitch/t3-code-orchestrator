# 方案 B · Cycle 1 · 01 契约一致性审查

本轮只审 M00 契约。**BLOCKER 1、MAJOR 2、MINOR 1**。蓝图和受管快照的封闭对象没有发现字段缺失、多余或可选性冲突；阻断点是图选择无法通过当前公开日志契约往返。建议先补 M05 与 M06 的恢复边界再冻结接口。以下是对可表达性的判断，不是已部署系统故障或实派结论。

复验基线：仓库根目录、PowerShell、Node.js `v22.21.0`，只用内置模块和允许的本地契约。下文 B = `templates/workflow-blueprint.schema.json`，S = `templates/autopilot-state.schema.json`，D = `docs/t3-visual-orchestrator-plan.md`；所有 `.ts` 均相对 `orchestrator/spec/`，数字是本轮文件行号。边界依据 `orchestrator/README.md:3,11–14,21,34` 与 D:93–98、190–194、297–303。M00 只声明接口；不以剥离类型代替类型检查、Schema 验证或崩溃测试。

## 需要修订的契约

### 01-1 · BLOCKER · 分支选择无法从公开恢复结果重建

- **证据**：D:97、130、193 要求同一日志记录分支，重放沿用原选择。`graph.ts:58–62,70–75,87–90` 产生并消费 `nodeId/selectedEdgeIds/skippedEdgeIds`。`store.ts:40–83,92–110` 的三类动作没有这三个字段，恢复只返回受管快照、本地决策与计数。S:5–35、856–884 也没有分支记录；`events.ts:7–45` 的外发事件不是另一条恢复路径。
- **实测**：固定节点，交换两条边的入选、跳过集合，按现有日志声明的同名字段投影，两组输入的投影相同。摘要不能反推出选择；没有声明可由摘要取回原记录的接口。若选择已定而分支尚未启动就中断，无法仅用恢复值构造原 `choices`。把分支偷偷编码进标识符不属于契约。
- **最小修复**：在 `StoreLocalDecision` 新增本地分支决策，保存计划和决策实例标识、节点、两组边 ID；同一次选择按稳定键去重，先持久化再调度。`recover().decisions` 复用此变体。按模块依赖在存储侧声明只读字段，不回引图模块、不改 S。验收：选择后、首个分支占位前中断，恢复后两组边逐项一致，求值器调用次数为零。

### 01-2 · MAJOR · 审批动作缺少可恢复的一次性绑定

- **证据**：D:95、97、117、193、262、320；`events.ts:14–20`、`api.ts:106–110,240–247` 要求绑定节点、尝试、动作摘要、范围摘要、有效期及审批版本。`store.ts:67–72,81–82,92–100` 的审批变体只有 `type/approvalId/decision`。日志外层并发版本是本次事务的版本，不能默认等同原审批版本，恢复也不返回该外层。
- **实测**：固定审批号和决定，仅改审批版本，动作投影相同。请求中六项绑定均未由此变体携带；`approve → APPROVED`、`deny → REJECTED` 可映射，真正缺少的是重建待审依据、区分过期与失效、确认是否已消费的信息。未证实存在错误放行。
- **最小修复**：按审批号持久化一次不可变请求绑定，后续结果引用该号并显式区分拒绝、过期、失效和消费回执；原子校验版本并消费。验收：恢复后能重建待审项；旧摘要、旧版本及重复消费不能产生第二次批准动作。

### 01-3 · MAJOR · 公开恢复值不足以关联未决意图

- **证据**：D:177–178、186、193–194；`store.ts:19–29,48–64,92–110` 要求以原意图的六项身份归并，恢复结果却没有原意图或查询口。`runtime.ts:269–276,340–345` 与 S:856–884 的未决项只与该身份共享 `effectId/kind/fence`。快照字段正确，缺口在日志的恢复出口。
- **实测**：六项减去未决项字段，差集为 `clientRequestId/revision/ownerThreadId`。当前租约持有者和当前版本可能已变化；`runtime.ts:125–132` 的投递没有 `effectId`，也不能覆盖所有非派发动作。即使内部实现能自行对账，现有接口也没声明如何传回原关联依据。
- **最小修复**：恢复成功时按 `effectId` 提供未决的只读 `StoreIntent` 投影，或提供等价查询；保留原身份、截止时间和占位摘要，缺失或不唯一即停止。验收：意图落盘后中断，接管变更持有者与版本，仍只按原意图归并一次，不重发。

### 01-4 · MINOR · 服务端预警回落时，快照与历史最高风险的映射未定义

- **证据**：D:221–229；`lifecycle.ts:21–41,46–51` 声明风险不可回退，输入含前次预算；`runtime.ts:103–123` 允许预警阶段配 `ok`。S:455–511 的预警分支还要求当前状态为 `warn` 或至少一个计数达到 75%。
- **实测**：三项计数均为 1，单看预警触发条件，`warn → ok` 得到真、假。将历史阶段直接配上后一条原始状态会被 S 拒绝；直接降为正常又不符合风险不可回退。仅当低计数收到状态回落时出现，本轮不假设上游一定产生此序列。
- **最小修复**：明确预警后保留可信预警记录与冻结决定，后续原始采样单独留据；不伪造当前服务端值。没有可证明的合法投影时停止。验收：该序列既不解冻也不写入违反 S 的组合。

## 逐组对照与排除项

| 范围及相对行号 | 核验与边界 |
| --- | --- |
| `blueprint.ts:8–25,44–66,193–250`；B:5–58、192–304、538–563；D:93–102、128 | 根 12 项含可选描述、扩展，变量三种默认值、版本引用、坐标、视口、分组、端口、折点及边字段对应。资源外壳的 `revision`、编解码结果、迁移和绑定不是蓝图字段。 |
| `blueprint.ts:68–189`；B:59–190、305–465、564–1017；D:106–124、166–170 | 13 类参数含 5 种触发器，模型额外必填 5 项，控制节点禁填；Worker 非空写集、自纠上限 2，其他角色仅脚本与 MCP 可声明写集。受管目标、三层开关和看门狗、两组 Supervisor 模型均对应。提交声明、周期授权与熔断原因分属不同对象；未把它们当成同一枚举。 |
| `blueprint.ts:26–42`、`graph.ts:3–39,41–91`；B:466–537；D:95、129–132 | 4 种输出、6 个运算符、4 种条件一致。只取左侧输出和右侧标量类型，结构允许 4×6×3=72 类，按语义仅 12 类有效，60 类应阻断。类型提前收窄，变量实际类型仍须绑定后判断。不是缺失 60 种合法运算。编译上下文、候选排程状态和 31 个诊断码不是快照阶段。 |
| `scope.ts:3–81`；B:305–318、779–812；S:190–196、706–737；D:131、215–217 | 蓝图读写范围 → 实体身份复核 → 泳道独占范围；只读历史使用小写占位状态，不等同于运行泳道状态。上限 16000/100/5000、相似度 0.75、三种占位状态一致。基线、进程归属、移动两端、写后复原等是预检或审计输入。 |
| `runtime.ts:1–101,278–350`；S:5–178、197–433、833–855；D:166–168、182、239–241 | 根 13 项、10 个阶段、准入、租约、监管人、看门狗 4 种日程和三层证明对齐。业务 Trigger 独立登记，看门狗不需要复制手动触发、星期或来源引用。非熔断阶段 `pausePending` 为假；正常暂停等待可由待确认 PAUSE 表达，完成前必须清空。 |
| `runtime.ts:103–228,252–276`、`store.ts:9–17`；S:434–752、798–832、856–884；D:190、221–235 | 预算缺测须保留键；投递、双游标、证据、交接、尝试与泳道、指标和待确认动作均核对。数字类型不能单独证明 PASS 时真人轮次 ≥2、退役泳道恰有一次退役、零终止时通过率为空；这些条件须由入口校验。工程退役不等于会话通过。 |
| `store.ts:3–36,40–111`；D:97、190–195 | 日志位置、去重、锁内校验与刷盘、锁外动作、接管和停止条件对应设计。日志意图、回执、本地暂停与审批不是快照扩展字段；独立存储空间也不是周期枚举。恢复缺口见 01-1 至 01-3。 |
| `lifecycle.ts:3–92,94–168`、`runtime.ts:10–21,230–250`；S:115–177、477–547、753–797；D:221–243 | 70% 是检查点，75/85/100 三档的三个计量下限及前档上限一致。审计排除代理与环境，交接五节、两次返工、三道门顺序和 17 个非空首因一致。多个触发原因归入同一首因，`null` 仅用于关闭状态。进入串行门前清空未决动作是迁移条件，不能据此禁止门内登记正在执行的动作。 |

## 可复验命令与实测

从仓库根在 PowerShell 中依次运行 `node --version` 和下列两段。命令由标准输入执行，不生成脚本或缓存文件。第一段按当前行号选择类型组成部分，`<` 只取行首字段，`>` 只取行内对象字段；忽略被禁止的 `never`，模型五项在节点基础层标可选并另比条件必填。文件换行或重排后应重新定位行号。按变体分别计数，字段位置不等于唯一字段名。仅按名称、可选性和显式枚举比较；泛型条件、空值、关联与范围另按上表人工逐组核对。

实测一：蓝图 42 个封闭对象、146 个字段位置；快照 25 个封闭对象、170 个字段位置。两边差集均为空，递归统计封闭对象为 42 / 25。首次提取曾混入嵌套字段，并把换行后的字段当作空白吞掉；分层且限制行内空白后复验得到本结果。

```powershell
@'
import {readFileSync} from 'node:fs'
const read = p => readFileSync(p, 'utf8')
const get = n => JSON.parse(read('templates/'+n+'.schema.json'))
const b = get('workflow-blueprint'), s = get('autopilot-state')
const B=b.$defs, S=s.$defs
const spec = n => read('orchestrator/spec/'+n+'.ts').split(/\r?\n/)
const src = (f,r) => r.split(',').flatMap(i=>{const [a,z=a]=i.split('-').map(Number);return f.slice(a-1,z)}).join('\n')
const [bp,rt,gr,st]=['blueprint','runtime','graph','store'].map(spec)
const minus=(a,z)=>[...new Set(a)].filter(k=>!z.includes(k))
let diffs=0
function pair(name,a,z){
  const left=minus(a,z), right=minus(z,a)
  if(left.length+right.length) { diffs++; console.log(name,{onlySource:left,onlySchema:right}) }
}
const keys = (f,r) => r.split(',').flatMap(part=>{
  const t=src(f,part.replace(/^[<>]/,''))
  const re=part[0]==='<'?/^\s*(\w+\??):/gm:part[0]==='>'?/[{;]\s*(\w+\??):/g:/(?:^ *|[{;] *)(\w+\??):/gm
  return [...t.matchAll(re)].filter(m=>!t.slice(m.index+m[0].length).trimStart().startsWith('never')).map(m=>m[1])
})
let objects=0, fields=0
function row(f,label,o,r,extra=[]) {
  const ts = [...keys(f,r),...extra]
  const js=Object.keys(o.properties).map(k=>k+(o.required.includes(k)?'':'?'))
  objects++; fields+=js.length; pair(label,ts,js)
}
const bk=(...a)=>row(bp,...a), sk=(...a)=>row(rt,...a)
bk('blueprint',b,'195-206')
for(const [k,r] of Object.entries({versionedRef:'20',point:'21',canvas:'<57-58',group:'59-64',target:'106-108',retryPolicy:'124-126',pirtenGuard:'>134',redaction:'176-179',guardrails:'172-175,181-182,<189',edge:'45-53',predicate:'35-37'})) bk(k,B[k],r)
for(const v of B.variable.oneOf) bk('variable',v,'13-16')
bk('viewport',B.canvas.properties.viewport,'21,>57')
bk('budget',B.budgetPolicy,'>121')
bk('breaker',B.guardrails.properties.circuitBreaker,'183-187')
bk('watchdog',B.guardrails.properties.watchdog,'>189')
bk('arguments',B.arguments.additionalProperties.oneOf[1],'23')
for(const [k,rs] of Object.entries({operand:['23','29-31'],condition:['41','42'],TriggerParams:['69','70','71','72','73']})) B[k].oneOf.forEach((o,i)=>bk(k+i,o,rs[i]))
const model=keys(bp,'106-108,<120-121')
pair('model',model,B.node.allOf[0].then.required)
bk('node',B.node,'155-166,<134',model.map(k=>k+'?'))
const ranges=['77','78','79','80','81','82','84-86','88','90-93','96-98','100','101']
const kinds=B.node.properties.type.enum
kinds.slice(1).forEach((k,i)=>bk(k,B[k+'Params'],ranges[i].includes('-')?ranges[i]:'>'+ranges[i]))
console.log({objects,fields,diffs})
objects=fields=0
sk('snapshot',s,'313-316,319,322,329-330,<333-334,340,346,290')
for(const [k,r] of Object.entries({cycle:'29-45',supervisor:'49-55,58-59',lease:'323-326',watchdog:'66-69,74-77,291-293',redaction:'81-82,87,92',budget:'104-111,115',delivery:'126-127,129',cursors:'135-139',evidence:'143-152',handoff:'156-161',attempt:'183-191,193,168',lane:'209-218,221-222',circuitBreaker:'238-242',metrics:'253-263,265',gates:'335-338,>303',eventLog:'341-344'})) sk(k,S[k],r)
S.watchdog.properties.schedule.oneOf.forEach((o,i)=>sk('schedule'+i,o,String(70+i)))
;['83-85','88-90','93-96,98'].forEach((r,i)=>sk('layer'+(i+1),S.redaction.properties['layer'+(i+1)],r))
sk('pending',S.eventLog.properties.pendingEffects.items,'270-275')
console.log({objects,fields,diffs})
const objCount=t=>typeof t!=='object'||t===null?0:Number(t.additionalProperties===false)+Object.values(t).reduce((v,j)=>v+objCount(j),0)
console.log('closed',objCount(b),objCount(s))
'@ | node --input-type=module -
```

实测二：所列集合差异为 0；节点 13、阶段 10、非空首因 17，门序一致。分支与审批两组异输入的投影比较均为真；未决项缺少三项原身份。谓词组合为 72 / 12 / 60，预警条件为真 / 假。水位首行只比阶段，后三行同时比较三项计量边界。投影实验只检查声明能否区分输入，未执行任何调度或存储实现。

```powershell
@'
import {readFileSync} from 'node:fs'
const read = p => readFileSync(p, 'utf8')
const get = n => JSON.parse(read('templates/'+n+'.schema.json'))
const b = get('workflow-blueprint'), s = get('autopilot-state')
const B=b.$defs, S=s.$defs
const spec = n => read('orchestrator/spec/'+n+'.ts').split(/\r?\n/)
const src = (f,r) => r.split(',').flatMap(i=>{const [a,z=a]=i.split('-').map(Number);return f.slice(a-1,z)}).join('\n')
const [bp,rt,gr,st]=['blueprint','runtime','graph','store'].map(spec)
const minus=(a,z)=>[...new Set(a)].filter(k=>!z.includes(k))
let diffs=0
function pair(name,a,z){
  const left=minus(a,z), right=minus(z,a)
  if(left.length+right.length) { diffs++; console.log(name,{onlySource:left,onlySchema:right}) }
}
const mod = n=>import('./orchestrator/spec/'+n+'.ts')
const [x,y,g,q,h,l]=await Promise.all(['blueprint','runtime','graph','scope','store','lifecycle'].map(mod))
const literals=(f,r)=>[...src(f,r).matchAll(/'([^']+)'/g)].map(m=>m[1])
const here=(o,k)=>o.properties[k].enum
const kinds=here(B.node,'type'), reasons=here(S.circuitBreaker,'reason').filter(Boolean)
pair('types',x.NODE_TYPES,kinds)
pair('params',B.node.oneOf.map(i=>i.properties.params.$ref.split('/').at(-1)),kinds.map(k=>k+'Params'))
pair('phases',y.CYCLE_PHASES,S.phase.enum)
pair('reasons',y.RUNTIME_CIRCUIT_REASONS,reasons)
pair('causes',Object.values(l.LIFECYCLE_CIRCUIT.causes),reasons)
pair('outputs',literals(bp,'27'),here(B.operand.oneOf[1],'field'))
pair('operators',literals(bp,'36').filter(k=>k!=='number'),here(B.predicate,'op'))
pair('effects',literals(rt,'271'),here(S.eventLog.properties.pendingEffects.items,'kind'))
pair('attempt',literals(rt,'193-198').filter(k=>k!=='NORMAL'),here(S.attempt,'status'))
pair('lanes',literals(rt,'221,225'),here(S.lane,'status'))
pair('deliveries',literals(rt,'129-131'),here(S.delivery,'status'))
pair('verdict',literals(rt,'151'),here(S.evidence,'sessionVerdict'))
pair('stages',l.BUDGET_WATERMARKS.map(v=>v.stage).concat('UNKNOWN'),here(S.budget,'stage'))
const wanted=B.guardrails.properties.serialGates.const
const models=b.then.properties.supervisor.oneOf
for (const [i,rows] of [['113-114','59-60'],['116','62']].entries()){
 const id=models[i].properties.providerInstanceId.const
 const declared=models[i].properties.model.enum
 pair('blueprint:'+id,literals(bp,rows[0]).filter(k=>k!==id),declared)
 pair('runtime:'+id,literals(rt,rows[1]).filter(k=>k!==id),declared)
 pair('schema:'+id,S.supervisor.allOf[0][i?'else':'then'].properties.model.enum,declared)
}
const checks=[x.BLUEPRINT_SERIAL_GATES,l.LIFECYCLE_SERIAL_GATES.steps.map(v=>v.exclusive)]
console.log({diffs,types:kinds.length,phases:S.phase.enum.length,reasons:reasons.length,ordered:checks.every(a=>JSON.stringify(a)===JSON.stringify(wanted)),codes:g.GRAPH_DIAGNOSTIC_CODES.length,scope:q.SCOPE_PREFLIGHT_LIMITS,receipt:h.STORE_PROTOCOL.receiptIdentity.length})
const [ev,api]=['events','api'].map(spec)
const names=(f,r)=>[...src(f,r).matchAll(/\b(\w+):/g)].map(m=>m[1])

const branch=names(gr,'59-61'), binding=names(ev,'15-18').concat(names(api,'107-109'))
const action=names(st,'69')
const manifest=names(st,'40-83')
const filtered=(v,ks)=>JSON.stringify(Object.fromEntries(Object.entries(v).filter(([k])=>ks.includes(k))))
const mock='mock-placeholder'
const a={nodeId:mock,selectedEdgeIds:[mock],skippedEdgeIds:[mock+'-2']}
const z={nodeId:mock,selectedEdgeIds:[mock+'-2'],skippedEdgeIds:[mock]}
const req={type:'APPROVAL',approvalId:mock,decision:'PENDING',revision:1,actionDigest:mock,scopeDigest:mock,nodeId:mock,attemptId:null}
const other={...req,revision:2}
console.log('branch',minus(branch,manifest),filtered(a,manifest)===filtered(z,manifest))
console.log('approval',minus(binding,action),filtered(req,action)===filtered(other,action))
console.log('pending',minus(h.STORE_PROTOCOL.receiptIdentity,Object.keys(S.eventLog.properties.pendingEffects.items.properties)))
console.log('recover',src(st,'92-100').includes('StoreLocalDecision[]'),src(st,'92-100').includes('StoreIntent'))
const ops=B.predicate.properties.op.enum, lhs=B.operand.oneOf[1].properties.field.enum
const domains=Object.fromEntries([...src(bp,'27').matchAll(/(\w+): ([^;}]+)/g)].flatMap(([,k,v])=>[...v.matchAll(/'(\w+)'/g)].map(m=>[m[1],k])))
const rhs=B.scalar.oneOf.map(v=>v.type)
const triples=lhs.flatMap(a=>ops.flatMap(o=>rhs.map(t=>[a,o,t])))
const legal=triples.filter(([a,o,t])=>domains[a]===t&&(t==='number'||o==='eq'||o==='ne'))
console.log('predicate',triples.length,legal.length,triples.length-legal.length)
const cond=S.budget.allOf.find(v=>v.if.properties?.stage.const==='WARN_75').then
const c=cond.allOf[1].anyOf, sample={calls:1,assistantTurns:1,inputTokens:1}
for(const handoffStatus of ['warn','ok']){
 const warn=handoffStatus===c[0].properties.handoffStatus.const||c[1].anyOf.some(v=>Object.entries(v.properties).some(([k,t])=>sample[k]>=t.minimum))
 console.log({handoffStatus,warn})
}
const conds=S.budget.allOf.slice(1)
const meter=l.LIFECYCLE_BUDGET_POLICY.meters
for(const [i,w] of l.BUDGET_WATERMARKS.entries()){
  const key=conds[i].if.properties.stage.const
  const lower=[null,conds[1].then.allOf[1].anyOf[1],conds[2].then.allOf[1],conds[3].then.anyOf[1]][i]?.anyOf
  const ok=i===0?true:lower.every((v,j)=>v.properties[meter[j]].minimum===w[meter[j]]&&conds[i-1].then.properties[meter[j]].maximum===w[meter[j]]-1)
  console.log(key,w.stage===key,ok)
}
'@ | node --input-type=module -
```

## 范围与会话记录

只新建本报告，未改既有契约、设计文档、模板或其他报告。未运行项目测试、编译器、真实派发、故障注入或外部服务。需由后续实现验证上述中断、审批消费和水位场景；本轮没有证明运行行为。

可核验的真实工程用户轮次：**0**。任务由代理转交，环境和规则注入不计真人轮次，未达到双轮条件，不能报会话通过。服务端精确调用、助手轮次和累计输入未透出；仅按可见调用及读取量估算，未接近预警线。本记录不替代真实计量。
