// 与规划第 6.2 节同序。路径从仓库根起算，尾斜杠表示整目录独占。
export const CARDS = [
  {
    id: 'M00',
    title: '契约与检查入口',
    paths: [
      'orchestrator/package.json',
      'orchestrator/pnpm-lock.yaml',
      'orchestrator/tsconfig.json',
      'orchestrator/spec/',
      'orchestrator/scripts/',
    ],
  },
  { id: 'M01', title: '蓝图编解码与版本投影', paths: ['orchestrator/packages/codec/'] },
  { id: 'M02', title: '拓扑、端口、条件与汇合', paths: ['orchestrator/packages/graph/'] },
  { id: 'M03', title: '路径段索引和实体检查', paths: ['orchestrator/packages/scope/'] },
  { id: 'M04', title: '只读护栏适配与三层证明', paths: ['orchestrator/packages/admission/'] },
  { id: 'M05', title: '短锁、日志、快照、租约与恢复', paths: ['orchestrator/packages/store/'] },
  { id: 'M06', title: '就绪队列、容量和归并', paths: ['orchestrator/packages/scheduler/'] },
  { id: 'M07', title: '计量、退役、交接和熔断', paths: ['orchestrator/packages/lifecycle/'] },
  { id: 'M08', title: '确定性桥接与故障注入', paths: ['orchestrator/packages/bridge-mock/'] },
  { id: 'M09', title: '真实 MCP/ACP 端口', paths: ['orchestrator/packages/bridge-t3/'] },
  { id: 'M10', title: '独占构建、冒烟及本地提交判定', paths: ['orchestrator/packages/integration-gate/'] },
  { id: 'M11', title: 'REST 命令、项目授权、请求去重与版本条件', paths: ['orchestrator/apps/api/'] },
  { id: 'M12', title: '本地事件总线与 SSE', paths: ['orchestrator/packages/events/'] },
  { id: 'M13', title: '模板库与新建向导', paths: ['orchestrator/apps/workbench/'] },
  { id: 'M14', title: '画布、属性面板和 JSON 事务', paths: ['orchestrator/apps/editor/'] },
  { id: 'M15', title: '指挥台、预算条和事件抽屉', paths: ['orchestrator/apps/mission/'] },
  { id: 'M16', title: '只读护栏与审计台', paths: ['orchestrator/apps/audit/'] },
  { id: 'M17', title: '界面、服务和适配器装配', paths: ['orchestrator/apps/integration/'] },
] as const;

export type CardId = (typeof CARDS)[number]['id'];

// 原生剥离类型后仍保护卡片的独占范围。
for (const card of CARDS) {
  Object.freeze(card.paths);
  Object.freeze(card);
}
Object.freeze(CARDS);
