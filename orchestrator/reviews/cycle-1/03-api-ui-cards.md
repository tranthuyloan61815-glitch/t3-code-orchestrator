# Cycle 1 · 03 API、视图、模板与卡表审查

**结论：清单一致，字段契约未完全一致。BLOCKER 0，MAJOR 4，MINOR 2。** 未发现路由或写集冲突。以下分级针对冻结接口能否支撑规划中的操作；不把尚未实现的服务、拓扑生成器或界面当作本轮缺陷。

依据：`docs/t3-visual-orchestrator-plan.md`（下称“规划”）、`orchestrator/README.md:3,16–21,25,34,38`。下文 `spec/` 均相对 `orchestrator/`。只审查类型、元数据和相关字段来源；未执行工程测试、发起服务请求或修改既有文件。

## 实测与逐项核对

| 对象 | 核对依据（文件及行号） | 结果 |
| --- | --- | --- |
| API | 规划 247–266；`spec/api.ts:9–56,155–168,170–261,263–313` | 14 行方法表展开 27 项，补 `/api/v1` 后与 Operations、API_ROUTES 三方逐项同序且唯一。蓝图 9、校验及目录 7、周期 11。项目上下文、命令去重号和版本条件、异步受理号、四类错误状态及 SSE 两种游标均有声明。 |
| 工作台、编辑器 | 规划 26–50、93–102；`spec/view-models.ts:22–48,50–81` | 项目、基线、模式、模板预览、三种编辑入口、保留草稿、无效 JSON 行列与过期禁发均有表示。模板选择和校验分类见 N1、N2。 |
| 指挥台、审计中心 | 规划 52–68、233–235；`spec/view-models.ts:83–200,202–236` | 4 个公开视图各有对应章节。三项预算区分缺测与零值，支持四种密度、取消待确认冻结、回放及断流禁用、三层证明与重扫导出；部分字段不闭合，见 M1、M2、M4。 |
| 模板 | 规划 35–42、283–285、309；`spec/templates-catalog.ts:1–15` | `quick-fix` 单路快修、`parallel-4` 4 路并行开发 + 串行构建、`unattended-16` 16 路全自动无人值守闭环、`cross-model-review` 多模型交叉审查。名称及顺序 4/4 一致，标识唯一，项和数组均冻结。文档未指定标识字面量。仅有名称和标识，不能据此证明默认拓扑、模拟限制或复制时清理绑定已经实现。 |
| 卡表 | 规划 289–314；`spec/cards.ts:1–40`；`orchestrator/scripts/card.mjs:4,12–13,54–56` | M00–M17 的卡号、顺序、命令中卡号与逐卡原始写集 18/18 一致；M01–M16 标题与表中分号前的交付名逐字一致。M00 及 M17 是段落，分别核实契约入口、最终装配语义。卡与路径数组均冻结。 |
| 路径 | 规划 131、215、293–314；`spec/scope.ts:20–26,73–80` | M00 为 3 文件、2 目录，其余 17 卡各 1 目录。22 项经 NFKC、小写、斜杠统一和完整段拆分后仍为 22 个唯一值；全量 231 对，含 M00 卡内 10 对、跨卡 221 对；相等 0，双向父子 0。全角与反斜杠、逆向父子、同前缀异段、上跳拒绝对照均通过。只测声明路径，未查文件实体、链接别名、历史占位或实际写入。 |

## 问题与最小修复

**BLOCKER：无。** 未见阻止本轮静态核对的缺件或卡表重叠。以下为契约层问题，不推断线上行为。

**MAJOR M1 · 审批快照无法无损投影到审批卡。** 规划 62、195、262、320；`spec/events.ts:14–19`；`spec/api.ts:106–110,121,240–247`；`spec/view-models.ts:144–156`。快照及决策请求允许 `attemptId: null`，卡片只接受字符串；卡片保留了 `actionDigest`，却缺少提交必需的 `scopeDigest`。以已有待批项的快照进入，订阅只收到之后的事件，无法假定旧审批事件在时间线里。最小修复：共用只读审批绑定类型，保留可空尝试、双摘要和审批版本；由服务端另给可见范围与变更摘要。复验：无尝试的待批项重连后可原样提交，任一摘要变化即禁用旧项。

**MAJOR M2 · 审计台无法分栏表达工程完成与会话通过。** 规划 68、233–235、264、312；`spec/api.ts:140–153,254–260`；`spec/runtime.ts:252–267`；`spec/events.ts:35–39`；`spec/lifecycle.ts:69–76,86–92`；`spec/view-models.ts:94–100,208–236`。接口已有统计，终止事件分别给出工程与会话结论，审计视图未承接统计，交接行只给单一 `outcome`。例如同一尝试已退役却仍需真实第二轮，不能用一个枚举同时表示两列；没有交接的终止也不宜依赖交接行。最小修复：视图复用只读统计，审计响应及视图按尝试增加工程结果、会话判定与是否计入通过；服务端按底层会话去重。复验：零终止通过率为 `null`；一例已退役但未达标应为终止 1、通过 0，分栏保留原因。

