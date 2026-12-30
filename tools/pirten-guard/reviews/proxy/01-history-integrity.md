# 方案 B 审查 01：历史完整性与字节幂等性

**结论：在指定模块与内存桩范围内通过。** 未发现已确认条目被改写、模型输出进入内容分类器、重复映射改变字节或同一待发包漂移仍被账本接受的情况。跨轮核对以每个 JSON 条目为单位，**不包含条目之间的分隔空白**。发现一项 P3 测试覆盖缺口。此次结果不足以确认客户端能够保存并重放净化后的唯一版本。

## 约定与实现

依据 `docs/autonomous-supervisor-architecture.md:208–220`。下文路径均相对 `tools/pirten-guard/`。行号为本次核对的版本。

| 契约 | 代码证据与边界 |
| --- | --- |
| 先确认历史，再分类新增文本（215–216 行） | `proxy/history.mjs:126–162,246–261` 校验回执输出结构并保存条目摘要与调用关联。`proxy/policy.mjs:43–76` 核对最后回执或逐项核对旧前缀，只有新增项进入 `targets`。不透明指不送入内容分类、不解释参数或密文语义；JSON 解析和字段结构检查仍会发生。 |
| 仅替换获准的完整值，其他字节保持原样（217 行） | `proxy/history.mjs:19–38,43–47,81` 用字节偏移切片；`proxy/policy.mjs:81–108,111–146` 拼接原始区间，重新投影，核对目标、间隙及尾部并复扫。幂等比较固定策略和同一未推进快照，不重复提交回执。 |
| 已确认历史与本次待发包分别核对（218 行） | `proxy/history.mjs:194–200,230–243` 为本次批准的整包计算摘要，`begin` 复核，`confirm` 才推进序号。`proxy/server.mjs:70–85,90–102` 复制批准字节，接入账本时先占位，再交付，终态输出交账本。`proxy/http.mjs:42–45` 取原始输出数组片段。 |
| 先收齐再判定（211、220 行） | `proxy/http.mjs:59–96,143–163` 缓冲完整请求并原样交付批准字节，流事件原始字节与解析载荷分开。`proxy/websocket.mjs:51–99,214–225,237–266` 收到末片后才交付应用消息，发送判定后的字节。后者为静态证据。 |

## 实测与分级

使用 Node.js v22.21.0，命令入口为 `node --experimental-vm-modules --input-type=module -`。仅将许可范围内的模块源码装入内存，未改写模块。公共策略依赖不在读取范围，用内存桩核对必需和可选字段，调用上限设为 100；HTTP 出口用内存事件对象代替。所有正文、标识均为 `mock-placeholder` 及其合成变体。只比对断言和计数，无监听或网络请求。

1. **通过｜三轮与幂等。** HTTP / WebSocket 应用格式 × 默认放行 / 已批准的确定性替换 × 第二轮全量 / 增量，共 8 组。首轮用户提交 3 段文本（两段可替换），回执含 reasoning 和 function_call；次轮提交工具结果，回执含 assistant；第三轮重放已确认条目并追加占位文本。24 次主判定中 8 次按预期改写、16 次原样通过。逐包与独立构造的预期 Buffer 相等，输入未改变；每次在占位前再判定一次，24/24 满足 `R(R(x)) = R(x)`，待发记录也相同。三轮序号均在确认后依次达到 1、2、3。
2. **通过｜不透明字段。** assistant 正文、调用参数、reasoning 摘要与内容放入和待替换文本相同的标记，密文字段仅用占位串。逐次比对分类输入及复扫顺序，只出现新增 user 与 function_call_output。全量回放及终态事件的输出切片均与预期字节相同；快照序列化未出现占位串。这只证明受测快照，不代表已审计全部日志。
3. **通过｜HTTP 分块。** 对同一组三轮样本分别整块、逐字节传入公开的 `serveHttp`，同时拆分含多行数据的 SSE 回执。6 轮共 1,284 个请求块，仅在完整请求后各判定一次，6 个模拟出口正文与 6 个返回事件流均逐字节相等。会话适配器为桩，使用实际判定器与账本。
4. **有限通过｜WebSocket 应用消息。** 三包长 279、194、886 字节。在全部 1,356 个内部切点分为两段，用 `Buffer.concat` 重组再判定，其中 22 个切点在 UTF-8 字符内部、25 个紧跟反斜杠；输出及待发记录均与整包相同。重组由夹具完成，未实测 WebSocket 帧读取、握手或末片前行为。

| 字节差异发生处 | 实测结果 | 判读 |
| --- | --- | --- |
| 前 5 个已确认条目各自首个冒号后多一个空格，两种通道格式 | 10/10 返回 `HISTORY_MISMATCH`，分类 0 次 | 语义相同也须保留条目内部字节。 |
| 将旧条目中的 Unicode 转义换为等价字符，或对带有内部排版的整包重新序列化 | 4/4 返回 `HISTORY_MISMATCH`，分类 0 次；原样基线 2/2 通过 | 漂移发生在条目内，不能依靠重新编码恢复历史。 |
| 跨轮只改变数组项之间的换行和缩进 | 2/2 通过，保留各自分隔空白，整包摘要不同 | 见 `proxy/history.mjs:43–47,64–81`、`proxy/policy.mjs:48–57`。符合第 215 行逐项核对；不能据此声称整个历史数组连同间隔都被跨轮锁定。 |
| 同一包判定完成后、账本占位前追加一个尾空格 | 2/2 的 `begin` 返回 false，账本冻结，确认序号保持 2 | 本次整包摘要覆盖尾部空白。仅为内存账本状态，不是传输失败。 |

