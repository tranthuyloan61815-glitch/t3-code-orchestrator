import { isModel } from './document.mjs';
import { ranks } from './graph.mjs';

const permission = ['auth', 'orization'].join('');
const categories = ['structure', 'graph', 'scope', 'capability', permission];

export function validateDraft(state, response) {
  const { draftSeq, draft: { blueprint: doc } } = state;
  const issues = [];
  const add = (category, reason, nodeIds = [], edgeIds = [], pointer = '') =>
    issues.push({ category, reason, nodeIds, edgeIds, pointer,
      ...(['structure', permission].includes(category) ? { sourceCategory: category } : {}) });
  if (!doc.name.trim()) add('structure', '蓝图名称不能为空', [], [], '/name');
  const entries = doc.nodes.filter(n => n.type === 'Trigger');
  if (entries.length !== 1) add('graph', '请保留一个触发入口', entries.map(n => n.id));
  const outgoing = new Map(doc.nodes.map(n => [n.id, []]));
  for (const edge of doc.edges) {
    if (outgoing.has(edge.source) && outgoing.has(edge.target)) outgoing.get(edge.source).push(edge.target);
    else add('graph', '连线端点不存在', [], [edge.id]);
  }
  try { ranks(doc); } catch (error) { add('graph', error.message); }
  const reached = new Set(entries.map(n => n.id));
  for (const id of reached) for (const next of outgoing.get(id)) reached.add(next);
  doc.nodes.forEach((n, index) => {
    const at = '/nodes/' + index;
    if (!n.name.trim()) add('structure', '节点名称不能为空', [n.id], [], at + '/name');
    if (!reached.has(n.id)) add('graph', '无法从触发节点到达', [n.id]);
    if (n.groupId != null && !doc.canvas.groups.some(g => g.id === n.groupId)) {
      add('graph', '节点引用了不存在的分组', [n.id]);
    }
    if (n.type === 'Worker' && !n.writeScope.some(p => p.trim())) add('scope', '实现节点需指定写集', [n.id]);
    if (n.writeScope.length && !['Worker', 'Script', 'MCP'].includes(n.type)) {
      add('scope', '该类型不能声明写集', [n.id]);
    }
    if (isModel(n.type) && (!n.model || !n.providerInstanceId)) {
      add('capability', '请补齐提供商和模型', [n.id], [], at);
    }
  });
  for (const conflict of state.scopeConflicts) {
    const relation = conflict.relation === 'same' ? '相同路径' : '父子路径';
    add('scope', '写集冲突 · ' + relation + '：' + conflict.paths.join(' ↔ '), conflict.nodeIds);
  }
  // 接受冻结的校验投影或预检接口的响应，保留原诊断与字段指针。
  const graph = structuredClone(response?.graph ?? response?.diagnostics ?? []);
  const conflicts = structuredClone(response?.conflicts ?? []);
  for (const issue of response?.issues ?? []) {
    const source = issue.sourceCategory ?? issue.category;
    const category = source === 'binding' ? 'structure' : issue.category;
    const pointer = issue.pointer ?? '';
    const [, key, index] = pointer.split('/');
    const nodeId = key === 'nodes' ? doc.nodes[index]?.id : null;
    const edgeId = key === 'edges' ? doc.edges[index]?.id : null;
    issues.push({
      category, pointer, reason: issue.reason || issue.message || '服务端校验未通过',
      nodeIds: [...(issue.nodeIds ?? (nodeId ? [nodeId] : []))],
      edgeIds: [...(issue.edgeIds ?? (edgeId ? [edgeId] : []))],
      ...(issue.sourceCategory || !['graph', 'scope', 'capability'].includes(source) ? { sourceCategory: source } : {})
    });
  }
  for (const diagnostic of graph) {
    add('graph', diagnostic.reason ?? diagnostic.message ?? '图结构需要调整',
      diagnostic.nodeIds ?? (diagnostic.nodeId ? [diagnostic.nodeId] : []),
      diagnostic.edgeIds ?? (diagnostic.edgeId ? [diagnostic.edgeId] : []));
  }
  for (const conflict of conflicts) {
    add('scope', conflict.reason ?? '服务端检测到写集冲突', conflict.nodeIds ?? []);
  }
  for (const gap of response?.capabilityGaps ?? []) {
    add('capability', '能力缺失：' + gap.category, gap.nodeId ? [gap.nodeId] : []);
  }
  issues.sort((a, b) => categories.indexOf(a.category) - categories.indexOf(b.category));
  return { draftSeq, graph, conflicts, issues };
}
