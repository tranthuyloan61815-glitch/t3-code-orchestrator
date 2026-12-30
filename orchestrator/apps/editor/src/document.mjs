// 仅在草稿边界复制；视图共享冻结的只读快照。
export function freeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

export const kinds = freeze({
  Trigger: ['触发', '手动触发', { mode: 'manual' }],
  Planner: ['智能体', '规划', { output: 'tasks', maxTasks: 4 }],
  Worker: ['智能体', '实现', { acceptance: [], testRefs: [] }],
  Reviewer: ['智能体', '复核', { reviewOf: [], criteria: [], blocking: true }],
  FanOut: ['控制', '并行分流', { limit: 4, joinId: '' }],
  Join: ['控制', '分支汇合', { fanOutId: '', waitFor: 'allRequired' }],
  HumanApproval: ['控制', '人工审批', { action: 'review', timeoutMs: 60000, onTimeout: 'reject' }],
  Gate: ['集成', '集成门禁', { checks: [], exclusive: true }],
  SmokeTest: ['集成', '冒烟测试', { suiteRef: '', exclusive: true }],
  Commit: ['集成', '本地提交', { paths: [], messageTemplate: '', localOnly: true }],
  Notifier: ['集成', '摘要通知', { channelRef: '', event: 'completed', summaryOnly: true }],
  Script: ['扩展', '脚本引用', { scriptRef: '', arguments: {} }],
  MCP: ['扩展', '工具引用', { serverRef: '', tool: '', arguments: {} }]
});

export const isModel = type => kinds[type]?.[0] === '智能体';
export const isObject = value => !!value && typeof value === 'object' && !Array.isArray(value);
export const isPoint = value => Number.isFinite(value?.x) && Number.isFinite(value?.y);
export const format = value => JSON.stringify(value, null, 2);

export function makeNode(type, id, position) {
  if (!Object.hasOwn(kinds, type)) throw new Error('未登记的节点类型');
  const [, name, params] = kinds[type];
  return {
    id, type, name, position, readScope: [], writeScope: [], isolation: 'shared',
    retryPolicy: { maxRetries: 0 }, pirtenGuard: { mode: 'off' }, params: structuredClone(params),
    ...(isModel(type) ? {
      providerInstanceId: 'mock-placeholder', model: 'mock-placeholder', options: {},
      promptTemplate: '', budgetPolicy: { calls: 100, assistantTurns: 100, inputTokens: 250000 }
    } : {})
  };
}

// 离线示例仅供编辑，不绑定任何执行能力。
export function exampleDraft() {
  const nodes = [
    ['Trigger', 'start', '手动触发', 40, 173],
    ['Worker', 'a', '界面实现', 298, 80],
    ['Worker', 'b', '数据实现', 298, 266],
    ['Gate', 'check', '集成检查', 556, 173]
  ].map(([type, id, name, x, y]) => ({ ...makeNode(type, id, { x, y }), name }));
  nodes[1].readScope = nodes[2].readScope = ['mock-placeholder/spec'];
  nodes[1].writeScope = ['mock-placeholder/ui'];
  nodes[2].writeScope = ['mock-placeholder/data'];
  return {
    id: 'mock-placeholder', revision: 1,
    blueprint: {
      schemaVersion: 1, name: '并行开发蓝图', tags: [], variables: {}, supervisor: {}, guardrails: {},
      canvas: { viewport: { x: 0, y: 0, zoom: 1 }, groups: [] }, nodes,
      edges: [['start', 'a'], ['start', 'b'], ['a', 'check'], ['b', 'check']].map(
        ([source, target], i) => ({ id: 'e' + (i + 1), source, target, sourceHandle: 'out', targetHandle: 'in' })
      )
    }
  };
}

const maxBytes = 2 * 1024 * 1024;
const maxDepth = 64;

