import { checkDocument, exampleDraft, format, freeze, isPoint, makeNode, parseJson } from './document.mjs';
import { deletionImpact, findConflicts, layout, moveGroup, origin, ranks } from './graph.mjs';

import { validateDraft } from './validation.mjs';

const blocked = reason => ({ enabled: false, reason });
const request = '请先校验当前草稿';
const unique = (prefix, items) => {
  const keys = new Set(items.map(item => item.id));
  let next = 1;
  while (keys.has(prefix + next)) next++;
  return prefix + next;
};

const byId = (items, id) => {
  const item = items.find(entry => entry.id === id);
  if (!item) throw new Error('编辑对象不存在');
  return item;
};

function patch(target, changes, reserved) {
  for (const [key, value] of Object.entries(changes)) {
    if (reserved.includes(key) || ['__proto__', 'constructor', 'prototype'].includes(key)) {
      throw new Error('该字段需要专用编辑操作');
    }
    if (value === undefined) delete target[key];
    else target[key] = structuredClone(value);
  }
}

function includesOnly(ids, items) {
  const keys = new Set(items.map(i => i.id));
  return [...new Set(ids)].filter(id => keys.has(id));
}

function edit(state, action) {
  let doc = structuredClone(state.draft.blueprint);
  let selectedNodeIds = state.selectedNodeIds;
  let selectedEdgeIds = state.selectedEdgeIds;
  const { nodes, edges, canvas } = doc;
  const groups = canvas.groups;
  const ids = action.ids ?? selectedNodeIds;
  switch (action.type) {
    case 'patchDocument':
      patch(doc, action.changes, ['revision', 'nodes', 'edges', 'canvas', 'schemaVersion']);
      break;
    case 'patchNode':
      patch(byId(nodes, action.id), action.changes, ['id', 'type', 'groupId', 'position']);
      break;
    case 'patchEdge':
      patch(byId(edges, action.id), action.changes, ['id', 'source', 'target']);
      break;
    case 'addNode': {
      const id = action.node?.id ?? unique('n', nodes);
      const position = action.position ?? { x: 44 + (nodes.length % 4) * 226, y: 56 + Math.floor(nodes.length / 4) * 160 };
      const node = action.node ? structuredClone(action.node) : makeNode(action.kind, id, { ...position });
      if (action.position) node.position = { ...action.position };
      nodes.push(node);
      selectedNodeIds = [id];
      selectedEdgeIds = [];
      break;
    }
    case 'connect': {
      const edge = { id: unique('e', edges), sourceHandle: 'out', targetHandle: 'in', ...structuredClone(action.edge) };
      byId(nodes, edge.source);
      byId(nodes, edge.target);
      if (edges.some(e => e.source === edge.source && e.target === edge.target &&
          (e.sourceHandle ?? 'out') === edge.sourceHandle && (e.targetHandle ?? 'in') === edge.targetHandle)) {
        throw new Error('这两个端口已经连接');
      }
      edges.push(edge);
      ranks(doc);
      selectedNodeIds = [];
      selectedEdgeIds = [edge.id];
      break;
    }
    case 'delete': {
      const remove = deletionImpact(doc, ids, action.edgeIds ?? selectedEdgeIds);
      doc.nodes = nodes.filter(n => !remove.nodeIds.includes(n.id));
      doc.edges = edges.filter(e => !remove.edgeIds.includes(e.id));
      canvas.groups = groups.filter(g => !nodes.some(n => n.groupId === g.id) || doc.nodes.some(n => n.groupId === g.id));
      break;
    }
    case 'group': {
      const members = ids.map(id => byId(nodes, id));
      if (members.length < 2 || members.some(n => n.groupId)) throw new Error('请选择至少两个未分组的节点');
      const id = action.id ?? unique('g', groups);
      groups.push({
        id, name: action.name || '并行组 ' + (groups.length + 1), collapsed: false,
        position: {
          x: Math.min(...members.map(n => n.position.x)) - 20,
          y: Math.min(...members.map(n => n.position.y)) - 46
        }
      });
      for (const n of members) n.groupId = id;
      break;
    }
    case 'ungroup':
      byId(groups, action.id);
      canvas.groups = groups.filter(g => g.id !== action.id);
      for (const node of nodes) if (node.groupId === action.id) delete node.groupId;
      break;
    case 'collapse': {
      const group = byId(groups, action.id);
      group.collapsed = action.collapsed ?? !group.collapsed;
      break;
    }
    case 'move': {
      if (!isPoint({ x: action.dx, y: action.dy })) throw new Error('无效的移动距离');
      const shift = p => ({ ...p, x: p.x + action.dx, y: p.y + action.dy });
      const moved = new Set(ids);
      if (action.groupId != null) {
        const group = byId(groups, action.groupId);
        for (const n of nodes) if (n.groupId === group.id) moved.add(n.id);
        if ([...moved].some(id => state.lockedIds.includes(id))) throw new Error('请先解锁组内固定节点');
        moveGroup(group, shift(origin(group)));
      }
      for (const id of state.lockedIds) moved.delete(id);
      for (const id of moved) {
        const n = byId(nodes, id);
        n.position = shift(n.position);
      }
      for (const edge of edges) {
        if (edge.waypoints && moved.has(edge.source) && moved.has(edge.target)) edge.waypoints = edge.waypoints.map(shift);
      }
      break;
    }
    case 'layout':
      doc = layout(doc, state.lockedIds);
      break;
    case 'viewport':
      Object.assign(canvas.viewport, { x: action.x, y: action.y, zoom: action.zoom });
      break;
    default: throw new Error('未知编辑操作');
  }
  return { doc, selectedNodeIds, selectedEdgeIds };
}

