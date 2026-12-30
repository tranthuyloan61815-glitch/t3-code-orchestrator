# Cycle 1 · M00 桥接与运行时复审（Worker 2）

2026-12-30。复查范围仅限 `orchestrator/reviews/cycle-1/summary.md:27、28、30` 的三项 MAJOR。下文 `spec/`、`scripts/` 相对 `orchestrator/`，其余路径相对仓库根。

**按 M00 公开契约验收：关闭 2 项，保留 1 项 MAJOR。** R07 还缺一条跨重启可用的对账附账约定。建议先补齐再冻结该接口。判定依据是后续任务只依赖 M00 的只读接口分开实现（`docs/t3-visual-orchestrator-plan.md:291–293、301–305`），不要求 M00 已有生产执行器。

| 编号 | 原验收条件 | 本轮裁定 |
| --- | --- | --- |
| R04 | 已获许可未送出时熔断，禁止派发；首因唯一，暂停和取消可确认 | MAJOR 关闭。两个先后顺序及保护回执均有明确约定。 |
| R05 | 同号异内容冲突；本地版本变化不拆分原回执，矛盾终局冻结 | MAJOR 关闭。原身份与本次归并条件分离，终局冲突先于重复处理。 |
| R07 | 健康零远端轮询；重复异常仅对账一次，超时不补派 | MAJOR 未关闭。桥接规则齐备，但已用资格与页耗无法按已声明的附账语义独立交付、恢复。 |

## R07：列表已扣页，首次读取前重启

`spec/bridge.ts:70–84、149–183、316–322` 将初始化限制在列表，异常列表与读取都带原请求、尝试、资格引用和原期限；读取另有逐页意图、待确认标志和双游标。规则要求首次请求前原子领取、每页前扣减、换原因或重启不重置，缺页、逾期或歧义冻结。健康轮询与健康看门狗远端调用的声明值均为 0。这与 `docs/t3-visual-orchestrator-plan.md:178–179、186` 一致。

**能区分结果的中断点：** 同一项目、周期、泳道、尝试、原请求及期限，原总页限为 1。路径 A 在领取前中断；路径 B 已领取并扣掉唯一一页，发出异常列表请求后，在任何逐页 READ 意图或游标提交前中断。重启仍在原期限内，同一异常改由 `restart` 唤醒。A 在其余条件满足时可首次领取；B 必须拒绝再领及再发，列表结果不明应冻结。两者均可没有待确认 READ、游标均未推进，且原派发意图相同。这里比较的是契约可解释的业务字段，不假定两份日志逐字节相同。

- `spec/runtime.ts:134–141、270–278` 明示资格由附账证明；`templates/autopilot-state.schema.json:568–577、856–876` 封闭了游标和待确认动作，列表不在动作枚举中。不能拿 `pendingRead` 代替资格。
- `spec/store.ts:92–103、127–135、144–159、165–170、187–219` 中，附账动作是意图、回执或本地决策。没有约定领取与扣页决策、专用原子操作或恢复判据。`CHECKPOINT` 仅列尝试号和摘要，未约定资格键、页限、已扣页号的编码及去重语义；按待确认意图恢复也取不到首次 READ 之前的列表消耗。桥接要求调用方提供 `claimRef`，没有约定哪一方签发并持久化它。私有索引可以实现这一行为，但独立实现方不能只凭现有接口互认。
- **最小修订：** 在项目锁内定义附账的领取与逐页核销，或等价的可恢复原子端口。对项目内四元组绑定原请求、不可变总页限和资格引用；每次比较并持久化下一页号，恢复时仍能拒绝重复领取和已扣页。无需扩展受管快照。复验 A/B，并加两次同时领取、列表耗尽后转读取、到期换原因三组对照，要求仅首次成功、耗尽与逾期均无远端补发。

## R04：开路和发送的先后顺序

`spec/store.ts:30–35、209–214` 将预检限定为预检；`spec/bridge.ts:14–42、119–124` 规定项目内开路提交与不可撤回的发送交接串行。开路先提交时，同一事务撤销未用许可，即使代号不变也不得再发。交接先发生时已单次消费并登记在途。首个提交保留首因，开路只准已绑定的暂停、取消、核验和匹配回执归并，有送达效果的保护动作另取单次许可。`spec/lifecycle.ts:196–214` 约定先冻结、后保护。

`spec/bridge.ts:245–263、286–303、329–345` 区分暂停待确认和已暂停，取消受理仍待可信终态，取消通知带取消及目标两个请求号。`spec/runtime.ts:9–20、125–132、289–300` 允许开路同阶段归并，阶段无后继不妨碍确认。内存枚举开路白名单，三项普通派发、续发、注册均不在内，四项保护与归并均在内。交叉枚举快照中看门狗两个布尔量，开路仅允许 `(enabled,pausePending)=(真,真)/(假,假)`；取消请求和已取消分列（`templates/autopilot-state.schema.json:39–49、375、549–565`）。这是表示能力检查，未测锁、真实发送或取消送达。

## R05：同一条回执在新版本归并

