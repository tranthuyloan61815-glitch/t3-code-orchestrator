import { createHash } from 'node:crypto';
import { exactFields, requireInput } from './policy.mjs';

export function requireId(value) {
  requireInput(typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(value));
}

export function utcMillis(value) {
  requireInput(typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(value));
  const time = Date.parse(value);
  requireInput(Number.isFinite(time) && new Date(time).toISOString().slice(0, 19) === value.slice(0, 19));
  return time;
}

const views = ['messages', 'activity'];
const pageLimit = 100;
const maxPages = 10;
const terminal = new Set(['completed', 'failed', 'cancelled']);

function digest(laneId, attemptId, { mapping, cursors, items, callbacks, pending }) {
  const { messages, activity, pendingRead, lastEventAt } = cursors;
  return createHash('sha256').update(JSON.stringify([
    laneId, attemptId, mapping.version, mapping.runIds, messages, activity, pendingRead, lastEventAt,
    items, callbacks, pending,
  ])).digest('hex');
}

function checkMapping(mapping) {
  exactFields(mapping, ['version', 'runIds']);
  const { version, runIds } = mapping;
  requireInput(Number.isSafeInteger(version) && version >= 0);
  requireInput(Array.isArray(runIds) && runIds.length > 0 && runIds.length <= 16);
  for (const runId of runIds) requireId(runId);
  requireInput(new Set(runIds).size === runIds.length);
}

function checkLedger({ mapping, items, callbacks, pending, cursors }) {
  const itemIds = new Set();
  const messages = new Set();
  for (const item of items) {
    exactFields(item, ['itemIds', 'runId', 'messageId', 'version', 'status']);
    requireInput(mapping.runIds.includes(item.runId) && Array.isArray(item.itemIds) && item.itemIds.length);
    requireInput(Number.isSafeInteger(item.version) && item.version >= 0);
    requireInput(item.status === null || item.status === 'running' || terminal.has(item.status));
    for (const id of item.itemIds) {
      requireId(id);
      requireInput(!itemIds.has(id));
      itemIds.add(id);
    }
    if (item.messageId !== null) {
      requireId(item.messageId);
      const key = [item.runId, item.messageId].join('/');
      requireInput(!messages.has(key));
      messages.add(key);
    }
  }
  const keys = new Set();
  let last = null;
  for (const entry of pending ? [...callbacks, pending] : callbacks) {
    exactFields(entry, ['eventId', 'runId', 'at']);
    requireId(entry.eventId);
    requireInput(mapping.runIds.includes(entry.runId) && !keys.has(entry.eventId));
    keys.add(entry.eventId);
    const time = utcMillis(entry.at);
    if (entry !== pending && (!last || time >= utcMillis(last))) last = entry.at;
  }
  requireInput(cursors.lastEventAt === last);
}

// 只接收可信适配器投影后的标识和状态。相同消息在两个视图可以有不同的条目标识。
function mergeItems(previous, incoming, runIds) {
  const items = structuredClone(previous);
  const byId = new Map();
  const byMessage = new Map();
  for (const item of items) {
    for (const id of item.itemIds) byId.set(id, item);
    if (item.messageId) byMessage.set([item.runId, item.messageId].join('/'), item);
  }
  for (const entry of incoming) {
    exactFields(entry, ['itemId', 'runId'], ['messageId', 'version', 'status', 'truncated']);
    const { itemId, runId, messageId = null, version = 0, status = null, truncated = false } = entry;
    requireId(itemId);
    requireInput(runIds.includes(runId) && truncated === false);
    requireInput(Number.isSafeInteger(version) && version >= 0);
    requireInput(status === null || status === 'running' || terminal.has(status));
    if (messageId !== null) requireId(messageId);
    const key = messageId && [runId, messageId].join('/');
    const known = byId.get(itemId);
    const shared = byMessage.get(key);
    requireInput(!known || (known.runId === runId && (!shared || shared === known)));
    const item = known ?? shared ?? { itemIds: [], runId, messageId, version, status };
    if (!known && !shared) items.push(item);
    if (!known) {
      item.itemIds.push(itemId);
      byId.set(itemId, item);
    }
    if (messageId) {
      requireInput(item.messageId === null || item.messageId === messageId);
      item.messageId = messageId;
      byMessage.set(key, item);
    }
    if (version < item.version || status === null) continue;
    if (version === item.version && item.status !== null) requireInput(status === item.status);
    if (terminal.has(item.status)) requireInput(item.status === status);
    Object.assign(item, { version, status });
  }
  return items;
}

function initialState(mapping) {
  return {
    mapping,
    cursors: { messages: -1, activity: -1, pendingRead: false, seenDigest: null, lastEventAt: null },
    items: [],
    callbacks: [],
    pending: null,
  };
}

