# T3 可视化编排：M00 契约工作区

本目录先冻结类型、可枚举的元数据和离线检查入口。M01–M16 分别实现自己的包或视图，M17 最后装配。契约通过不代表已经具备真实派发、持久化、审批、计量或停止能力。

## 模块依赖

下表每一行只允许依赖右栏模块。内部跨文件引用一律用 `import type { ... } from './模块名.ts'`，不得从聚合入口回引。每个文件声明自己的命名导出，不在叶子模块转导。常量和类型使用相同的数据源，运行时不执行 I/O。

| 模块 | 允许依赖 | 公共边界 |
| --- | --- | --- |
| blueprint | 无 | NODE_TYPES、NodeType、Blueprint、BlueprintNode、BlueprintEdge、Scalar、编解码与变量 |
| graph、scope | blueprint | GraphDiagnostic、ScopeConflict；图和范围各自独立诊断 |
| runtime | 无 | CYCLE_PHASES、CyclePhase、AutopilotState；严格对应周期快照 |
| store、lifecycle | runtime | 日志、锁与租约；水位、退役、交接与熔断 |
| bridge、events | blueprint、runtime | T3Bridge、EventEnvelope；协议与投影分别建模 |
| api | blueprint、graph、scope、runtime、bridge、events、templates-catalog | API_ROUTES、ApiContract；只暴露项目命令与已过滤结果 |
| cards、templates-catalog | cards 无依赖；模板仅可依赖 blueprint | CARDS、CardId、BUILTIN_TEMPLATES、TemplateMetadata |
| view-models | blueprint、graph、scope、runtime、lifecycle、events、api、templates-catalog、cards | 工作台、编辑器、指挥台、审计中心的只读状态 |
| index | 上述所有模块 | 对外统一命名导出，供各卡消费 |

蓝图的版本放在资源外壳。运行时用冻结版本叠加事件，暂停、审批与返工等信息写入独立投影；不能修改原快照结构。示例待填值统一使用 `mock-placeholder`，真实启动前必须替换并重新检查。

## 从仓库根目录验收

使用 Node.js 22.18 以上、支持原生剥离类型的运行时。以下入口不下载依赖：

```powershell
node orchestrator/scripts/verify-spec.mjs
node orchestrator/scripts/card.mjs M00
pnpm --dir orchestrator run card M00
node --test "tools/pirten-guard/test/*.test.mjs"
```

前两条可直接离线运行，第三条是第二条的包管理器入口。M00 用非空的契约断言验收；本地装有 TypeScript 时，卡号入口还会执行编译器检查。原生剥离只验证语法和模块加载，不能证明类型可赋值。第四条独立回归既有护栏。

每次只接受一个精确卡号。M01–M16 仅检查映射到的本卡源码和测试，M17 是最后的独占装配卡。后续卡需要工作区本地的 TypeScript 与 Vitest；脚本不自动安装，目录缺失、依赖不全、没有执行测试或测试失败都会以非零状态退出。测试在卡内运行，关闭共享缓存和覆盖率，临时目录为卡内的 `.tmp/`。M17 验收还需串行执行上面的护栏回归。

任务卡写集以规划第 6.2 节为准。M00 保留锁文件归属，本轮未安装依赖，不生成锁文件。本说明属于本轮交付说明，不扩展后续卡的写入范围。