// 在原生解析前记录每个对象自己的键，按解码后的值判重，避免后值覆盖前值。
export function parseJson(text) {
  let i = 0;
  const fail = (message, at = i) => {
    const lines = text.slice(0, at).split(/\r\n?|\n/);
    throw Object.assign(new SyntaxError(message), { line: lines.length, column: lines.at(-1).length + 1 });
  };
  if (text.length > maxBytes || new TextEncoder().encode(text).length > maxBytes) fail('文档超过 2 MiB');
  if (text !== text.toWellFormed()) fail('文档包含损坏的字符');
  const space = () => { while (i < text.length && /[ \t\r\n]/.test(text[i])) i++; };
  function string() {
    const start = i;
    if (text[i] !== '"') fail('此处需要双引号字符串');
    i++;
    while (i < text.length) {
      if (text[i] === '"') {
        i++;
        try { return JSON.parse(text.slice(start, i)); } catch { fail('字符串转义无效', start); }
      }
      if (text.charCodeAt(i) < 32) fail('字符串中的换行或控制字符需要转义');
      if (text[i] === '\\') i++;
      i++;
    }
    fail('字符串没有结束', text.length);
  }
  const primitive = /(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[Ee][+-]?\d+)?)/y;
  function value(depth) {
    space();
    if (depth > maxDepth) fail('文档嵌套超过 64 层');
    if (text[i] === '"') return string();
    const object = text[i] === '{';
    if (!object && text[i] !== '[') {
      primitive.lastIndex = i;
      const match = primitive.exec(text);
      if (!match) fail('此处需要有效的 JSON 值');
      const v = JSON.parse(match[0]);
      if (typeof v === 'number' && (!Number.isFinite(v) || (Number.isInteger(v) && !Number.isSafeInteger(v)))) {
        fail('数值超出可精确表示的范围');
      }
      i = primitive.lastIndex;
      return;
    }
    const close = object ? '}' : ']';
    const keys = new Set();
    i++;
    space();
    if (text[i] !== close) {
      while (true) {
        if (object) {
          const at = i;
          const key = string();
          if (keys.has(key)) fail('同一对象内存在重复键', at);
          keys.add(key);
          space();
          if (text[i] !== ':') fail('字段名后缺少冒号');
          i++;
        }
        value(depth + 1);
        space();
        if (text[i] === close) break;
        if (text[i] !== ',') fail('缺少逗号或结束括号');
        i++;
        space();
      }
    }
    i++;
  }
  value(0);
  space();
  if (i !== text.length) fail('文档末尾存在多余内容');
  return JSON.parse(text);
}

function checkIds(items, label) {
  const seen = new Set();
  if (!Array.isArray(items)) throw new Error(label + '必须是数组');
  for (const item of items) {
    if (typeof item?.id !== 'string' || !item.id.trim() || seen.has(item.id)) {
      throw new Error(label + '标识缺失或重复');
    }
    seen.add(item.id);
  }
}

// 这里只检查编辑和投影所需的结构；完整蓝图校验由按草稿序号返回的服务端结果提供。
export function checkDocument(doc) {
  if (!isObject(doc) || doc.schemaVersion !== 1) throw new Error('仅支持第 1 版蓝图');
  if (Object.hasOwn(doc, 'revision')) throw new Error('版本号应保留在蓝图外层');
  if (typeof doc.name !== 'string' || !isPoint(doc.canvas?.viewport) ||
      !Number.isFinite(doc.canvas.viewport.zoom) || doc.canvas.viewport.zoom <= 0) {
    throw new Error('请检查蓝图名称、画布位置与缩放比例');
  }
  checkIds(doc.nodes, '节点');
  checkIds(doc.edges, '连线');
  checkIds(doc.canvas.groups, '分组');
  for (const node of doc.nodes) {
    if (!Object.hasOwn(kinds, node.type) || typeof node.name !== 'string' || !isPoint(node.position)) {
      throw new Error('请检查节点类型、名称与位置');
    }
    for (const list of [node.readScope, node.writeScope]) {
      if (!Array.isArray(list) || list.some(p => typeof p !== 'string')) throw new Error('范围应为路径列表');
    }
    if (!isObject(node.params)) throw new Error('节点参数应为对象');
    if (!isModel(node.type) &&
        ['providerInstanceId', 'model', 'promptTemplate', 'options', 'budgetPolicy'].some(k => Object.hasOwn(node, k))) {
      throw new Error('控制节点不能设置模型字段');
    }
    if (node.options !== undefined && (!isObject(node.options) ||
        Object.values(node.options).some(v => !['string', 'boolean'].includes(typeof v)))) {
      throw new Error('模型选项只允许字符串和布尔值');
    }
  }
  for (const group of doc.canvas.groups) {
    if (!isPoint(group.position ?? group)) throw new Error('分组缺少有效原点');
  }
  for (const edge of doc.edges) {
    if (typeof edge.source !== 'string' || typeof edge.target !== 'string' ||
        (edge.waypoints !== undefined && (!Array.isArray(edge.waypoints) || !edge.waypoints.every(isPoint)))) {
      throw new Error('请检查连线端点与折点');
    }
  }
  return doc;
}