// 快照只保留规范文档与选择。草稿序号单调递增，撤销也不能使旧校验重新生效。
export function createStore(options = {}) {
  const draft = structuredClone(options.draft ?? exampleDraft());
  checkDocument(draft.blueprint);
  const listeners = new Set();
  const past = [], future = [];
  const limit = Math.max(1, Math.min(500, options.historyLimit ?? 100));
  let saved = format(draft.blueprint);
  let canonical = saved;
  let state = freeze({
    projectId: options.projectId ?? 'mock-placeholder', draft, draftSeq: options.draftSeq ?? 0,
    mode: options.mode ?? 'canvas', jsonBuffer: saved, saveState: 'saved', canUndo: false, canRedo: false,
    selectedNodeIds: [], selectedEdgeIds: [], highlightedPaths: [], validation: null,
    state: 'unchecked', publish: blocked(request), scopeConflicts: findConflicts(draft.blueprint),
    lockedIds: [], hoveredId: null, step: 0, readOnly: false, message: '', localCheck: false
  });
  function update(changes) {
    state = freeze({ ...state, ...changes, canUndo: !!past.length, canRedo: !!future.length });
    for (const listener of [...listeners]) listener(state);
    return state;
  }
  function snapshot() {
    return { doc: state.draft.blueprint, selectedNodeIds: state.selectedNodeIds, selectedEdgeIds: state.selectedEdgeIds };
  }
  function replace({ doc, selectedNodeIds, selectedEdgeIds }, buffer, record = true) {
    checkDocument(doc);
    const next = format(doc);
    if (record && next === canonical && state.state !== 'invalidJson' && !state.readOnly) {
      return buffer === undefined ? state : update({ jsonBuffer: buffer });
    }
    if (record && next !== canonical) {
      past.push(snapshot());
      if (past.length > limit) past.shift();
      future.length = 0;
    }
    const changed = next !== canonical;
    canonical = next;
    return update({
      draft: { ...state.draft, blueprint: doc }, draftSeq: state.draftSeq + Number(changed),
      jsonBuffer: buffer ?? next, scopeConflicts: findConflicts(doc),
      selectedNodeIds: includesOnly(selectedNodeIds ?? state.selectedNodeIds, doc.nodes),
      selectedEdgeIds: includesOnly(selectedEdgeIds ?? state.selectedEdgeIds, doc.edges),
      lockedIds: includesOnly(state.lockedIds, doc.nodes), hoveredId: null, highlightedPaths: [],
      saveState: state.saveState === 'conflict' ? 'conflict' : next === saved ? 'saved' : 'dirty',
      state: state.validation ? 'stale' : 'unchecked', publish: blocked(request),
      line: undefined, column: undefined, message: '', readOnly: false
    });
  }
  function dispatch(action) {
    const doc = state.draft.blueprint;
    switch (action.type) {
      case 'mode':
        if (!['form', 'canvas', 'json'].includes(action.mode)) throw new Error('未知编辑视图');
        return update({ mode: action.mode });
      case 'step':
        return update({ step: Math.max(0, Math.min(4, action.step)) });
      case 'select':
        return update({ selectedNodeIds: includesOnly(action.ids ?? [], doc.nodes),
          selectedEdgeIds: includesOnly(action.edgeIds ?? [], doc.edges) });
      case 'hover': {
        const node = doc.nodes.find(n => n.id === action.id);
        if ((node?.id ?? null) === state.hoveredId) return state;
        return update({ hoveredId: node?.id ?? null,
          highlightedPaths: node ? [...new Set([...node.readScope, ...node.writeScope])] : [] });
      }
      case 'lock':
        byId(doc.nodes, action.id);
        return update({ lockedIds: state.lockedIds.includes(action.id)
          ? state.lockedIds.filter(id => id !== action.id) : [...state.lockedIds, action.id] });
      case 'resetJson':
        return replace(snapshot(), canonical, false);
      case 'json': {
        if (state.readOnly) return state;
        const jsonBuffer = action.text;
        let next;
        try {
          next = parseJson(jsonBuffer);
          if (Number.isInteger(next?.schemaVersion) && next.schemaVersion > 1) {
            const message = '更高版本蓝图仅可查看。返回原草稿后继续编辑。';
            return update({ jsonBuffer, readOnly: true, message, state: 'unchecked', publish: blocked(message) });
          }
          checkDocument(next);
        } catch (error) {
          return update({ state: 'invalidJson', jsonBuffer, line: error.line ?? 1, column: error.column ?? 1,
            message: error.message, publish: blocked('请修复 JSON') });
        }
        return replace({ doc: next }, jsonBuffer);
      }
    }
    if (state.state === 'invalidJson' || state.readOnly) return state;
    switch (action.type) {
      case 'undo':
        if (!past.length) return state;
        future.push(snapshot());
        return replace(past.pop(), undefined, false);
      case 'redo':
        if (!future.length) return state;
        past.push(snapshot());
        return replace(future.pop(), undefined, false);
      case 'validate': {
        if (action.result && action.result.draftSeq !== state.draftSeq) return state;
        const validation = validateDraft(state, action.result);
        const failed = validation.issues.length > 0;
        const localCheck = !action.result;
        return update({
          validation, localCheck, state: failed ? 'failed' : 'validated',
          publish: failed ? blocked('请修复校验问题') : localCheck ? blocked('等待服务端复核') :
            state.saveState === 'conflict' ? blocked('草稿版本冲突') : { enabled: true }
        });
      }
      case 'saving':
        if (state.saveState === 'conflict') return state;
        return update({ saveState: 'saving' });
      case 'saveFailed':
        if (state.saveState !== 'saving') return state;
        return update({ saveState: canonical === saved ? 'saved' : 'dirty' });
      case 'saved': {
        if (state.saveState === 'conflict' || action.draftSeq !== state.draftSeq ||
            (action.revision !== undefined && action.revision < state.draft.revision)) return state;
        saved = canonical;
        return update({ saveState: 'saved', draft: { ...state.draft, revision: action.revision ?? state.draft.revision } });
      }
      case 'conflict':
        return update({ saveState: 'conflict', publish: blocked('草稿版本冲突，需核对差异') });
      default:
        return replace(edit(state, action));
    }
  }
  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispatch
  };
}
