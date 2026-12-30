# T3 Code：Neon 编排审查 + Codex CLI（Pirten）合规执行套件

本目录提供一套在 **T3 Code** 中使用的完整方案与本地只读校验工具：由 **Neon（Antigravity / `gemini-4-neon`）** 负责任务分流、派发准入、防重去重、脱敏审核、实质第二轮复查与 75% 交接监管；由 **Codex CLI（`gpt-6.3-astra` / `gpt-6.2-sol`，Pirten）** 专注执行真实端到端工程闭环，确保仅对 Codex CLI 会话严格落实 Pirten 六条高通过率规则。

## 目录结构

```text
.
├── README.md
├── docs/
│   └── neon-codex-pirten-architecture.md        # 完整架构设计、生命周期流程图与 T3 Code 避坑指南
├── templates/
│   ├── codex-agents-pirten.md                   # 追加到 ~/.codex/AGENTS.md 的 Codex 规则块
│   ├── gemini-rule-snippet.md                   # 追加到 ~/.gemini/config/GEMINI.md 的 Neon 触发规则
│   ├── HANDOFF.template.md                      # 标准五节 HANDOFF.md 模板与续接开场白
│   └── neon-skill/
│       └── codex-pirten-orchestrator/
│           └── SKILL.md                         # 部署到 ~/.gemini/config/skills/codex-pirten-orchestrator/
└── tools/
    └── pirten-guard/                            # 零依赖 Node.js ESM 只读合规检查 CLI 与单元测试
        ├── cli.mjs
        ├── lib/
        │   ├── policy.mjs                       # 限额、模型白名单与统一结论结构
        │   ├── safety.mjs                       # 敏感信息扫描（仅报风险类别，不回显原文）
        │   ├── documents.mjs                    # config.toml / AGENTS.md / HANDOFF.md 审计
        │   ├── tasks.mjs                        # 派发预检、短活识别、指纹查重与路径范围冲突检测
        │   └── session.mjs                      # 会话双轮/15次活动/75%预警/硬违规综合审计
        ├── fixtures/                            # 已脱敏示例输入
        └── test/                                # node --test 自动化单元测试
```

## 快速验证 CLI 与测试

需要 Node.js 20+（零第三方依赖）：

```powershell
# 1. 运行全部自动化单元测试
node --test "tools/pirten-guard/test/*.test.mjs"

# 2. 用脱敏夹具测试 4 个子命令
node tools/pirten-guard/cli.mjs audit-config --config tools/pirten-guard/fixtures/config.toml --agents templates/codex-agents-pirten.md
node tools/pirten-guard/cli.mjs audit-handoff --handoff tools/pirten-guard/fixtures/HANDOFF.md
node tools/pirten-guard/cli.mjs check-dispatch --task tools/pirten-guard/fixtures/task.json --registry tools/pirten-guard/fixtures/registry.json
node tools/pirten-guard/cli.mjs audit-session --session tools/pirten-guard/fixtures/session.json --registry tools/pirten-guard/fixtures/registry.json
```

退出码约定：
- `0`：`PASS`
- `1`：`KEEP_NEON` / `NEED_SECOND_TURN` / `HANDOFF_NOW` / `BLOCK_VIOLATION`
- `2`：`INVALID_INPUT`（参数、文件或字段结构不合法；不会回显文件路径或输入原文）

## CLI JSON 字段约定

1. `task.json`（`check-dispatch --task`）：
   - `prompt`（string）：脱敏后的派发任务正文
   - `scope`（string[]）：独占相对路径列表（如 `["src/export", "test/export"]`）
2. `registry.json`（`check-dispatch --registry` / `audit-session --registry`）：
   - 数组元素包含必填 `status`（`reserved` | `active` | `closed` | `frozen` | `handed_off`）与 `scope`（string[]），以及 `taskHash`（64 位 sha256）和/或脱敏后的 `prompt`。
   - 调用 `audit-session` 时，传入的 `registry` 应排除当前会话自身记录，仅保留其他历史与并发任务。
3. `session.json`（`audit-session --session`）：
   - 必填计数：`userTurns`、`assistantTurns`、`toolCalls`、`calls`、`inputTokens`（非负安全整数）
   - 必填布尔：`sameSession`、`compacted`、`historyModified`、`automationFailed`、`evidenceComplete`
   - 必填元数据：`provider`（`"pirten"`）、`models`（非空字符串数组）、`taskHash`（64 位 sha256）
   - 可选字段：`handoffStatus`（`"ok"` | `"warn"` | `"rotate_required"`）

## 全局部署清单（按需手动执行，本工具包不会自动修改家目录）

1. **配置 Codex CLI（`~/.codex/`）**：
   - 将 `templates/codex-agents-pirten.md` **追加**到 `C:\Users\<你>\.codex\AGENTS.md`（保留原有中文语言规则，勿覆盖）。
   - 编辑 `C:\Users\<你>\.codex\config.toml`，在第一个 `[table]` 之前补上顶层键：
     ```toml
     approvals_reviewer = "user"
     ```
     并确认 `[model_providers.pirten]` 中已启用 `wire_api = "responses"` 与 `supports_websockets = true`。
2. **配置 Neon 编排器（`~/.gemini/config/`）**：
   - 复制 `templates/neon-skill/codex-pirten-orchestrator/SKILL.md` 到 `C:\Users\<你>\.gemini\config\skills\codex-pirten-orchestrator\SKILL.md`。
   - 将 `templates/gemini-rule-snippet.md` 追加到 `C:\Users\<你>\.gemini\config\GEMINI.md`（如同时维护 `AGENTS.md` 则同步追加）。
3. **验证脱敏配置投影**：
   - 切勿直接把包含 `experimental_bearer_token` 的原始 `config.toml` 贴进对话或日志；先抽取出不含认证字段的投影副本，再运行 `audit-config` 验证返回 `PASS`。