// 每个尝试由一个实例串行消费。读者确认去重账本和游标，业务完成由控制面按原事件键另行确认。
// commit 的第三参是前序摘要，控制面核对成功后再一起确认快照和本地账本。
// runIds 由控制面按续发顺序提供；追加必须由可信适配器同步核实两版映射的归属。
export function createT3Events({ laneId, attemptId, runIds, mappingVersion = 0, verifyExtension,
  readPage, commit, checkpoint }) {
  requireId(laneId);
  requireId(attemptId);
  const mapping = { version: mappingVersion, runIds: structuredClone(runIds) };
  checkMapping(mapping);
  runIds = mapping.runIds;
  requireInput(typeof readPage === 'function' && typeof commit === 'function');
  let state = structuredClone(checkpoint ?? initialState(mapping));
  if (checkpoint != null) {
    exactFields(state, ['mapping', 'cursors', 'items', 'callbacks', 'pending']);
    checkMapping(state.mapping);
    const { cursors, items, callbacks, pending } = state;
    exactFields(cursors, [...views, 'pendingRead', 'seenDigest', 'lastEventAt']);
    requireInput(views.every(view => Number.isSafeInteger(cursors[view]) && cursors[view] >= -1));
    requireInput(typeof cursors.pendingRead === 'boolean' && Array.isArray(items) && Array.isArray(callbacks));
    if (cursors.lastEventAt !== null) utcMillis(cursors.lastEventAt);
    requireInput(cursors.pendingRead === (pending !== null) && (pending === null || !!pending));
    requireInput(cursors.seenDigest === digest(laneId, attemptId, state));
    checkLedger(state);
    const previous = state.mapping;
    requireInput(previous.runIds.every((id, index) => runIds[index] === id));
    if (previous.runIds.length === runIds.length) {
      requireInput(previous.version === mappingVersion);
    } else {
      requireInput(!pending && mappingVersion > previous.version && typeof verifyExtension === 'function');
      requireInput(verifyExtension(structuredClone({ laneId, attemptId, previousDigest: cursors.seenDigest,
        previous, next: mapping })) === true);
    }
  }

  function projectEvent({ eventId, runId }, cursors) {
    return { eventId, laneId, attemptId, runId, cursors: { ...cursors } };
  }

  async function save(patch, callback) {
    const next = { ...state, ...patch, mapping };
    next.cursors.seenDigest = digest(laneId, attemptId, next);
    const event = callback && projectEvent(callback, next.cursors);
    requireInput(await commit(structuredClone(next), event, state.cursors.seenDigest) !== false);
    state = next;
    return event;
  }

  async function readView(view) {
    for (let pageNumber = 0; pageNumber < maxPages; pageNumber++) {
      const afterPosition = state.cursors[view];
      const page = await readPage({ laneId, attemptId, view, afterPosition, limit: pageLimit });
      exactFields(page, ['items', 'nextPosition', 'hasMore'], ['truncated']);
      const { items, nextPosition, hasMore, truncated = false } = page;
      requireInput(Array.isArray(items) && items.length <= pageLimit && truncated === false);
      requireInput(typeof hasMore === 'boolean');
      if (!hasMore && !items.length && (nextPosition === null || nextPosition === afterPosition)) return;
      requireInput(Number.isSafeInteger(nextPosition) && nextPosition > afterPosition);
      await save({
        cursors: { ...state.cursors, [view]: nextPosition },
        items: mergeItems(state.items, items, runIds),
      });
      if (!hasMore) return;
    }
    throw new Error('事件读取达到分页上限，须冻结核实');
  }

  function checkTerminal(runId, status) {
    requireInput(state.items.every(item => item.runId !== runId || !terminal.has(item.status) || item.status === status));
  }

  async function consume(callback, terminalStatus) {
    exactFields(callback, ['eventId', 'laneId', 'attemptId', 'runId', 'at']);
    const { eventId, runId, at } = callback;
    requireId(eventId);
    requireInput(callback.laneId === laneId && callback.attemptId === attemptId && runIds.includes(runId));
    if (terminalStatus !== undefined) requireInput(terminal.has(terminalStatus));
    const time = utcMillis(at);
    const previous = state.callbacks.find(entry => entry.eventId === eventId);
    if (previous) {
      requireInput(previous.runId === runId && previous.at === at);
      // 普通重复通知仍返回空值。看门狗可从已核实的全部回调取证，不再翻页、提交或通知。
      if (terminalStatus === undefined) return null;
      requireInput(!state.pending);
      checkTerminal(runId, terminalStatus);
      return projectEvent(previous, state.cursors);
    }
    if (state.pending) {
      requireInput(state.pending.eventId === eventId && state.pending.runId === runId && state.pending.at === at);
    }
    await save({ cursors: { ...state.cursors, pendingRead: true }, pending: { eventId, runId, at } });
    for (const view of views) await readView(view);
    if (terminalStatus !== undefined) checkTerminal(runId, terminalStatus);
    const last = state.cursors.lastEventAt;
    return save({
      pending: null,
      callbacks: [...state.callbacks, { eventId, runId, at }],
      cursors: { ...state.cursors, pendingRead: false, lastEventAt: last && utcMillis(last) > time ? last : at },
    }, callback);
  }

  // 读取或提交失败后，不让已排队回调偷偷重试；交给控制面核实后从检查点恢复。
  let queue = Promise.resolve();
  return {
    consume(callback, { terminalStatus } = {}) {
      const input = structuredClone(callback);
      queue = queue.then(() => consume(input, terminalStatus));
      return queue;
    },
  };
}
