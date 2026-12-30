# T3 Code 子智能体编排系统：14 个项目的交互与架构调研

调研日期：2026-12-30。对象：产品、交互、前端、编排服务与本地执行器负责人。范围：7 个编码工作台或调度器，7 个可视化编排或调试平台。T3 Code 上游与画布库只作技术对照，不计入 14 个样本。

## 1. 执行摘要与核心结论

**建议先交付能处理异常的运行看板，再交付可选的蓝图编辑器。** 用户想让几路智能体同时改代码时，第一步应该是选仓库、目标和验收方式。只有想改变角色分工、依赖关系或人工决策点时，才需要画图。启动后，界面首先回答三件事：哪一路在等我，哪些改动可能冲突，哪些结果已经可以合并验证。

样本暴露出一个产品空白：**通用画布太重，纯 CLI 看板自定义太弱**。前者要求用户自己把工作树、并发互斥和串行验收拼成节点，后者往往把这些规则留在脚本或命令参数里。Gas Town 已有角色与队列，Sim 已有持久暂停，两边并非没有交集；缺口在于把这些能力收进同一个本地仓库工作流，让用户不用先设计调度器。这是针对 T3 使用场景的判断，不代表全市场都缺此能力。

1. **一张图管分工，一张表管现场。** 参考 A3 的待处理提示、A7 的事件回放和 B7 的图与聊天切换。蓝图只画一次“并行实现”，执行时再展开 1–16 条泳道，避免每次换人都改图。
2. **隔离文件副本还不够。** A3 明示合并仍可冲突，A4 将工作树创建拆成可核验步骤，A6 将集成交给专门角色。T3 应先占用独占写集，再建工作树，最后锁定同一版本串行验收。
3. **让模板、表单和源码共享一份定义。** B5 的团队拖拽与 JSON 切换、B2 的局部试跑值得结合。模板开箱可用，复杂配置可审查；运行所依据的版本固定，编辑草稿不改变在途任务。
4. **把人工决定放在动作发生前。** B1 有超时分支，B2 能按工具拦截，B3 区分恢复与同意。T3 要让审批指向一个具体动作和一版变更，明确区分暂缓、拒绝、允许以及失效。
5. **工程返工、预算接力、系统故障分开处理。** 前者处理最小缺陷，接力要求停旧和重新准入；传输或证据故障停派。界面只提供当前允许的动作，避免通用“重试”造成重复执行。

**本地基线。** 根目录 README 描述的是 Neon 负责登记与复核、只读校验工具辅助决策；自主监管架构提出经授权后由非 Pirten 的唯一 Supervisor 接管登记、派发、接力和集成。本文以后一种形态为设计目标。未启用委托时保留 Neon 原有确认点；下文的控件、状态机衔接和验收指标均为建议，不表示本机已具备运行能力。

## 2. 全景横向对比矩阵

**读表方法。** 编号对应第 5 节的官方入口和源码快照。按任务入口、分支控制、运行干预、代码隔离四个问题选样，保留已退出维护但有独特交互的案例。项目名称链接到官方仓库；B7 另列托管界面文档。技术栈列前端在前、服务或本地运行时在后。许可按所查版本与目录列示，不推及同名云服务或后继产品。

- **灵活度**：“基础”主要能换执行程序或参数；“中”可配工作区、脚本或集成；“高”可组合角色、路由、门禁或工具。分别写出已核实的能力，不假定每项都支持。
- **门槛**：低指能从图形入口或现成模板直接试跑，中指需先准备 CLI、连接或运行环境，高指需掌握角色体系或编写执行图。为文档路径判断，未做计时实验。没有核实模板的项目列出实际入口。
- **仓库**：“原生”表示第一方管理 Git 工作树；“外接”表示所查入口未证实原生创建、关联与回收这一整套能力。自托管、能调用终端或能访问 Git 服务均不自动算作原生隔离。

