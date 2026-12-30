# 方案 B · Worker 3：G↔H 状态机功能核验

**结论：** 绑定账本时，HTTP 和 WebSocket（WS）的三轮正常业务均按顺序完成，先占位再发送，确认使用原始输出片段。确认前失败会冻结且序号不增。发现 1 项 **P2 条件性一致性问题**：若回执回调也属于确认条件，账本推进和检查点可见的时机偏早。回调失败后两通道均停派，未观察到重复发送或继续受理。另有 1 项 P3 收尾语义说明。

## P2：回调未通过时，账本已提交本轮

- **位置与约定。** `docs/autonomous-supervisor-architecture.md:215,218` 要求单会话单在途、确认后推进、断线未确认时冻结。`proxy/server.mjs:90–106` 先执行 `ledger.confirm`，再等待 `onReceipt` 且要求返回 `true`；`proxy/history.mjs:246–270` 在前一步已写入输出与回执、清空待确认项并允许生成检查点。架构没有明确回调是否参与最终确认。下文 `proxy/`、`test/` 均相对 `tools/pirten-guard/`。
- **实测。** 首轮输出合法，暂停回调：通道仍为 `BUSY`，客户端尚未收到终态，账本已是 `ready`、序号 1、回执 1、历史项 2、检查点可取。回调返回 `false` 或拒绝其 Promise 后，两通道均为 `CIRCUIT_OPEN / MISSING_RECEIPT`，账本 `frozen`、序号仍为 1、回执仍为 1、无待确认项、检查点此时不可取。终态交付 0 次。回调等待期发生并发、断开、超时或主动停止，序号也保留为 1；迟到的成功回调没有交付终态。
- **影响与最小修复。** 若回调承担确认或持久化职责，调用方在它成功前就能观察到已确认快照。建议账本先校验输出并暂存候选结果，保持 `pending`，待回调成功并复核当前轮次归属后再提交；失败则冻结在上一确认序号。不能单纯把回调挪到输出校验之前。若上游合法终态就是唯一提交点，应明确回调只负责通知，将通知失败与缺回执分开记录，并断言冻结时保留已确认序号。是否有外部组件在此窗口保存检查点，未核验。
- **现有用例边界。** `test/proxy-transport.test.mjs:60–72,145–156,164–220,239–252` 可见带账本的三轮和缺输出用例；`:491–503,576–596` 中回调拒绝或挂起的场景没有绑定真实账本，无法判别上述序号变化。建议两通道都补上回调等待中和失败后的快照、检查点与交付次数断言。

## 双通道核验记录

**约定与接线。** 架构第 3 层第 211、215、218、220 行。判定器按本轮快照构造意图（`proxy/policy.mjs:34–78,129–146`；`proxy/history.mjs:180–201`）。通道取得所有权并在异步判定后复核，再复制批准字节并占位（`proxy/server.mjs:41–88`；`proxy/history.mjs:230–243`）。HTTP 在 `proxy/http.mjs:128–164` 发送，WS 在 `proxy/websocket.mjs:231–266` 发送。两者共用 `proxy/http.mjs:19–45` 提取 `output.raw`；账本按输出项原始字节入账（`proxy/history.mjs:126–163,246–265`）。回写完成才释放本轮（`proxy/http.mjs:99–125`；`proxy/websocket.mjs:214–228`；`proxy/server.mjs:108–114`）。

**实测结果。** “发送”指内存上游收到应用消息；“交付”指向内存客户端写终态，不含本地错误通知。各异常场景均从独立空白会话开始。

| 场景 | HTTP 与 WS 的观测 |
| --- | --- |
| 用户输入 → 按上一回执追加工具结果 → 全前缀加新输入 | 各发送 3 次，序号依次 1、2、3，历史项数 2、4、5，待完成调用数 1、0、0；每轮发送时均已是 `pending`，完成后 `READY`。 |
| 输出含空格、转义和换行 | HTTP 的 SSE 与 WS 的输出数组字节均与合成原片段相同，历史项摘要与原始项一致；通用回调第二参数仅含通道、编号、状态。HTTP 单独验证了非流式 JSON 和 SSE 尾标记。暂停客户端写完成时仍为 `BUSY`，释放后才为 `READY`。 |
| 判定挂起后同通道或跨通道并发 | `CONCURRENT`，发送 0 次；迟到的许可未占位，账本冻结、无待确认项。 |
| 已发送、尚未确认时并发或断开 | 分别为 `CONCURRENT`、`DISCONNECTED`，发送 1 次、交付 0 次，序号 0。 |
| 缺原始输出；完全没有终态 | 前者均为 `MISSING_RECEIPT`。后者 HTTP 流结束为 `MISSING_RECEIPT`，WS 对端断开为 `DISCONNECTED`。均发送 1 次、回调 0 次，序号 0。 |
| 占位后触发计时器或主动停止 | 前者 `CIRCUIT_OPEN / TIMEOUT`，后者 `STOPPED` 且无熔断通知；均冻结、序号 0、交付 0 次。触发的是内存计时器回调，未测真实耗时。 |
| 合法终态后回调挂起 | 两通道均出现上文 P2 窗口。对照组释放为 `true` 时均只交付 1 次，序号 1，恢复 `READY`。 |

