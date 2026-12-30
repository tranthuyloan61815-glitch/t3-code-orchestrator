import { kinds } from './document.mjs';

export const width = 184;
export const height = 100;
export const origin = group => group.position ?? group;
export const groupKey = id => 'group:' + id;
export const nodeKey = id => 'node:' + id;

export function normalizePath(path) {
  const parts = [];
  for (const part of path.normalize('NFC').replaceAll('\\', '/').toLowerCase().split('/')) {
    if (!part || part === '.') continue;
    if (part === '..' && parts.length && parts.at(-1) !== '..') parts.pop();
    else parts.push(part);
  }
  return parts.join('/');
}

// 前缀只在路径段边界相交；相同节点内部的重叠不算多方占用。
export function findConflicts(doc) {
  const byPath = new Map();
  const conflicts = [];
  for (const node of doc.nodes) {
    for (const path of node.writeScope) {
      if (!path.trim()) continue;
      const key = normalizePath(path);
      if (!byPath.has(key)) byPath.set(key, new Map());
      byPath.get(key).set(node.id, path);
    }
  }
  function compare(left, right, equal) {
    for (const [a, first] of left) {
      for (const [b, second] of right) {
        if (a === b || (equal && a > b)) continue;
        conflicts.push({ nodeIds: [a, b], paths: [first, second], relation: equal ? 'same' : 'ancestor' });
      }
    }
  }
  for (const [key, entries] of byPath) {
    compare(entries, entries, true);
    let parent = key;
    while (parent) {
      parent = parent.slice(0, Math.max(0, parent.lastIndexOf('/')));
      if (byPath.has(parent)) compare(byPath.get(parent), entries, false);
    }
  }
  return conflicts;
}

function adjacency(doc) {
  const ids = doc.nodes.map(n => n.id);
  const incoming = new Map(ids.map(id => [id, []]));
  const outgoing = new Map(ids.map(id => [id, []]));
  for (const { source, target } of doc.edges) {
    if (!outgoing.has(source) || !incoming.has(target)) continue;
    outgoing.get(source).push(target);
    incoming.get(target).push(source);
  }
  return { ids, incoming, outgoing };
}

export function dependencyChain(doc, id) {
  if (id == null) return [];
  const { incoming, outgoing } = adjacency(doc);
  if (!incoming.has(id)) return [];
  const result = new Set();
  for (const links of [incoming, outgoing]) {
    const seen = new Set([id]);
    for (const key of seen) {
      result.add(key);
      for (const next of links.get(key)) seen.add(next);
    }
  }
  return [...result];
}

export function ranks(doc) {
  const { ids, incoming, outgoing } = adjacency(doc);
  const count = new Map(ids.map(id => [id, incoming.get(id).length]));
  const queue = ids.filter(id => !count.get(id));
  const layers = [];
  const rankById = new Map();
  for (const id of queue) {
    const rank = incoming.get(id).reduce((max, from) => Math.max(max, rankById.get(from) + 1), 0);
    rankById.set(id, rank);
    (layers[rank] ??= []).push(id);
    for (const next of outgoing.get(id)) {
      count.set(next, count.get(next) - 1);
      if (!count.get(next)) queue.push(next);
    }
  }
  if (queue.length !== ids.length) throw new Error('依赖图存在环，请先修正连线');
  // 两次重心扫描减少交叉，等权时保持原有顺序。
  const order = new Map();
  const index = layer => layer.forEach((key, i) => order.set(key, i));
  layers.forEach(index);
  for (const [rows, links] of [[layers, incoming], [[...layers].reverse(), outgoing]]) {
    for (const layer of rows) {
      const center = key => {
        const list = links.get(key);
        return list.length ? list.reduce((sum, k) => sum + order.get(k), 0) / list.length : order.get(key);
      };
      layer.sort((a, b) => center(a) - center(b));
      index(layer);
    }
  }
  return layers;
}

export function moveGroup(group, point) {
  if (group.position) group.position = { ...group.position, ...point };
  else Object.assign(group, point);
}

export function layout(doc, lockedIds = []) {
  const layers = ranks(doc);
  const result = structuredClone(doc);
  const nodes = new Map(result.nodes.map(n => [n.id, n]));
  const locked = new Set(lockedIds);
  const placed = result.nodes.filter(n => locked.has(n.id)).map(n => n.position);
  const size = Math.max(0, ...layers.map(layer => layer.length));
  const changed = new Set();
  layers.forEach((layer, col) => {
    layer.forEach((id, row) => {
      if (locked.has(id)) return;
      const x = 56 + col * (width + 94);
      let y = 76 + (row + (size - layer.length) / 2) * (height + 76);
      while (placed.some(p => Math.abs(x - p.x) < width + 30 && Math.abs(y - p.y) < height + 36)) {
        y += height + 76;
      }
      const node = nodes.get(id);
      if (node.position.x !== x || node.position.y !== y) changed.add(id);
      node.position = { ...node.position, x, y };
      placed.push(node.position);
    });
  });
  for (const group of result.canvas.groups) {
    const members = result.nodes.filter(n => n.groupId === group.id);
    if (!members.length || members.some(n => locked.has(n.id))) continue;
    moveGroup(group, {
      x: Math.min(...members.map(n => n.position.x)) - 20,
      y: Math.min(...members.map(n => n.position.y)) - 46
    });
  }
  for (const edge of result.edges) {
    if (edge.waypoints?.length && (changed.has(edge.source) || changed.has(edge.target)) &&
        !locked.has(edge.source) && !locked.has(edge.target)) edge.waypoints = [];
  }
  return result;
}