**MAJOR M3 · 模板和预设写入缺少校验摘要来源。** 规划 42、255–257；`spec/api.ts:65–73,83–95,199–215`。两条创建命令都强制 `validationDigest`，全文仅在两处请求体中出现。校验入参仅接受蓝图，结果不签发该摘要；发布返回的冻结摘要也没有被定义为预设校验结果。按现有公开契约，创建方无法从一次成功校验取得对应凭据。最小修复：提交时由服务端复验并取消该必填字段，或扩展已有校验入口支持蓝图与预设，成功后返回绑定内容与版本的校验摘要。复验：两类对象均可完成校验到创建，内容变更后须重新校验。

**MAJOR M4 · 指挥台无法完整恢复泳道及测试状态。** 规划 54–56、195、311；`spec/api.ts:111–130,140–153`；`spec/events.ts:12,21–28`；`spec/view-models.ts:102–139,175–200`。周期快照有泳道 `status`，但视图泳道只明确取消和阻塞信息，无法直接区分已退役和仍运行的正常泳道。测试事件给出跳过数量，却没有抽屉必填的未覆盖项，审计响应也无此明细。重连时从快照序号之后订阅，不能依赖重放全部历史来猜测。最小修复：泳道承接快照状态，在已有测试证据投影中提供可见未覆盖项，缺测与已核实为空分开表示。复验：仅凭新快照能区分运行和退役；测试明细未知时不显示为全部覆盖。

**MINOR N1 · 工作台选择未绑定具体模板版本。** 规划 31–33、42、93、256–257；`spec/templates-catalog.ts:2–5`；`spec/api.ts:60–61,206–211`；`spec/view-models.ts:28–38`。列表项含版本，选中值仅有 ID；同一模板出现两版时单凭选中值不能定位复制源。团队模板列表也未明示对应蓝图版本如何取得。最小修复：用 `{id, revision}` 标识选择，并明确团队模板与可复制蓝图版本的关联。复验：选旧版后刷新列表仍复制该版。

**MINOR N2 · 变量绑定问题的显示分组未约定。** 规划 49、128、255；`spec/api.ts:83–95`；`spec/view-models.ts:50–61`。接口允许 `binding`，编辑器五类分组中没有同名项，直接透传会丢失类型对应。最小修复：维持文档五组，明确绑定问题归入结构组并保留原分类与字段指针；以缺失必填变量验证定位。两处既有授权分类不计为问题。

## 可复验命令

从仓库根目录用 PowerShell 7 的 UTF-8 管道执行，`node -v` 实测为 `v22.21.0`。以下均在内存中执行，不生成脚本。命令一、二是清单断言，命令三只定位本文讨论的字段，不能代替类型检查或运行验收。

### 一、文档与契约清单

首轮提取误计 Markdown 分隔行；改为跳过表头及分隔行后复验退出码 0：路由 27、视图 4、模板 4、卡 18。视图名称与章节含义、M00 和 M17 的段落语义另以人工核对。

```powershell
@'
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { API_ROUTES } from './orchestrator/spec/api.ts';
import { BUILTIN_TEMPLATES as ts } from './orchestrator/spec/templates-catalog.ts';
import { CARDS as cs } from './orchestrator/spec/cards.ts';
const read = p => readFileSync(p, 'utf8');
const doc = read('docs/t3-visual-orchestrator-plan.md');
const part = (a,b) => {
  const i = doc.indexOf(a), j = doc.indexOf(b, i + 1);
  assert(i >= 0 && j > i);
  return doc.slice(i,j);
};
const routes = [...part('## 5. ', '## 6. ').matchAll(/\x60([A-Z]+) (\/[^\x60]+)\x60/g)]
  .map(([,m,p]) => m + ' /api/v1' + p);
const ops = [...read('orchestrator/spec/api.ts').matchAll(/^  '([A-Z]+ \/api\/v1\/[^']+)':/gm)].map(m=>m[1]);
assert.equal(new Set(routes).size, 27);
assert.equal(routes.length, 27);
assert.deepEqual(API_ROUTES, routes);
assert.deepEqual(ops, routes);
const views = [...read('orchestrator/spec/view-models.ts')
  .matchAll(/^export (?:type|interface) (\w+ViewModel)\b/gm)].map(m=>m[1]);
assert.deepEqual(views, ['WorkbenchViewModel','EditorViewModel','MissionViewModel','AuditViewModel']);
assert.equal([...part('## 1. ', '## 2. ').matchAll(/^### 1\.\d+ /gm)].length, 4);
const names = [...part('| 内置入口 |', '角色库为').matchAll(/^\| ([^|]+?) \|/gm)].slice(2).map(m=>m[1]);
assert.deepEqual(ts.map(t=>t.name), names);
assert.equal(new Set(ts.map(t=>t.id)).size, 4);
assert.equal(names.length, 4);
const table = part('### 6.2 ', '### 6.3 ');
const ids = Array.from({length:18}, (_,n) => 'M' + String(n).padStart(2,'0'));
assert.deepEqual(cs.map(c=>c.id),ids);
assert.deepEqual([...table.matchAll(/run card (M\d\d)\x60/g)].map(m=>m[1]),ids);
const rows = table.split(/\r?\n/).filter(s=>/^(?:M\d\d 独占新增|\| M\d\d \|)/.test(s));
assert.equal(rows.length,18);
cs.forEach(({id,paths,title},i)=>{
  const r = rows[i];
  assert.equal(r.match(/M\d\d/)[0],id);
  assert.deepEqual(paths,[...r.matchAll(/\x60(orchestrator\/[^\x60]+)\x60/g)].map(m=>m[1]));
  if (i>0 && i<17) assert.equal(title,r.split('|')[3].split('；')[0].trim());
});
assert([API_ROUTES,ts,cs,...ts,...cs,...cs.map(c=>c.paths)].every(Object.isFrozen));
console.log({routes:routes.length,views:views.length,templates:names.length,cards:cs.length});
'@ | node --input-type=module -
```

