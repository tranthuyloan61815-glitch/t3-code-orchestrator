# pirten-guard v2 审查 04：写集与工具钩子（D / E）

**结论：D 的投影审计和 E 的本地同步协议通过本轮核验；完整的执行前授权暂不具备验收依据。** 现有单测 11/11 通过。下列 BLOCKER 针对按架构启用真实文件操作的前提，不表示本地单测失败，也不对未审查的外层组件下结论。文档行号相对仓库根，代码和测试路径相对 `tools/pirten-guard/`。

## 分级结论与最小建议

1. **BLOCKER（实机启用前）｜会话授权与 Windows 实体核验。** `docs/autonomous-supervisor-architecture.md:142,185,189` 要求按会话绑定仓库根、读写范围，核验父目录、最终实体和打开时身份。E 的 `hooks/tool-policy.mjs:21–31,64–75,93–124` 校验路径文本、补丁两端和参数结构；会话标识只做格式校验，接口未体现与可信策略、文件身份结果的绑定。D 的 `lib/write-scope.mjs:1,23–29,92–103`、`audit-writes.mjs:10` 明确由采集方提供链接标记。D 的正向结论仅针对收到的投影。**建议：** 对接受信执行器的会话策略和打开时身份核验，在有效授权或身份依据缺失时停止执行；用内存桩分别证明符合、不符合和缺失时的决策，实机核验留给授权验收方。
2. **MAJOR｜命令策略与目标契约尚未对齐。** `docs/autonomous-supervisor-architecture.md:190` 约定按目标 shell 语法树识别操作、参数和隔离测试入口。`hooks/tool-policy.mjs:43–62,104–107` 实现固定字符集、整行匹配及空格分词；可识别 `pwd`、两种固定 `git status`、`cat`、`Get-Content` 和限定形式的 `rg`，其余默认拒绝。`test/pre-tool-guard.test.mjs:54–63` 验证的是这个子集。**建议：** 保持默认拒绝，按目标 shell 提供受限解析结果及明确登记的隔离测试入口；若当前里程碑只要求固定查询，在验收项中写明范围并单列后续验收。
3. **MINOR｜上限测试未单独证明长度判定。** `test/write-scope.test.mjs:81–93`、`test/pre-tool-guard.test.mjs:38–42` 的超限输入只有空格，本身也不是一份 JSON，单凭拒绝结果不能区分长度与解析分支。**建议：** 使用同一份可通过的 JSON 加尾随空格补齐至限值，再增加一个字节；成对断言退出码及两个输出流。D 的异常用例同时精确断言固定原因。补充核验已通过，建议纳入回归。

## 已核实的行为

- **路径和归属。** `lib/tasks.mjs:35–48`、`lib/write-scope.mjs:13–20,31–67`、`hooks/tool-policy.mjs:4,15–30` 均执行 NFKC、大小写及分隔符统一。派发比较会去掉末尾斜线；D 保留它以区分目录子树与精确文件。D 逐项核验所有者、移动两端、父子关系、临时写入和净变更（`lib/write-scope.mjs:76–135`）。`test/write-scope.test.mjs:13–78` 覆盖规范化、归属、重解析点等标记；`test/pre-tool-guard.test.mjs:65–93` 覆盖路径、补丁和结构化参数。文本统一与标记校验不能作为 Windows 文件系统实测证据。
- **标准输入和输出。** D 上限 1 MiB，E 上限 256 KiB。均按字节累计，严格解码 UTF-8、解析单份 JSON 并检查重复键。D 通过、审计拒绝、输入错误分别退出 0、1、2，输入异常固定为 `BLOCK_VIOLATION / INVALID_INPUT`（`audit-writes.mjs:14–42`、`lib/write-scope.mjs:138–146`）。E 放行退出 0 且无输出，拒绝退出 0 且标准输出仅为固定的 `PreToolUse / deny / 边界校验未通过` 对象（`hooks/pre-tool-guard.mjs:3–34`、`docs/autonomous-supervisor-architecture.md:173–185`）。核验样本标准错误均为空，无占位内容、异常详情或工具参数回显。
- **证据边界。** `test/pre-tool-guard.test.mjs:19–35` 断言入参不变和本地进程输出，未覆盖 `docs/autonomous-supervisor-architecture.md:193,232` 所列双端模拟对照。建议在集成验收另附放行字节与顺序一致、拒绝无工具副作用的对照结果。

## 验证与限制

Node.js v22.21.0，仓库根目录执行。测试结果只提取汇总；补充样本仅使用 `mock-placeholder` 及其规范化变体，命令文本只交给策略函数判定。

| 检查 | 结果 |
| --- | --- |
| `node tools/pirten-guard/audit-writes.mjs --help` | 退出 0，限值、字段和链接标记说明齐全 |
| `node --test --test-reporter=tap tools/pirten-guard/test/write-scope.test.mjs` | 6/6 通过，无跳过 |
| `node --test --test-reporter=tap tools/pirten-guard/test/pre-tool-guard.test.mjs` | 5/5 通过，无跳过 |
| 内存构造输入，调用两个真实入口并精确比对退出码、标准输出和标准错误 | 10/10 通过：两端各核验等于上限、超限一字节、截断、编码异常，另核验 D 缺失归属和 E 未登记工具 |
| 内存直接调用 `auditWrites`、`allowTool` | 9/9 组通过：规范化归并、基线重复、授权记录四类标记、结构化读取、两种命令入口的固定查询及参数不变性 |

仅审查指定文档、D/E 文件与指定公共模块；`lib/tasks.mjs` 只做静态核对。未建立真实链接，未执行工具事件中的命令，未验证外层执行器、部署状态或实际通信。未修改实现与测试。
