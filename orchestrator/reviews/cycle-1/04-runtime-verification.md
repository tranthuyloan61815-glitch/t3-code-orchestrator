# Cycle 1 · 04 离线运行审计

2026-12-30，Windows PowerShell，仓库根目录，Node.js v22.21.0（`node --version` 退出 0）。先检查 `orchestrator/scripts/card.mjs` 再运行。下文除另标外，路径相对 `orchestrator/`。只读名单固定为本轮 12 个叶子契约及允许的入口与说明；未加载聚合入口、队长校验器、外部依赖或其他卡源码。

## 判定和最小修复

| 级别 | 证据与影响 | 最小处理 |
| --- | --- | --- |
| BLOCKER（首次运行时，待队长复核） | `scripts/card.mjs:56–59,94–99`：受限执行 M00 退出 1，动态导入无法解析 `./verify-spec.mjs`，未到离线成功分支。已存在但未放行的 `spec/blueprint.ts` 在同一权限下报访问被拒，错误类别不同。此项阻塞当次验收，不能据此判定队长最终交付缺失。 | 队长确认同目录校验器就位并执行非空断言，从仓库根按 `README.md:29,34` 运行 `node orchestrator/scripts/card.mjs M00`；确认断言执行且退出 0 后关闭。不要吞掉导入异常或用空模块替代校验。 |
| MAJOR | 在 12 个契约的原生加载、类型依赖和运行依赖中未发现此级缺陷。 | 无需改动契约。 |
| MINOR | `scripts/card.mjs:55` 的用法示例相对包目录；按 `README.md:29` 在仓库根调用时照抄提示会指向根下的 `scripts/`。10 组无效参数均返回这一示例。 | 提示补充“在 orchestrator 目录执行”，或按调用目录生成脚本相对路径。 |

## 参数与退出码

`package.json:5,7,10` 和 `README.md:25–36` 对应原生 ESM 入口。卡号来自 `spec/cards.ts:2–30`。下表为各 Node 子进程的实际退出码；外层核验器匹配预期失败时仍返回 0。

| 方式及输入 | 退出码 | 触发位置或边界 |
| --- | --- | --- |
| 真实入口：无参数、单个空串、M99、m00、M0、M00 尾空格、M00 首空格、--help、M00 M01、M01 M01 | 各 1 | `scripts/card.mjs:53–55,96–98`，均命中精确单卡用法提示。 |
| 真实入口：M00 | 1 | 首次为第 57 行模块未解析。权限只放行入口、包元数据及卡表；若校验器随后就位，复验可能改为权限拒绝。 |
| 真实入口：M01 至 M17，逐一运行 | 各 1 | 第 63 行进入第 11–23 行目录检查，文件系统权限拒绝；不能归因为目录不存在，也不代表后续测试已执行。 |
| 关闭原生类型剥离，传 M99 | 1 | 第 4 行导入卡表先报 `ERR_UNKNOWN_FILE_EXTENSION`，未到参数校验。 |
| 内存桩：M00 空校验器且无编译器 / 校验器抛错 | 0 / 1 | 第 57–59、96–98 行。只检验导入结果传播，空桩不证明任何契约断言。 |
| 内存桩：M01 目录不存在 / M17 空目录 / M01 含链接 / M01 有测试文件但缺依赖 | 各 1 | 分别命中第 20、66、30、69 行，校验了错误类别。 |

未执行第 38–51、71–90 行的真实编译器、临时目录写入和 Vitest 流程；未运行包管理器或其他项目测试。仓库根 `docs/t3-visual-orchestrator-plan.md:291–293` 所述后续装配验收不在本轮范围。

## 契约导入与循环检查

每个模块用独立 Node 进程原生 `import()`，只放行该文件及包元数据。12 个进程均退出 0。另用 `registerHooks` 旁观模块解析，用 `stripTypeScriptTypes` 检查剥离结果并按源码的单行 `import type` 建图。20 条类型边、0 条叶子间运行边，深度优先遍历覆盖 12 个节点，均无环。入口第 4 行对卡表是值依赖，第 57 行是条件动态依赖，均不计为叶子间的边。