export function deletionImpact(doc, ids, edgeIds = []) {
  const selected = new Set(ids);
  const edges = doc.edges.filter(e => selected.has(e.source) || selected.has(e.target) || edgeIds.includes(e.id));
  const joins = doc.nodes.filter(n => n.type === 'Join' &&
    (selected.has(n.id) || selected.has(n.params.fanOutId) || edges.some(e => e.target === n.id)));
  return {
    nodeIds: [...selected], edgeIds: edges.map(e => e.id),
    conditions: edges.filter(e => e.condition != null).map(e => e.condition),
    joinIds: joins.map(n => n.id)
  };
}

// 折叠仅重定向显示端点；保留原边标识，展开时无需还原文档。
export function projectGraph(state) {
  const doc = state.draft.blueprint;
  const conflicts = state.scopeConflicts ?? findConflicts(doc);
  const blocked = new Set(conflicts.flatMap(c => c.nodeIds));
  const chain = new Set(dependencyChain(doc, state.hoveredId));
  const selected = new Set(state.selectedNodeIds);
  const groups = new Map(doc.canvas.groups.map(group => [group.id, group]));
  const endpoints = new Map();
  const cards = [];
  for (const group of groups.values()) {
    const members = doc.nodes.filter(n => n.groupId === group.id);
    const { x, y } = origin(group);
    const collapsed = !!group.collapsed;
    const left = collapsed ? x : Math.min(x, ...members.map(n => n.position.x - 20));
    const top = collapsed ? y : Math.min(y, ...members.map(n => n.position.y - 46));
    cards.push({
      key: groupKey(group.id), id: group.id, group: true, collapsed, title: group.name ?? group.label ?? group.id,
      memberIds: members.map(n => n.id), selected: members.some(n => selected.has(n.id)),
      conflict: members.some(n => blocked.has(n.id)), active: members.some(n => chain.has(n.id)),
      x: left, y: top, width: collapsed ? width : Math.max(x + width, ...members.map(n => n.position.x + width + 20)) - left,
      height: collapsed ? height : Math.max(y + 64, ...members.map(n => n.position.y + height + 20)) - top
    });
  }
  for (const node of doc.nodes) {
    const group = groups.get(node.groupId);
    const key = nodeKey(node.id);
    endpoints.set(node.id, group?.collapsed ? groupKey(group.id) : key);
    if (group?.collapsed) continue;
    const { x, y } = node.position;
    cards.push({
      key, id: node.id, x, y, width, height, title: node.name, type: node.type, subtitle: kinds[node.type][1],
      parentId: group ? groupKey(group.id) : undefined, selected: selected.has(node.id),
      locked: state.lockedIds?.includes(node.id), conflict: blocked.has(node.id), active: chain.has(node.id),
      readScope: node.readScope, writeScope: node.writeScope
    });
  }
  const edges = [];
  for (const edge of doc.edges) {
    const from = endpoints.get(edge.source);
    const to = endpoints.get(edge.target);
    if (!from || !to || (from === to && from.startsWith('group:'))) continue;
    const redirected = from !== nodeKey(edge.source) || to !== nodeKey(edge.target);
    edges.push({
      ...edge, from, to, points: redirected ? [] : edge.waypoints ?? [],
      conflict: blocked.has(edge.source) || blocked.has(edge.target),
      selected: state.selectedEdgeIds.includes(edge.id), active: chain.has(edge.source) && chain.has(edge.target)
    });
  }
  return { cards, edges, viewport: doc.canvas.viewport, conflicts };
}

// React Flow 中子节点位置相对父框；反向移动只发送位置补丁。
export function toFlow(state) {
  const { cards, edges, viewport } = projectGraph(state);
  const parents = new Map(cards.filter(c => c.group).map(c => [c.key, c]));
  return {
    viewport: { ...viewport },
    nodes: cards.map(card => {
      const parent = parents.get(card.parentId);
      return {
        id: card.key, type: card.group ? 'group' : 'blueprint', parentId: card.parentId,
        position: { x: card.x - (parent?.x ?? 0), y: card.y - (parent?.y ?? 0) },
        selected: card.selected, draggable: !card.locked,
        style: { width: card.width, height: card.height }, data: { ...card, label: card.title }
      };
    }),
    edges: edges.map(e => ({
      id: e.id, source: e.from, target: e.to, sourceHandle: e.sourceHandle, targetHandle: e.targetHandle,
      selected: e.selected, data: e
    }))
  };
}

export function flowMove(state, key, position) {
  const { cards } = projectGraph(state);
  const card = cards.find(c => c.key === key);
  if (!card) throw new Error('所选节点已经隐藏或删除');
  const parent = cards.find(c => c.key === card.parentId);
  return {
    type: 'move', ids: card.group ? card.memberIds : [card.id], groupId: card.group ? card.id : undefined,
    dx: position.x + (parent?.x ?? 0) - card.x, dy: position.y + (parent?.y ?? 0) - card.y
  };
}