**P3｜真实判定链缺少跨转义切点的组合断言。** `test/proxy-transport.test.mjs:145–155,164–209` 使用真实判定器与账本，切在汉字内部；同文件 257–270、289–306 行虽切开了反斜杠与 `u`，但判定桩直接返回原字节。`test/proxy-history.test.mjs:65–90,105–130,147–165,295–318` 分别覆盖三轮、不透明字段、幂等和前缀漂移。**最小修复**：给第一组真实账本用例增加一个切点参数，在首轮已有的 Unicode 转义中间拆包；两个通道分别用新账本跑完三轮，复用原有整包和回执断言，并核对分类序列与整包基线一致。无需据此修改代理逻辑。

**未知。** 未读取公共策略实现，未运行仓库的网络测试；未验证真实客户端的持久化、线上路由及生产日志。三个替换前提只在合成选项中置真（`proxy/history.mjs:96–105`），并不构成启用替换的实证。

## 最小脱敏复现

在仓库根目录将下段作为 UTF-8 标准输入交给上述 Node 命令。此缩小样本复核不透明前缀、工具结果整值替换、同快照幂等、分隔空白及占位前漂移；不包含上面的全部计数。实测依次输出 `http 通过`、`websocket 通过`。

```js
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {isUtf8} from 'node:buffer';
import {isAsyncFunction} from 'node:util/types';
import {isDeepStrictEqual as same} from 'node:util';
const check=x=>{if(!x) throw Error('核验未通过')};
const exactFields=(v,r,o=[])=>check(v && r.every(k=>Object.hasOwn(v,k)) &&
  Object.keys(v).every(k=>[...r,...o].includes(k)));
const modules=new Map();
for(const [id,obj] of Object.entries({
  '../lib/policy.mjs':{exactFields,limits:{calls:100}},
  'node:crypto':{createHash},'node:buffer':{isUtf8},'node:util/types':{isAsyncFunction}
})) modules.set(id,new vm.SyntheticModule(Object.keys(obj),function(){
  for(const [k,v] of Object.entries(obj)) this.setExport(k,v);
}));
for(const f of ['history','policy']){
  const mod=new vm.SourceTextModule(readFileSync('tools/pirten-guard/proxy/'+f+'.mjs','utf8'));
  modules.set('./'+f+'.mjs',mod);
  await mod.link(id=>modules.get(id));
  await mod.evaluate();
}
const {createLedger}=modules.get('./history.mjs').namespace;
const {inspectEnvelope}=modules.get('./policy.mjs').namespace;
const m='mock-placeholder', v=m+'\\u4e2d\u{1f600}', b=s=>Buffer.from(s);
const a='{"role":"assistant", "content":"'+v+'"}';
const r='{"type":"reasoning", "encrypted_content":"'+m+'"}';
const c='{"type":"function_call", "name":"'+m+'","call_id":"'+m+'","arguments":"'+v+'"}';
const u='{"role":"user","content":"'+m+'"}';
const t=x=>'{"type":"function_call_output","call_id":"'+m+'","output":"'+x+'"}';
for(const transport of ['http','websocket']){
  const cfg={cycleId:m,laneId:m,attemptId:m,sessionRef:m,policyVersion:m,transport,blank:true,
    mode:'deterministic-redact',redactionApproved:true,replayVerified:true,clientStoresSanitized:true};
  const l=createLedger(cfg), seen=[];
  const pack=(items,sep=', ')=>b('{'+(transport==='http'?'':'"type":"response.create",')+
    '"input":['+items.join(sep)+']}\r\n');
  const run=x=>inspectEnvelope(x,{...cfg,history:l.snapshot(),classify(text,field){
    seen.push(field);return text===m?'allow':'replace-field';
  }});
  const first=run(pack([u]));
  check(first.ok && l.begin(first) && l.confirm({requestId:first.pending.requestId,
    sequence:1,responseId:m,output:b('['+[r,c,a].join(',')+']')}));
  const prefix=[u,r,c,a], raw=pack([...prefix,t(v)]), expected=pack([...prefix,t(m)]);
  seen.length=0;
  const d=run(raw);
  check(d.ok && d.bytes.equals(expected) && same(seen,['function_call_output','function_call_output']));
  check(same(d,run(d.bytes)));
  seen.length=0;
  check(run(pack([u,r,c,a.replace(':',': '),t(v)])).reason==='HISTORY_MISMATCH' && !seen.length);
  const other=run(pack([...prefix,t(v)],',\n'));
  check(other.ok && other.bytes.equals(pack([...prefix,t(m)],',\n')));
  check(!l.begin({...d,bytes:Buffer.concat([d.bytes,b(' ')])}) && l.snapshot().phase==='frozen');
  console.log(transport,'通过');
}
```