| 文件及定位 | 类型依赖（省略扩展名） | 运行导出数 |
| --- | --- | ---: |
| `spec/api.ts:1–7,313` | blueprint、graph、scope、runtime、bridge、events、templates-catalog | 1 |
| `spec/blueprint.ts:2,170` | 无 | 2 |
| `spec/bridge.ts:1–2,7,12` | blueprint、runtime | 2 |
| `spec/cards.ts:2` | 无 | 1 |
| `spec/events.ts:1,50,69` | runtime | 2 |
| `spec/graph.ts:1,3` | blueprint | 1 |
| `spec/lifecycle.ts:1,4–158` | runtime | 7 |
| `spec/runtime.ts:2,10,230` | 无 | 3 |
| `spec/scope.ts:1,4,11` | blueprint | 2 |
| `spec/store.ts:1,4` | runtime | 1 |
| `spec/templates-catalog.ts:7` | 无 | 1 |
| `spec/view-models.ts:1–6,22,64,175,208` | blueprint、graph、scope、runtime、events、templates-catalog | 0 |

`view-models.ts` 只导出类型和接口，空运行命名空间符合预期。依赖方向符合 `README.md:7–19`，未见回引聚合入口。此图按当前写法提取，若未来使用多行导入或再导出，需要相应扩展检查。导入成功不证明类型可赋值。

## 原生类型剥离对照

12 个文件均未见枚举、命名空间或参数属性。显式开启 `--experimental-strip-types` 的独立内存样例中，普通枚举、常量枚举、包含运行值的命名空间、构造器参数属性各退出 1（`ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX`，需要转换才能运行）；纯类型命名空间、显式字段加构造赋值、`as const satisfies` 各退出 0。新增值集合可沿用 `spec/runtime.ts:2–21` 常量与类型方式，参数属性改为显式赋值。`tsconfig.json:14–17` 的可擦除语法约束不能替代编译器实跑。

## 可复验命令

从仓库根在 PowerShell 运行下列内存命令。先看各子进程分类，再看 `$LASTEXITCODE`。合并核验器允许 M00 在队长文件就位后转为权限拒绝；它不放行或执行该文件，也不把拒绝当成验收通过。