`spec/api.ts:12–16、38–56`、`spec/bridge.ts:44–68、107–117` 与 `spec/store.ts:12–14、23–29、79–103、137–155、202–209` 区分项目内命令键、意图键和回执键。鉴权后先查重复，再验新命令版本。规范内容含方法、目标路径、查询、正文与期望版本；同号异内容为 409。桥接的动作号、动作种类、持有者分别对应存储的动作号、种类、所有者；请求号、版本和代号原样保留。记录键另按项目、周期和记录类型分隔。当前写入条件不替换原六元组。

内存按导出的列名顺序取值，元组用 JSON 数组比较。同号暂停请求只将原因从 `manual` 改为 `maintenance`，请求键相同、规范内容不同，去掉正文列才发生碰撞。原动作版本/代号为 7/2，将归并条件从 8/3 改成 9/4，回执键不变；误将 9/4 写回原身份就拆成两键。意图与回执键不同，确认与失败终局却命中同一回执键，故须先比较结果；对应契约为矛盾冻结核验、相同仅归并一次、未知不补发。未执行真实摘要、数据库去重或 API 请求，也未证明每种 202 响应可完整回放。

## 实跑与复现

在仓库根用 Node.js v22.21.0 执行 `node --disable-warning=ExperimentalWarning orchestrator/scripts/verify-spec.mjs`，退出 0：12 模块、28 个值、88 个类型导出。另在内存对源码逐次只改一处，未改文件，未改动基线通过；20 组变异中拦截 15 组、放过 5 组。表中行号是 `scripts/verify-spec.mjs` 的断言位置，放过项表示脚本缺少该检查，**并非当前源码已有这些错误**。

| 项目 | 拦截的变异（行号） | 仍通过的变异 |
| --- | --- | --- |
| R04 | 改首因 144、改撤销 145、改交接点 146、将暂停白名单键改成派发 154 | 将取消通知的单独 `type: 'cancelled';` 换为占位值、删除暂停成功分支（`spec/bridge.ts:297、263`） |
| R05 | 请求键去项目 163、改动作种类映射 175、改当前版本用途 183、矛盾终局改为归并 185 | 规范内容去正文、交换判重与版本检查顺序（`spec/bridge.ts:52`、`spec/store.ts:13`） |
| R07 | 健康看门狗远端调用改 1（222）、读取允许初始化 224、键加入原因 225、改领取时机 226、改共享页限 228、改超时处置 232、资格引用改可选 236 | 将 `spec/bridge.ts:179` 的 `pendingRead: true` 改为 `false` |

独立键位断言：固定四元组，标识使用 `mock-placeholder`，拼接 `listReasons` 去掉初始化后的 3 项和 `readReasons` 的 4 项，页号依次取 1 至 7。按 `claimKey` 取有序元组后，唯一值为 **1**；加原因后为 **4**，加页号后为 **7**。这能证明键不因原因或页号拆分，不能证明并发时只成功一次。另对存储声明去注释检索领取、核销、页号和页限字段，再核对决策联合、恢复结果和快照枚举，依据见 R07。

以下为已实跑的单点变异复现方式。仓库根 PowerShell 执行，替换三元组即可逐例重跑。示例命中第 145 行；换成 `['bridge.ts','readonly pendingRead: true;','readonly pendingRead: false;']` 则仍通过。源码结构检查与模块加载使用同一份内存变异，进程退出即丢弃。

```powershell
@'
import fs from 'node:fs'
import {registerHooks, stripTypeScriptTypes, syncBuiltinESMExports} from 'node:module'
import {pathToFileURL} from 'node:url'
import assert from 'node:assert/strict'
const [name, before, after] = ['bridge.ts','REVOKE_IN_SAME_COMMIT','mock-placeholder']
const target = pathToFileURL('orchestrator/spec/' + name)
const read = fs.readFileSync
const orig = read(target,'utf8')
assert.equal(orig.split(before).length, 2)
const changed = orig.replace(before, after)
fs.readFileSync = (file,...args) => file?.href === target.href ? changed : read(file,...args)
syncBuiltinESMExports()
registerHooks({load(url,ctx,next) {
  return url === target.href
    ? {format:'module', source:stripTypeScriptTypes(changed), shortCircuit:true}
    : next(url,ctx)
}})
try {
  await import('./orchestrator/scripts/verify-spec.mjs')
} catch (err) {
  if (err.code !== 'ERR_ASSERTION') throw err
  console.log('变异被拦截',err.stack.match(/at (verify\w+) \([^\n]*?:(\d+):\d+\)/)?.slice(1))
}
'@ | node --disable-warning=ExperimentalWarning --input-type=module -
```

`scripts/verify-spec.mjs:8–22、132–188、219–240` 检查声明片段和导出值。未做完整 TypeScript 可赋值性检查、生产并发、崩溃恢复、远端轮询计数或实派验证。R07 是跨模块契约缺口，未声称生产已发生重复请求。可独立确认真实用户工程对话 **0 轮**，未将派发、环境说明或回调算作用户；未达到双轮条件。服务端精确用量未透出，按可见调用和读取量估算低于预警线。
