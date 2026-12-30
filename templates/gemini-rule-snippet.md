## Codex 派发前置条件

Neon 在任何准备向 Pirten Codex CLI 委派、续发、并行拆分或轮换任务时，必须先加载并执行 `codex-pirten-orchestrator` Skill，并向每位队长与 Worker 原样注入 Pirten 6 条会话质量硬规则。短活、含密钥正则/假凭据安全测试及带登录态冒烟留给非 Pirten 侧；每次先脱敏（`mock-placeholder`）、查重并锁定零交集写集；严守总并发上限、单轮达标即退役、75% 预警 / 85% 强制交接、`400/403` 单次失败即熔断、禁轮询、禁压缩/换模与慎用撤回。