```powershell
node --version
@'
import {spawnSync} from 'node:child_process';
const p='orchestrator/scripts/card.mjs';
const permit=['--permission',...[p,'orchestrator/package.json','orchestrator/spec/cards.ts'].map(f=>'--allow-fs-read='+f)];
import {readFileSync} from 'node:fs';
import {registerHooks,stripTypeScriptTypes} from 'node:module';
import {strict as assert} from 'node:assert';
const run=args=>spawnSync(process.execPath,[...permit,...args],{encoding:'utf8'});
const cases=[[],['M99'],['m00'],['M0'],['M00 '],['--help'],['M00','M01'],['M01','M01'],[''],[' M00']];
for (const args of cases) {
 const r=run([p,...args]);
 assert.equal(r.status,1); assert(r.stderr.includes('node scripts/card.mjs M00'));
}
for(let i=0;i<=17;i++){
 const id='M'+String(i).padStart(2,'0'), r=run([p,id]);
 const denied=r.stderr.includes('Access to')||r.stderr.includes('ERR_ACCESS_DENIED');
 const missing=r.stderr.includes('Cannot find module')&&r.stderr.includes('verify-spec.mjs');
 console.log(id,r.status,{denied,missing});
 assert.equal(r.status,1); assert(denied||(!i&&missing));
}
const ctl=run(['--input-type=module','-e',"await import('./orchestrator/spec/blueprint.ts')"]);
assert.equal(ctl.status,1); assert(ctl.stderr.includes('ERR_ACCESS_DENIED'));
const off=run(['--no-experimental-strip-types',p,'M99']);
assert.equal(off.status,1); assert(off.stderr.includes('ERR_UNKNOWN_FILE_EXTENSION'));
for(const [id,kind,msg] of [
 ['M00','ok','\u79bb\u7ebf\u6a21\u5f0f'],
 ['M00','fail','mock-placeholder'],
 ['M01','absent','\u672c\u5361\u76ee\u5f55'],
 ['M17','empty','\u672c\u5361\u6ca1\u6709\u6d4b\u8bd5'],
 ['M01','link','\u4e0d\u5141\u8bb8\u94fe\u63a5'],
 ['M01','deps','TypeScript \u548c Vitest']
]){
 const stub="const kind='"+kind+"';"+`
 import fs from 'node:fs';
 import {registerHooks,syncBuiltinESMExports} from 'node:module';
 registerHooks({resolve(s,c,next){
   if(s!=='./verify-spec.mjs')return next(s,c);
   const code=kind==='fail'?"throw Error('mock-placeholder')":"export {}";
   return {shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent(code)}
 }});
 fs.existsSync=f=>kind!=='absent'&&!String(f).includes('node_modules');
 fs.lstatSync=()=>({isDirectory:()=>true});
 fs.readdirSync=()=>kind==='empty'?[]:[{name:'mock-placeholder.test.ts',
   isDirectory:()=>false,isFile:()=>true,isSymbolicLink:()=>kind==='link'}];
 syncBuiltinESMExports();`;
 const preload='data:text/javascript,'+encodeURIComponent(stub);
 const r=run(['--import',preload,p,id]);
 const match=(r.stdout+r.stderr).includes(msg);
 console.log(id,kind,r.status,match,r.stderr?.match(/ERR_\w+/)?.[0]??'-');
 if(!match||r.status!==(kind==='ok'?0:1))process.exitCode=1;
}
const names='api blueprint bridge cards events graph lifecycle runtime scope store templates-catalog view-models'.split(' ');
for (const name of names) {
 const path='orchestrator/spec/'+name+'.ts';
 const probe="const m=await import('./'+process.argv[1]); console.log(Object.keys(m).length)";
 const r=spawnSync(process.execPath,['--permission','--allow-fs-read=orchestrator/package.json','--allow-fs-read='+path,'--input-type=module','-e',probe,path],{encoding:'utf8'});
 console.log(name,r.status,r.status===0?Number(r.stdout):r.stderr?.match(/ERR_\w+/)?.[0]);
 if (r.status!==0) process.exitCode=1;
}
const deps=new Map(), runtimeEdges=[], seen=[], stack=[];
const loc=n=>'orchestrator/spec/'+n+'.ts';
const urls=names.map(n=>new URL('./'+loc(n),import.meta.url).href);
const hook=registerHooks({resolve(s,c,next){if(urls.includes(c.parentURL))runtimeEdges.push([c.parentURL,s]);return next(s,c)}});
for(const n of names){
 const src=readFileSync(loc(n),'utf8');
 const imports=[...src.matchAll(/^import type .*? from '\.\/([a-z-]+)\.ts'/gm)];
 const edges=imports.map(m=>m[1]);
 if(edges.some(e=>!names.includes(e)))throw Error('target');
 deps.set(n,edges);
 const js=stripTypeScriptTypes(src,{mode:'strip'});
 const extra=/(?:^|\s)(?:import\s*(?:\(|\{|\*|\w|['"])|export\s+[^;\n]*?\sfrom\s+|require\s*\()/m.test(js);
 const invalid=/\b(enum|namespace|constructor|module)\b/.test(src);
 console.log(n,edges.join(','),extra,invalid);
 if(extra||invalid)process.exitCode=1;
 await import(urls[names.indexOf(n)]);
}
function visit(n){if(stack.includes(n))throw Error('cycle');if(seen.includes(n))return;stack.push(n);for(const t of deps.get(n))visit(t);stack.pop();seen.push(n)}
names.forEach(visit);
console.log(seen.length,[...deps.values()].flat().length,runtimeEdges.length);
if(runtimeEdges.length)process.exitCode=1;hook.deregister();
const samples={
 enum:'enum E { A }',
 constEnum:'const enum E { A }',
 valueNamespace:'namespace N { export const x = 1 }',
 typeNamespace:'namespace N { export type T = string }',
 parameterProperty:'class C { constructor(public x: string) {} }',
 field:'class C { x: string; constructor(x: string) { this.x=x } }',
 erased:'export type T = string; export const x = [1] as const satisfies readonly number[]'
};
for (const [name,src] of Object.entries(samples)) {
 const r=spawnSync(process.execPath,['--permission','--experimental-strip-types','--input-type=module-typescript','-e',src],{encoding:'utf8'});
 const code=r.stderr?.match(/ERR_\w+/)?.[0];
 console.log(name,r.status,code??'-');
 const bad=['enum','constEnum','valueNamespace','parameterProperty'].includes(name);
 if (bad ? r.status!==1||code!=='ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX' : r.status!==0) process.exitCode=1;
}
'@ | node --disable-warning=ExperimentalWarning --input-type=module -
$LASTEXITCODE
```

本工作线程可见 0 轮可独立确认的真实用户业务对话；环境、规则注入及代理派发均未计入。服务端头、精确上游调用数和累计输入令牌未透出，按可见工作量估算未至预警线。未改动入口、契约或其他报告。