### 二、全量路径对

实测退出码 0：`paths=22, dirs=19, unique=22, pairs=231, across=221, hits=[]`。每对取两个方向的完整段前缀，等长相同也算交集。

```powershell
@'
import assert from 'node:assert/strict';
import { CARDS } from './orchestrator/spec/cards.ts';
function norm(path) {
  const p = path.normalize('NFKC').toLowerCase().replaceAll('\\','/');
  assert(!p.startsWith('/') && !/[:*?<>\x22|\x00-\x1f]/.test(p));
  const parts = p.replace(/\/+$/,'').split(/\/+/);
  assert(parts.every(x=>x && !/[. ]$/.test(x) &&
    !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/.test(x)));
  return parts;
}
const prefix = (a,b) => a.length<=b.length && a.every((s,i)=>b[i]===s);
const overlaps = (a,b) => prefix(a,b) || prefix(b,a);
const sample = norm('orchestrator/apps/api/');
assert(overlaps(sample,norm('ＯＲＣＨＥＳＴＲＡＴＯＲ\\APPS\\api')));
assert(overlaps(norm('orchestrator/apps/api/x'),sample));
assert(!overlaps(sample,norm('orchestrator/apps/api2/')));
assert.throws(()=>norm('orchestrator/../x'));
const paths = CARDS.flatMap(c=>c.paths.map(p=>({id:c.id,parts:norm(p),dir:p.endsWith('/')})));
const hits=[];
let pairs=0, across=0;
for (const [i,a] of paths.entries()) for (const b of paths.slice(i+1)) {
  pairs++;
  if (a.id!==b.id) across++;
  if (overlaps(a.parts,b.parts)) hits.push([a.id,b.id]);
}
const unique = new Set(paths.map(x=>x.parts.join('/'))).size;
const result = {paths:paths.length,dirs:paths.filter(x=>x.dir).length,unique,pairs,across,hits};
console.log(result);
assert.deepEqual(result,{paths:22,dirs:19,unique:22,pairs:231,across:221,hits:[]});
'@ | node --input-type=module -
```

### 三、字段衔接抽查

实测退出码 0：摘要字段只在 210、214 行；审批卡的尝试类型为 `string`，缺 `scopeDigest`；审计视图缺 `counts/engineering/sessionVerdict`；测试事件缺 `uncovered`。此处用字段名定位，结论结合上文源类型及文档要求。

```powershell
@'
import { readFileSync } from 'node:fs';
const read = name => readFileSync('orchestrator/spec/'+name+'.ts','utf8');
const a=read('api'), v=read('view-models'), e=read('events');
const section=(s,from,to)=>{
  const i=s.indexOf(from), j=s.indexOf(to,i+1);
  if (i<0 || j<=i) throw Error('未找到指定片段');
  return s.slice(i,j);
};
const fields=s=>[...s.matchAll(/^\s*(?:readonly )?(\w+)\??:/gm)].map(m=>m[1]);
const missing=(s,names)=>names.filter(n=>!fields(s).includes(n));
const approval=section(v,'readonly approvals:', 'readonly rework:');
const audit=v.slice(v.indexOf('export interface AuditViewModel'));
const tests=section(e,"'test.completed': {","'handoff.recorded': {");
console.log({
  digestLines:a.split(/\r?\n/).flatMap((s,i)=>s.includes('validationDigest')?[i+1]:[]),
  approvalAttempt:approval.match(/attemptId: ([^;]+)/)[1],
  missingApproval:missing(approval,['actionDigest','scopeDigest']),
  missingAudit:missing(audit,['counts','engineering','sessionVerdict']),
  missingTest:missing(tests,['testRef','durationMs','uncovered'])
});
'@ | node --input-type=module -
```

## 会话口径

按规划 233–235，可确认的真实有效工程用户轮次为 **0**。环境和规则注入、代理派发、工具返回不计，未达到真实双轮；本报告仅交付审查证据，不申报会话通过。服务端调用、助手轮次和累计输入精确计量未透出，按可见活动与读取体积估算未接近交接水位。