| 项目与官方链接 | 定位及状态 | 核心视图 | 自定义灵活度 | 上手与运行干预 | 本地仓库 / Worktree | 前端 / 后端或运行时 | 许可 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| A1 [Vibe Kanban](https://github.com/BloopAI/vibe-kanban) | 编码工作区；托管云已关 | 工作区、Diff、预览；自托管看板 | 中：模型、推理档位、计划模式、准备脚本 | 中：选仓库和分支启动，行内反馈、合并 | 原生；一个工作区可含多仓工作树 | React、Vite / Rust、Axum、Tokio | Apache-2.0 |
| A2 [Claude Squad](https://github.com/smtg-ai/claude-squad) | 终端并发管理 | TUI 实例列表、预览与 Diff 切换 | 基础：CLI 程序及参数 | 中：快捷键接入、暂停、恢复；暂停可能提交变更 | 原生；分支、工作树与 tmux 会话 | Bubble Tea / Go、tmux | AGPL-3.0 |
| A3 [Paradev（原 Superset）](https://github.com/ParadevAI/Paradev) | 并行编码桌面端；已改名 | 状态侧栏、聊天或终端、Diff | 中：多 CLI、插件、SDK、MCP | 中：新建工作区，等待提示、选行回传、查看检查 | 原生；按任务建分支和工作树，合并仍可能冲突 | React、Electron / tRPC、Node.js、SQLite | MIT（仓库） |
| A4 [Emdash Classic](https://github.com/generalaction/emdash) | 本地和远程开发桌面端 | 任务、对话、终端、Diff 和 CI | 中：提供商、生命周期脚本、工单接入 | 中：检测 CLI，从工单启动；支持的提供商可恢复 | 原生；本地或 SSH，分阶段创建与核验 | React、Electron / TypeScript、SQLite、PTY | Apache-2.0 |
| A5 [Crystal](https://github.com/stravu/crystal) | 桌面方案对照；已停更 | 项目树、多个面板、差异与脚本输出 | 中：多会话、启动脚本、工作树位置 | 中：一次建立多个会话，切面板看结果 | 原生；也可多个智能体共用一棵树 | React、Vite / Electron、SQLite | MIT（仅 Crystal） |
| A6 [Gas Town](https://github.com/gastownhall/gastown) | 多角色 CLI；官方优先发展 Gas City | 任务批次、角色状态、合并队列 | 高：角色、运行时、任务编组、验证规则 | 高：配置项目和角色后派发，交接、处理冲突 | 原生；执行者和集成者各有工作树 | CLI、Bubble Tea / Go、Beads、Dolt | MIT |
| A7 [Overstory](https://github.com/jayminwest/overstory) | 多运行时协调；已归档 | 网页、TUI、跨路时间线、错误聚合 | 高：能力分工、运行时适配、合并流程 | 高：初始化后派发，可追踪单路、停止和回放 | 原生；独立工作树，队列归并 | 网页与终端 / TypeScript、Bun、SQLite | MIT |
| B1 [Dify](https://github.com/langgenius/dify) | 应用与工作流平台 | 工作流画布、试运行、表单 | 高：模型、工具、条件、循环、人工输入 | 低：市场模板；审批、退回和超时各有出口 | 外接；应用可自托管 | React、reactflow 11 / Python、Flask | Apache-2.0（所查快照） |
| B2 [n8n](https://github.com/n8n-io/n8n) | 通用自动化与 AI 工具编排 | 节点图、执行记录、分步调试 | 高：触发器、代码、子流程、逐工具审批 | 低：套用模板、固定测试数据、运行单步、批准或拒绝 | 外接；工作流导入不分配工作树 | Vue、@xyflow/vue 2 / TypeScript、Node.js、Express | Sustainable Use License；企业部分另许可 |
| B3 [Sim](https://github.com/simstudioai/sim) | 可持久执行的自动化平台 | 块画布、并行容器、运行追踪 | 高：路由、并行、人工表单、API 与代码 | 中：草稿试跑、按暂停点恢复、定位失败块 | 外接；桌面端可访问获准目录和终端 | Next.js、@xyflow/react / TypeScript、PostgreSQL、Drizzle | Apache-2.0；apps/sim/ee 为企业许可 |
| B4 [Flowise](https://github.com/FlowiseAI/Flowise) | Agentflow V2；仓库已归档 | 控制流图、共享状态、对话 | 高：条件、循环、主管与执行者、子流程 | 中：连接节点后试跑，人工输入可暂停和分流 | 外接；自托管服务 | React、reactflow 11 / Node.js、Express | Apache-2.0 为主；企业目录及指定文件商用许可 |
| B5 [AutoGen Studio](https://github.com/microsoft/autogen) | 多智能体原型；仓库已归档 | 团队关系图、JSON、试验场 | 高：团队、模型、工具、终止条件 | 低：从组件库选团队，改配置、试跑并查看用量 | 外接；团队配置不分配代码工作区 | React、@xyflow/react / Python、FastAPI、AutoGen | 代码 MIT；文档 CC BY 4.0 |
| B6 [Langflow](https://github.com/langflow-ai/langflow) | 可视化 AI 应用开发 | 组件画布、交互试验场、日志 | 高：Python 组件、模型、工具、MCP、Webhook | 低：从模板起步，检查单组件输出、调试对话 | 外接；本地运行或导出 JSON | React、@xyflow/react / Python、FastAPI | MIT |
| B7 [LangSmith Studio / LangGraph](https://github.com/langchain-ai/langgraph) | 状态图开发与调试服务 | 图模式、聊天模式、线程与检查点 | 高：代码定义状态、条件和中断；调试图不等同拖拽编辑器 | 高：本地服务接图后查看状态、响应中断、回溯 | 外接；可连本地 Agent Server | 托管 Web 界面，画布库未确认 / LangGraph Python 或 JS、Agent Server | LangGraph 核心 MIT；不推定覆盖 Studio |

**同一动作在两组里含义不同。** A 组 7 个样本都有第一方工作树机制，其中 Crystal 还允许共用；B 组 7 个样本的所查入口均未证实完整工作树生命周期。B 组有 6 个项目可直接定位画布组件：3 个导入 `@xyflow/react`，2 个导入 `reactflow`，1 个导入 `@xyflow/vue`。第 7 个是托管调试界面。统计只描述这个目的性样本，不用于推断市场占有率、运行性能或产品成熟度。

## 3. 关键交互与架构模式深度拆解

### 3.1 可视化形态选型：画布编辑蓝图，泳道看板和事件时间线管理运行

**什么时候值得打开画布？** 只有改变“谁可以在什么条件下做下一步”时才用。A1 的工作区创建和 A3 的侧栏足够完成日常发起与监看；B7 说明同一条运行可以有不同信息密度；B4 区分控制连线和数据引用，能减少为传值而画的边。建议将二者组合为以下两个入口，共用右侧详情。

| 场景 | 默认显示 | 主要操作 | 不能由视图决定的事 |
| --- | --- | --- | --- |
| 首次启动 | 模板卡、必填项、预检摘要 | 选模板、查看阻塞、启动 | 模板不得自行扩大授权 |
| 修改分工 | 左侧节点库、中间蓝图、右侧属性 | 拖入角色、设置条件、比较版本 | 草稿不直接改运行实例 |
| 单路运行 | 一条紧凑进度带，下方直接显示 Diff 和断言 | 查看原因、回到原任务 | 终端静默不代表完成 |
| 2–4 路 | 每路一行，按阶段分列；下方显示选中路的时间线 | 筛选失败、比较改动、定位依赖 | 拖动卡片不能伪造通过 |
| 5–16 路 | 固定行序、按并行组折叠，顶部列出待我处理、阻塞与预算预警 | 键盘切路、只看异常、展开某次尝试 | 收起或筛选不改变执行优先级 |
| 集成与复核 | 全局独占门单列，显示检验版本、结果和授权 | 看失效原因、生成差量返工或确认获准动作 | 单路测试通过不等于整体验收 |

**一对多映射。** 蓝图只画“规划 → 并行组 → 汇合 → 复核 → 串行验收”，按需插入人工门。一个并行组在运行时展开多条路；接力给原路增加一次尝试，不再增加蓝图节点。画布上点并行组，把看板过滤到该组；看板点“定位蓝图”，打开本次运行绑定的只读版本。返回时保留滚动位置、过滤条件和选中尝试。默认不同时铺满两块大画布。

**时间线回答原因。** 全局流只列状态变化、首个异常、待批动作与证据失效，连续进度合并；逐路流按尝试分段，展开后看改变的相对路径、断言、退出类别、用量和授权范围。将日志放在详情面板，长列表虚拟滚动；不要让每个输出片段触发全图重排。图标、文字与颜色一起表达状态，键盘可从待办跳到证据再回原位。

**一次四路演练（设计示例）。** 三条路已交回各自的验收证据，第四路等待人审。首页显示“3 路证据齐备，1 路待复核，集成未开始”。点击待办，左侧仍保留其余三路，右侧直接显示本次变更和失败断言。若复核时基线改变，原按钮失效并说明原因；若只是另一条路重复送达完成事件，计数仍是 3。用户不用打开四份聊天记录才能判断下一步。

### 3.2 自定义灵活性：一份 Blueprint，三种编辑深度

**从现成项目里取舍。** B1 可将应用导出再导入，且草稿与发布版有区别；B2 支持复制局部节点和 JSON，单步执行可能连带运行前置节点；B5 允许在团队图与 JSON 间切换；B6 把高级参数放在组件检查面板。T3 可以沿用其编辑方式，但需要把“编辑”“模拟”“实际派发”分开。

1. **模板入口。** 默认展示“单路修复”“按模块并行实现”“只读复核”“本地回归与冒烟”。初次只填目标、允许范围、验收方案，基线从所选仓库解析。卡片标注预计路数、会写入的范围、需哪些人工决定和是否允许本地提交。准备完成后一个主按钮启动；预检不通过时，同一位置显示“查看冲突”或“补充证据”。
2. **画布与属性。** 节点限定为任务、并行组、汇合、条件、人工门和串行验收。角色是任务的预设，模型和工具是属性，测试结果是证据，只有执行依赖才画线。条件使用受限的字段、比较符和枚举；要求显式处理未命中、拒绝、超时和缺测，缺测不能流向成功。普通边组成有向无环图（DAG），返工次数由外层状态机限制。
3. **专家编辑。** 以带版本的规范化 JSON 为运行输入，YAML 仅作另一种编辑与交换格式。解析时拒绝重复键、未知字段、未知节点和任意可执行表达式；检查端口类型、环、孤立节点、不可达分支、范围重叠及越权能力。错误同时标记源码字段和画布节点；无法无损表示的扩展禁止静默删除。坐标与折叠状态另存，拖动节点不改变语义版本。保存前给出“新增写入、模型变化、门禁变化”的差异摘要。

下例是**模板参数片段**，用于讨论字段边界，不是现有 CLI 输入，也不能直接派发。数值和枚举是设计选项，待填内容统一为 `mock-placeholder`。

```json
{
  "schemaVersion": 1,
  "template": "mock-placeholder",
  "inputs": {
    "goal": "mock-placeholder",
    "scope": ["mock-placeholder"],
    "acceptance": "mock-placeholder"
  },
  "maxParallel": 4,
  "routeProfile": "mock-placeholder",
  "join": "allRequired",
  "approval": { "onTimeout": "hold", "onReject": "returnToPlan" },
  "trigger": "manual",
  "allowLocalCommit": false
}
```

**模板市场与插件。** 首版只做内置和团队模板库，提供搜索、收藏、复制、版本差异和回滚到草稿。模板清单声明适用仓库、所需能力、输入类型、测试入口、版本和变更记录。导入只创建草稿；预览展开后的任务数量与权限差量，未绑定的工具不可运行。后续插件只注册经允许的输入输出模式、能力标识与显示组件，执行由受控适配器完成，模板不能夹带可直接运行的脚本。

**变量和模型路由。** 目标、相对路径、测试计划、上一步的结论均为带类型的变量。通过选择器引用，展开后先预览、扫描并核对摘要；未解析的引用阻止派发。角色只引用能力档案，控制面在准入时核对实际可用路由和授权。跨模型分工发生在不同获准角色之间；采用本地目标策略时，Supervisor 走非 Pirten 通道，执行路固定为获准的 Codex CLI 模型与推理档位，存量会话不换模型。能力目录不能证明实际调用路径，缺证据时不启动。

**触发与调试。** 默认手动；另行授权后才启用 Webhook 或定时触发。外部通知只带事件标识，控制面校验来源、去重并读取可信任务定义，不直接接受外部提示、路径或命令。计划触发与异常看门狗分开：前者创建待准入计划，后者只做失联对账。预演用脱敏固定输入显示并行展开、依赖、潜在冲突与预期门禁，不调用模型、不写仓库，不把模拟通过计为真实结果。

### 3.3 操作便捷性：从一键启动到定向返工

| 角色卡 | 默认职责和可见内容 | 产出与硬边界 |
| --- | --- | --- |
| Planner（规划） | 将目标拆成可独立验收的范围，显示依赖与冲突 | 计划草案及验收条件；不授予派发权 |
| Implementer（实现） | 只在获准写集内修改并运行隔离测试 | 相对路径、差异摘要、测试与残余问题；禁止再委派 |
| Reviewer（复核） | 在指定版本只读检查改动与证据 | 按位置列阻断项与理由；不代表人批准，也不自行修复 |
| SmokeTester（冒烟） | 串行门内由 Supervisor 控制的隔离执行器完成 | 返回场景断言与分类；不向工作路传递登录材料或原始日志 |

角色卡描述职责，不强制创建四个模型会话。短任务可由 Neon 完成，确定性检查可直接运行。用户选择“按模块并行实现”时，系统按可独占的任务数、可用槽位、策略上限取最小值；输入 16 表示上限，不要求拆足 16 份。

**运行中的动作必须给出确切后果。** A2 的暂停路径可能先提交再移除工作树；B3 的 Human 块可以一直等待，恢复时仍须检查决定；B7 的中断恢复会从节点开头重新执行。直接照搬这些按钮，很容易引起重复写入或误判。建议采用以下契约：

| 用户动作 | 立即反馈 | 成功凭据或失败处理 |
| --- | --- | --- |
| 暂停派发 | 停止新增派发，列明仍在执行的路 | 已知在途继续按原约束运行；无单路挂起能力时不展示“已暂停执行” |
| 取消单路 | 显示“停止请求已送达”或“送达未知” | 可信终态到达前不释放写集，不提交、不清理工作树 |
| 审批或退回 | 显示目标动作、受影响路径、基线、变更摘要、有效期 | 同意只对该版本和动作生效；拒绝回规划，超时保持阻塞，旧回执不得放行 |
| 查看 Diff 与测试日志 | 默认定位第一个失败断言，并列出关联变更和最近一次通过版本 | 仅在获准本地界面展开已扫描的差异和日志片段；其他视图只收分类、计数和证据引用 |
| 接力 | 显示预警原因、五节交接进度、停旧证明与剩余差量 | 交接审计通过、停旧已证实、基线可达且独立差量重新准入后，才转交范围；新尝试独立计量，不复制旧会话历史 |
| 定向返工 | 预填失败断言、最小相关范围、关联依赖和要重验的门 | 一键生成返工计划；不盲目重放整图，不复活已退役会话 |

**返工示例。** 四路各自单测通过，合并后的回归发现一处接口不一致。将失败断言关联到改动双方，先展示两路的接口差异；能确定归属时只创建一份独立缺陷，归属有争议时返回规划。其他路保留历史记录，不重复派发。实现修好后，集成版本已变，必须重新跑全套串行门。工程问题在健康会话内可自纠；集成返工同周期至多两轮，耗尽即停止。传输、派发、自动续接、计量或历史连续性异常不提供工程重试入口。

### 3.4 控制面：让视图与实际执行一致

T3 上游架构描述了事件、持久化读模型、命令回执和待执行动作在同一事务内提交；事件回放窗口有界，提供商一轮结束后检查点还可能在路上。A4 的工作树创建会合并同一项在途请求，A6 把执行者退役和集成拆开，B3 将暂停记录与恢复队列分开。结合本地目标，建议明确四个不变量：

1. **同一次运行只有一位决策者。** 用户界面提交意图；T3 提供线程、运行、工作区和工具事实；Supervisor 持有本项目的准入、互斥、预算与集成状态。优先复用可用的 T3 事件接口。若为独立服务，用本地持久意图与回执对账，不假定两个服务能共用数据库事务。无正式委托时决策仍归 Neon。
2. **一条泳道可有多次尝试。** 蓝图用 `blueprintRevision + nodeId`；运行用 `cycleId + laneId + attemptId`，再关联 `taskId → childThreadId → runId → sessionRef`。一次续发保留自己的映射，未确认的标识留空。点开历史尝试时保留当时版本；线程、运行和底层会话不能互当主键。
3. **同一动作不得重复发起，结果未知就冻结。** 持锁核对版本与租约代次，保存请求号、写集占位和派发意图；释放短锁后执行，按请求号归并回执。双击只显示同一在途项。正常运行由完成、预算或阻断事件唤醒，前端不循环查询线程。断线重连先取快照和序号再补增量，超出回放窗口重取可信快照；缺失关键证据时停派并有界对账。迟到事件仅补历史，不能重开已终止路。回放重建视图，不能再次派发、提交或代批。
4. **写集、基线、验收证据同时成立才放行。** 先查任务指纹、规范化相对路径、父子目录、别名和生成物，再原子占位。工作树来自确认过的提交，不能假定已带入主目录的未提交修改。隔离不足时禁止并行；范围冲突先重划或排队。写入时检查归属，重命名核对两端，终态再核对实际变更。全部路退役且无未结动作才锁定 `checkedTree`，串行完成构建与回归、冒烟、已授权的本地提交；没有提交授权标为跳过。任一步发生漂移，旧证据失效。

**预算显示采用本地设计值。** 调用次数、助手轮次、累计输入令牌分别显示，任一项先达到阈值即执行更严格动作。75 / 75 / 187500 预警并冻结扩展；85 / 85 / 212500 强制停旧交接；100 / 100 / 250000 硬停。上游预警或强制停止信号可以提前触发，缺测不估填。85% 为升级设计，不能假定旧校验工具已实现。工程验收、会话审计和人工授权是三个独立字段，自动通知不计为真实用户参与。

### 3.5 前端可视化生态选型：React Flow 起步，按图复杂度切换布局

**推荐 `@xyflow/react` 配 `@dagrejs/dagre`，保留 `elkjs` 布局适配器。** T3 上游 Web 客户端已使用 React；B3、B5、B6 的主编辑组件都提供了直接可读的接入范例。React Flow 负责节点、端口、选择、连线与视口，布局库只计算位置和可选路径，调度与权限仍归服务端。B6 同时声明新旧包，但主画布导入新包，说明判断库选型必须追到组件入口。

| 选项 | 适配点 | 代价与边界 | T3 决策 |
| --- | --- | --- | --- |
| React Flow + Dagre（均 MIT） | 角色卡复用 React 组件，适合扁平有向图；可在测量尺寸后按层次排列 | Dagre 不负责边路由，跨组连线时子图布局有已知限制 | 首版；并行组先折叠为复合卡，用户主动整理时排版 |
| React Flow + ELK（elkjs 为 EPL-2.0） | 支持分层、多端口、子图和边路由，可交给 Web Worker | 需映射端口、折线和坐标系，处理异步结果过期与包体成本 | 出现嵌套组、跨组边或正交路由需求时按需加载；丢弃旧版本计算结果 |
| Rete.js（核心 MIT） | 节点插件、多个渲染器与数据流、控制流处理，适合通用可执行节点环境 | 若同时在浏览器运行图引擎，需维护两份条件与执行语义 | 仅在独立的可视编程产品方向重新评估 |
| AntV X6（MIT） | HTML 与 SVG、MVC 图模型、框选、对齐、扩展和跨框架组件 | 编辑器图模型与 React 状态间要维护适配层 | 若重点变成图纸级编辑、复杂形状或跨框架复用，优先复评 |
| 自研 SVG | 静态概览、微型时间线，绘制和样式可精确控制 | 命中检测、平移缩放、连线吸附、键盘导航、撤销都要维护 | 仅作只读小图；不承担主编辑器 |

**实现界线。** 节点位置按蓝图版本单独保存，自动布局只在新建、导入或显式整理时执行，保留固定位置。运行面板使用普通表格或列表，按单路订阅摘要；时间线独立分页。画布只接收节点汇总和选中项，不订阅所有原始输出。比较布局效果时使用同一批扁平图、跨组图和多端口图，记录遮挡、交叉、整理耗时与键盘可达性；没有实测前不设想某个路数必然要求 ELK。

## 4. 对 T3 子智能体编排系统的直接借鉴清单

### 4.1 值得吸收的 8 项设计

| 优先级 | 借鉴对象 | 产品动作与建议验收标准 |
| --- | --- | --- |
| P0 | A1、A4 的工作区入口 | 模板卡直接预检；首次用户不打开画布即可识别冲突，看到可启动的实际路数 |
| P0 | A3 的注意力提示、A7 的追踪 | 从待处理计数一次定位具体尝试，再一次看到关联差异和失败断言；不打开其他路的对话 |
| P0 | A3、A4 的工作树机制 | 占位先于创建；两个父子范围竞争时最多一个获准。占位依据写集，不能用分支名代替 |
| P0 | A6 的独立集成角色 | 所有工程路退役后才进唯一集成门；基线变化自动作废旧结果，未授权不能提交 |
| P0 | B1、B2、B3 的人工门 | 待办附目标、摘要、期限和后果；拒绝、失效、重复点击均不产生获准动作 |
| P1 | B5、B6 的组件与源码编辑 | 同一草稿在表单、图和 JSON/YAML 往返后语义等价，布局变化不产生业务差异 |
| P1 | B2、B3 的局部调试 | 固定脱敏输入预演受影响路径，标明会重验的依赖；实际返工必须重新满足准入 |
| P1 | B7 的状态查看、A6 的退役机制 | 在同一路查看新旧尝试和交接证据；回放、重连及重复回调产生零次额外派发 |

### 4.2 必须避开的 5 个反模式

1. **节点过细。** 把每次提示、每条命令和每个输出都连成边，图随日志增长。只画调度边界，细节进属性和时间线。
2. **把写集冲突留给用户处理。** 工作树分开仍可能修改同一逻辑路径、占同一端口或写同一生成物。预检分配资源，写入时核对，集成前再查。
3. **失败一律重试。** 工程缺陷、预算不足和未知派发结果混为一谈，会重复计费或并发写入。区分有限返工、停旧接力和全局熔断。
4. **前端提前宣告成功。** 点击取消就释放占位、看到完成就允许合并、重连用旧事件覆盖新结果。以持久回执、当前版本和可信终态为准。
5. **把恢复当授权，把草稿当运行版。** 恢复回调或模板更新不应改变已审查的操作。绑定动作、快照与证据，过期后重新判断。

### 4.3 建议验证顺序

先用本地模拟事件做只读看板，再接命令回执与串行门，最后放开蓝图编辑、团队模板和外部触发。以下是产品验收计划，本次调研没有运行这些场景。

- **1 路：** 从模板预演到人工拒绝再到终态，核对实际写入为零；重复提交同一决定不重复执行。
- **4 路：** 注入父子路径重叠、工作树准备中断、基线漂移和迟到回调；应拦截重叠任务，旧版证据不得放行，任一时刻最多一个集成门。
- **16 路：** 混入预算预警、失联、取消未确认和乱序完成。核验遗漏停派、重复派发、错误释放占位均为零；同时记录用户找到首个阻塞原因所需时间、点击数及界面更新延迟，再决定是否优化布局。

## 5. 参考来源汇总

统一检索日期：**2026-12-30**。通过 GitHub 公开仓库元数据与默认分支提交记录核对仓库归属、归档状态和版本，再查维护者文档、许可、依赖及实现。下列“快照”日期取本次检索时默认分支顶端提交的 UTC 提交日，链接固定到该提交；不代表正式发布时间、托管版本或支持承诺。项目首页、官方文档、发布记录及标明主分支的入口会继续更新。仅作公开材料与源码审阅，未安装各产品或做并发性能实测。

### 5.1 阵营 A：编码与并行工作区

- **A1 [Vibe Kanban](https://github.com/BloopAI/vibe-kanban)** · [2026-12-05 快照](https://github.com/BloopAI/vibe-kanban/tree/09576b3e6589abe3ee11d090fc1abd506bc39272)。本地工作区保留；看板等协作功能需自托管。[代码许可](https://github.com/BloopAI/vibe-kanban/blob/09576b3e6589abe3ee11d090fc1abd506bc39272/LICENSE) · [工作区与自托管看板](https://github.com/BloopAI/vibe-kanban/blob/09576b3e6589abe3ee11d090fc1abd506bc39272/docs/getting-started.mdx) · [托管云状态](https://github.com/BloopAI/vibe-kanban/releases) · [前端](https://github.com/BloopAI/vibe-kanban/blob/09576b3e6589abe3ee11d090fc1abd506bc39272/packages/local-web/package.json) · [服务端](https://github.com/BloopAI/vibe-kanban/blob/09576b3e6589abe3ee11d090fc1abd506bc39272/Cargo.toml)。
- **A2 [Claude Squad](https://github.com/smtg-ai/claude-squad)** · [2026-11-13 快照](https://github.com/smtg-ai/claude-squad/tree/070eb9387cda2be2e64aa1a32ee81be160c457a1)。未归档；注意暂停的 Git 副作用。[代码许可](https://github.com/smtg-ai/claude-squad/blob/070eb9387cda2be2e64aa1a32ee81be160c457a1/LICENSE.md) · [快捷键与隔离机制](https://github.com/smtg-ai/claude-squad/blob/070eb9387cda2be2e64aa1a32ee81be160c457a1/README.md) · [暂停与恢复实现](https://github.com/smtg-ai/claude-squad/blob/070eb9387cda2be2e64aa1a32ee81be160c457a1/session/instance.go#L423-L574) · [终端依赖](https://github.com/smtg-ai/claude-squad/blob/070eb9387cda2be2e64aa1a32ee81be160c457a1/go.mod)。
- **A3 [Paradev（原 Superset）](https://github.com/ParadevAI/Paradev)** · [2026-12-30 快照](https://github.com/ParadevAI/Paradev/tree/141bb5362cc330d46920dd2fa9a5dc75beffcc0c)。旧仓库地址已跳转。[代码许可](https://github.com/ParadevAI/Paradev/blob/141bb5362cc330d46920dd2fa9a5dc75beffcc0c/LICENSE.md) · [旧入口重定向](https://github.com/superset-sh/superset) · [工作树限制、侧栏与行级反馈](https://github.com/ParadevAI/Paradev/blob/141bb5362cc330d46920dd2fa9a5dc75beffcc0c/README.md#L61-L91) · [桌面依赖](https://github.com/ParadevAI/Paradev/blob/141bb5362cc330d46920dd2fa9a5dc75beffcc0c/apps/desktop/package.json)。
- **A4 [Emdash Classic](https://github.com/generalaction/emdash)** · [2026-12-30 快照](https://github.com/generalaction/emdash/tree/13445a8f2f0e7144b7c7ec9bd180ee10aa116d06)。核对的是 Classic 桌面仓库。[代码许可](https://github.com/generalaction/emdash/blob/13445a8f2f0e7144b7c7ec9bd180ee10aa116d06/LICENSE.md) · [桌面端及状态钩子](https://github.com/generalaction/emdash/blob/13445a8f2f0e7144b7c7ec9bd180ee10aa116d06/README.md) · [创建管线与在途合并](https://github.com/generalaction/emdash/blob/13445a8f2f0e7144b7c7ec9bd180ee10aa116d06/agents/workflows/worktrees.md#L18-L35) · [桌面依赖](https://github.com/generalaction/emdash/blob/13445a8f2f0e7144b7c7ec9bd180ee10aa116d06/apps/emdash-desktop/package.json)。
- **A5 [Crystal](https://github.com/stravu/crystal)** · [2026-02-26 快照](https://github.com/stravu/crystal/tree/1e18e0bc981225f75b5226f82a300fa741970c6f)。官方已弃用，继任产品为 Nimbalyst。[代码许可](https://github.com/stravu/crystal/blob/1e18e0bc981225f75b5226f82a300fa741970c6f/LICENSE) · [替代声明](https://github.com/stravu/crystal/blob/1e18e0bc981225f75b5226f82a300fa741970c6f/README.md) · [多面板与停更说明](https://github.com/stravu/crystal/releases) · [工作树实现](https://github.com/stravu/crystal/blob/1e18e0bc981225f75b5226f82a300fa741970c6f/main/src/services/worktreeManager.ts#L72-L178) · [前端](https://github.com/stravu/crystal/blob/1e18e0bc981225f75b5226f82a300fa741970c6f/frontend/package.json) · [主进程](https://github.com/stravu/crystal/blob/1e18e0bc981225f75b5226f82a300fa741970c6f/main/package.json)。
- **A6 [Gas Town](https://github.com/gastownhall/gastown)** · [2026-12-18 快照](https://github.com/gastownhall/gastown/tree/c781c1204077a55db0f0a5413293d518ca69ee43)。尚未归档；官方建议优先采用 Gas City 的 Gastown 包。[代码许可](https://github.com/gastownhall/gastown/blob/c781c1204077a55db0f0a5413293d518ca69ee43/LICENSE) · [后续方向及编组](https://github.com/gastownhall/gastown/blob/c781c1204077a55db0f0a5413293d518ca69ee43/README.md) · [角色与工作树](https://github.com/gastownhall/gastown/blob/c781c1204077a55db0f0a5413293d518ca69ee43/docs/design/architecture.md) · [执行者退役和合并队列](https://github.com/gastownhall/gastown/blob/c781c1204077a55db0f0a5413293d518ca69ee43/docs/concepts/polecat-lifecycle.md) · [技术栈](https://github.com/gastownhall/gastown/blob/c781c1204077a55db0f0a5413293d518ca69ee43/go.mod)。
- **A7 [Overstory](https://github.com/jayminwest/overstory)** · [2026-05-28 快照](https://github.com/jayminwest/overstory/tree/ff38f3f76f084abcc34f519bcaa69580f6e53cf1)。2026-05-28 归档，仅取历史设计。[代码许可](https://github.com/jayminwest/overstory/blob/ff38f3f76f084abcc34f519bcaa69580f6e53cf1/LICENSE) · [归档、运行时、时间线与回放](https://github.com/jayminwest/overstory/blob/ff38f3f76f084abcc34f519bcaa69580f6e53cf1/README.md) · [运行依赖](https://github.com/jayminwest/overstory/blob/ff38f3f76f084abcc34f519bcaa69580f6e53cf1/package.json)。

### 5.2 阵营 B：图形化编排与调试

- **B1 [Dify](https://github.com/langgenius/dify)** · [2026-12-30 快照](https://github.com/langgenius/dify/tree/fe362b76eb74023b5cbc5374dd74b17e13fc320f)。当前根许可为 Apache-2.0，勿把旧版描述套到当前快照。[代码许可](https://github.com/langgenius/dify/blob/fe362b76eb74023b5cbc5374dd74b17e13fc320f/LICENSE) · [画布入口](https://github.com/langgenius/dify/blob/fe362b76eb74023b5cbc5374dd74b17e13fc320f/web/app/components/workflow/index.tsx#L1-L50) · [版本目录](https://github.com/langgenius/dify/blob/fe362b76eb74023b5cbc5374dd74b17e13fc320f/pnpm-workspace.yaml#L191) · [后端](https://github.com/langgenius/dify/blob/fe362b76eb74023b5cbc5374dd74b17e13fc320f/api/pyproject.toml) · [人工审批与超时](https://docs.dify.ai/en/self-host/use-dify/nodes/human-input) · [模板市场](https://docs.dify.ai/en/self-host/use-dify/publish/publish-to-marketplace) · [导入导出](https://docs.dify.ai/en/cloud/use-dify/workspace/export-import-apps)。
- **B2 [n8n](https://github.com/n8n-io/n8n)** · [2026-12-30 快照](https://github.com/n8n-io/n8n/tree/7deb4270a64ad0ce251befb12b3f1665b521e402)。以默认分支 master 的许可范围为准，属源码可用模式。[代码许可](https://github.com/n8n-io/n8n/blob/7deb4270a64ad0ce251befb12b3f1665b521e402/LICENSE.md) · [画布入口](https://github.com/n8n-io/n8n/blob/7deb4270a64ad0ce251befb12b3f1665b521e402/packages/frontend/editor-ui/src/features/workflows/canvas/components/Canvas.vue#L72-L86) · [版本目录](https://github.com/n8n-io/n8n/blob/7deb4270a64ad0ce251befb12b3f1665b521e402/pnpm-workspace.yaml#L361) · [后端](https://github.com/n8n-io/n8n/blob/7deb4270a64ad0ce251befb12b3f1665b521e402/packages/cli/package.json) · [按工具审批](https://docs.n8n.io/build/integrate-ai/ai-examples/human-in-the-loop-for-tools.md) · [导入导出](https://docs.n8n.io/build/manage-workflows/export-and-import.md) · [分步调试](https://docs.n8n.io/build/understand-workflows/understand-executions/types-of-executions.md)。
- **B3 [Sim](https://github.com/simstudioai/sim)** · [2026-12-28 快照](https://github.com/simstudioai/sim/tree/856f949a34188e5dbad4f056e957957859ade084)。核心与企业目录分开授权。[代码许可](https://github.com/simstudioai/sim/blob/856f949a34188e5dbad4f056e957957859ade084/LICENSE) · [画布入口（主分支）](https://github.com/simstudioai/sim/blob/main/apps/sim/app/workspace/%5BworkspaceId%5D/w/%5BworkflowId%5D/workflow.tsx) · [应用依赖](https://github.com/simstudioai/sim/blob/856f949a34188e5dbad4f056e957957859ade084/apps/sim/package.json) · [暂停与恢复队列](https://github.com/simstudioai/sim/blob/856f949a34188e5dbad4f056e957957859ade084/apps/sim/lib/workflows/executor/human-in-the-loop-manager.ts) · [并行与汇合](https://docs.sim.ai/workflows/how-it-runs) · [人工表单](https://docs.sim.ai/workflows/blocks/human-in-the-loop) · [调试与失败定位](https://docs.sim.ai/cli/reference) · [企业许可](https://github.com/simstudioai/sim/blob/856f949a34188e5dbad4f056e957957859ade084/apps/sim/ee/LICENSE)。
- **B4 [Flowise](https://github.com/FlowiseAI/Flowise)** · [2026-08-13 快照](https://github.com/FlowiseAI/Flowise/tree/9291856d1ea4a4ceea9f8fef8ce14f4f6c81e8eb)。2026-08-13 归档，仅取历史设计。[代码许可](https://github.com/FlowiseAI/Flowise/blob/9291856d1ea4a4ceea9f8fef8ce14f4f6c81e8eb/LICENSE.md) · [画布入口](https://github.com/FlowiseAI/Flowise/blob/9291856d1ea4a4ceea9f8fef8ce14f4f6c81e8eb/packages/ui/src/views/canvas/index.jsx#L2-L3) · [前端](https://github.com/FlowiseAI/Flowise/blob/9291856d1ea4a4ceea9f8fef8ce14f4f6c81e8eb/packages/ui/package.json) · [后端](https://github.com/FlowiseAI/Flowise/blob/9291856d1ea4a4ceea9f8fef8ce14f4f6c81e8eb/packages/server/package.json) · [控制流与人工节点](https://docs.flowiseai.com/using-flowise/agentflowv2)。
- **B5 [AutoGen Studio](https://github.com/microsoft/autogen)** · [2026-11-12 快照](https://github.com/microsoft/autogen/tree/8390985108cb1e3881f5f7297765758d8ad2540c)。2026-11-20 归档；官方引导转向 Microsoft Agent Framework。[代码许可](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/LICENSE-CODE) · [团队画布](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-studio/frontend/src/components/views/teambuilder/builder/builder.tsx#L14-L22) · [后端](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-studio/pyproject.toml) · [可视编辑与 JSON](https://microsoft.github.io/autogen/dev/user-guide/autogenstudio-user-guide/usage.html) · [文档许可](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/LICENSE)。
- **B6 [Langflow](https://github.com/langflow-ai/langflow)** · [2026-12-29 快照](https://github.com/langflow-ai/langflow/tree/f34206cffebd6b63451631dd6329fe91d1ca3a6f)。双依赖共存，以主组件为准。[代码许可](https://github.com/langflow-ai/langflow/blob/f34206cffebd6b63451631dd6329fe91d1ca3a6f/LICENSE) · [主画布](https://github.com/langflow-ai/langflow/blob/f34206cffebd6b63451631dd6329fe91d1ca3a6f/src/frontend/src/pages/FlowPage/components/PageComponent/index.tsx#L1-L10) · [前端](https://github.com/langflow-ai/langflow/blob/f34206cffebd6b63451631dd6329fe91d1ca3a6f/src/frontend/package.json) · [后端](https://github.com/langflow-ai/langflow/blob/f34206cffebd6b63451631dd6329fe91d1ca3a6f/src/backend/base/pyproject.toml) · [编辑器与试验场](https://docs.langflow.org/concepts-overview) · [单组件检查](https://docs.langflow.org/concepts-components) · [事件触发](https://docs.langflow.org/webhook)。
- **B7 [LangSmith Studio / LangGraph](https://github.com/langchain-ai/langgraph)** · [2026-12-30 快照](https://github.com/langchain-ai/langgraph/tree/8f0eb9294b76c888c3b7398aedda3daa03ac055e)。日期与许可仅指 LangGraph 核心仓库。[代码许可](https://github.com/langchain-ai/langgraph/blob/8f0eb9294b76c888c3b7398aedda3daa03ac055e/LICENSE) · [Studio 图模式与聊天模式](https://docs.langchain.com/langsmith/studio) · [前后端边界](https://docs.langchain.com/langsmith/telemetry-and-local-data) · [中断的重入语义](https://docs.langchain.com/oss/javascript/langgraph/interrupts) · [检查点](https://docs.langchain.com/oss/javascript/langgraph/checkpointers) · [核心类型](https://github.com/langchain-ai/langgraph/blob/8f0eb9294b76c888c3b7398aedda3daa03ac055e/libs/langgraph/langgraph/types.py)。

### 5.3 本地设计与技术选型依据

- 本地基线：仓库根目录的 `README.md`（现有流程与校验命令）、`docs/autonomous-supervisor-architecture.md`（第 2–6 节的目标角色、事件、交接和验收方案）。两者仅作为本项目约束使用。
- T3 Code 上游：[系统架构、事件保留及检查点](https://github.com/pingdotgg/t3code/blob/main/docs/internals/01_architecture.md) · [术语与职责](https://github.com/pingdotgg/t3code/blob/main/docs/internals/00_glossary.md) · [Web 前端依赖](https://github.com/pingdotgg/t3code/blob/main/apps/web/package.json)。上游主分支不能证明本机部署版本已具备相同接口。
- Git：[工作树的独立与共享状态](https://git-scm.com/docs/git-worktree)。
- React Flow：[核心与旧包命名](https://github.com/xyflow/xyflow/blob/main/CONTRIBUTING.md) · [布局能力和限制](https://reactflow.dev/learn/layouting/layouting) · [渲染性能](https://reactflow.dev/learn/advanced-use/performance)。
- 布局引擎：[Dagre](https://github.com/dagrejs/dagre) · [ELK 与 Web Worker](https://github.com/kieler/elkjs) · [elkjs 许可](https://github.com/kieler/elkjs/blob/master/LICENSE.md)。
- 备选编辑器：[Rete.js 仓库](https://github.com/retejs/rete) · [数据流与控制流](https://retejs.org/docs/concepts/engine/) · [AntV X6 仓库](https://github.com/antvis/X6) · [X6 图模型与扩展](https://x6.antv.antgroup.com/en/tutorial/about)。