**待确认项如何收尾。** `proxy/server.mjs:32–38,53–58,120–126` 清除通道局部引用并取消当前轮；`proxy/history.mjs:204–225,268–271` 的冻结只改阶段。实测在占位后、确认前失败，账本保留待确认意图，已确认历史和回执数仍为 0，检查点为空。另在账本层验证：占位期间再次判定得到 `REQUEST_PENDING`，从待确认快照恢复得到冻结状态，冻结后迟到的确认返回 `false`。这与 `test/proxy-history.test.mjs:216–249` 的预期一致；保留下来的意图不代表可续发。

**P3（契约说明）：空闲关闭。** HTTP 完成即释放所有权，随后关闭不改变 `READY`。WS 完成只清忙标记，原连接仍持有会话；模拟其后断开得到 `DISCONNECTED`、账本冻结，保留已确认序号 1。见 `proxy/server.mjs:27–36,108–114`、`proxy/http.mjs:136–141`、`proxy/websocket.mjs:91,102–115,207–224`。这符合长连接断连熔断约定。建议说明 WS 的 `READY` 指原连接可开始下一轮，并以空闲关闭用例固定预期。

## 脱敏复现与限制

Node.js v22.21.0，工作区根目录，纯内存。只使用 `mock-placeholder` 合成业务文本，后续回执编号加轮次后缀。按下方相同方法读取指定代码段，用字段检查、断言及调用上限桩替代范围外依赖。扩展核验取 `proxy/http.mjs:5–46,58–153,158–167`，用内存发送函数衔接 `forward`；取 `proxy/websocket.mjs:202–268`，用内存两端回调替代握手与网络。用 Promise 控制判定、回执及写完成时序。只静态对照指定测试，未运行会监听端口的套件。未验证真实依赖、网络、握手、帧传输、持久化或生产路由。

下方为已执行的 P2 最小复现，仅取两通道共享的判定、占位、终态投影与确认函数。在 PowerShell 将代码作为单引号多行字符串传给 `node --input-type=module -`，无需落盘。输出列依次为通道、通道状态、账本阶段、序号、回执数、有待确认项、有检查点。

```js
import {readFileSync} from 'node:fs';
import {isUtf8} from 'node:buffer';
import {createHash} from 'node:crypto';
import {isAsyncFunction} from 'node:util/types';
import {setImmediate as tick} from 'node:timers/promises';
const src=(name,a,b)=>readFileSync('tools/pirten-guard/proxy/'+name+'.mjs','utf8')
  .split(/\r?\n/).slice(a-1,b).join('\n').replace(/^export /gm,'');
const requireInput=x=>{if(!x)throw Error('mock-placeholder')};
const exactFields=(v,keys,opt=[])=>requireInput(v && typeof v==='object'
  && !Array.isArray(v) && keys.every(k=>Object.hasOwn(v,k))
  && Object.keys(v).every(k=>keys.includes(k)||opt.includes(k)));
const api=Function('isUtf8','createHash','isAsyncFunction','requireInput','exactFields','limits',
  ['"use strict";',src('history',5,273),src('policy',5,150),src('server',10,128),
   src('http',5,46),'return {createLane,createLedger,inspectEnvelope,projectEvent}'].join('\n')
)(isUtf8,createHash,isAsyncFunction,requireInput,exactFields,{calls:100});
const v='mock-placeholder', pack=x=>Buffer.from(JSON.stringify(x));
for(const transport of ['http','websocket']){
  const cfg={transport,cycleId:v,laneId:v,attemptId:v,sessionRef:v,policyVersion:v};
  const ledger=api.createLedger({...cfg,blank:true}), gate=Promise.withResolvers();
  const lane=api.createLane({ledger,maxBytes:4096,timeoutMs:10000,onReceipt:()=>gate.promise,
    inspectEnvelope:b=>api.inspectEnvelope(b,{...cfg,history:ledger.snapshot(),classify:()=>'allow'})});
  const trace=()=>{
    const s=ledger.snapshot();
    console.log(transport,lane.status().state,s.phase,s.sequence,s.receipts.length,
      !!s.pending,!!ledger.checkpoint());
  };
  const session=lane.attach(transport,()=>{});
  session.begin();
  const request={input:[{role:'user',content:v}]};
  if(transport==='websocket')request.type='response.create';
  if(!await session.inspect(pack(request)))throw Error(v);
  trace();
  const event=api.projectEvent(pack({type:'response.completed',response:{
    id:v,status:'completed',output:[{role:'assistant',content:v}]}}));
  const job=session.confirm(event);
  await tick();trace();
  gate.resolve(false);
  await job;trace();
  lane.stop();
}
```

两通道逐行观测到相同的六列状态（省略首列通道名）：

```text
BUSY pending 0 0 true false
BUSY ready 1 1 false true
CIRCUIT_OPEN frozen 1 1 false false
```

服务端精确调用及令牌计数未透出；按可见操作与读取量估算，未接近交接预警。以上熔断状态均为内存模拟结果。
