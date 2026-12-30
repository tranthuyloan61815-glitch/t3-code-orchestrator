import { createHash } from 'node:crypto';
import { exactFields, requireInput } from './policy.mjs';
import { requireId, utcMillis } from './t3-events.mjs';

// 这里只归并执行器已核验的回执。暂停成功和任务停止都不能自行解除本地冻结。
export function freezeWatchdog(target, { pause, cancel } = {}) {
  const { scheduledTaskId, taskId, runId } = target;
  const paused = scheduledTaskId && pause?.scheduledTaskId === scheduledTaskId && pause.enabled === false;
  const stopped = taskId && runId && cancel?.taskId === taskId && cancel.runId === runId &&
    ['cancelled', 'completed', 'failed'].includes(cancel.status) && cancel.pendingWork === false;
  return {
    status: 'FROZEN',
    frozen: true,
    pausePending: target.enabled !== false && !paused,
    cancelPending: !!taskId && !stopped,
  };
}

function freeze(target, reason, mapping) {
  return { ...freezeWatchdog({ ...target, ...mapping }), reason, ...(mapping && { mapping }) };
}

const identity = ['clientRequestId', 'taskId', 'childThreadId', 'runId'];

function projectMapping(entry) {
  return Object.fromEntries(identity.map(field => [field, entry[field]]));
}

function checkMapping(target, mapping, partial = false) {
  exactFields(mapping, identity);
  const merged = projectMapping(target);
  for (const field of identity) {
    if (partial && field !== 'clientRequestId' && mapping[field] === null) continue;
    requireId(mapping[field]);
    requireInput(target[field] === null || target[field] === mapping[field]);
    merged[field] = mapping[field];
  }
  return merged;
}

// 适配器只返回脱敏映射，须遍历所有页才能排除多重映射；不接受仅有最近运行的摘要。
async function findDelivery(target, listPage) {
  const visited = new Set();
  let cursor = null;
  let match;
  do {
    requireInput(visited.size < 10 && !visited.has(cursor));
    visited.add(cursor);
    const page = await listPage({ cursor, includeSubagents: true, limit: 100,
      projectId: target.projectId, clientRequestId: target.clientRequestId });
    exactFields(page, ['items', 'nextCursor']);
    requireInput(Array.isArray(page.items) && page.items.length <= 100);
    for (const entry of page.items) {
      requireId(entry.clientRequestId);
      if (entry.clientRequestId !== target.clientRequestId) continue;
      exactFields(entry, ['clientRequestId', 'projectId', 'parentThreadId', 'childThreadId',
        'taskId', 'runId', 'status'], ['eventId', 'at', 'pendingWork', 'evidenceComplete']);
      requireInput(!match && entry.projectId === target.projectId && entry.parentThreadId === target.parentThreadId);
      checkMapping(target, projectMapping(entry));
      match = { ...entry };
    }
    cursor = page.nextCursor;
    if (cursor !== null) requireId(cursor);
  } while (cursor !== null);
  requireInput(match);
  return match;
}

function checkEnd(target, end, time) {
  requireId(end.eventId);
  requireInput(target.eventId == null || target.eventId === end.eventId);
  const ended = utcMillis(end.at);
  requireInput(ended <= time && (target.sentAt == null || ended >= utcMillis(target.sentAt)));
  return ended;
}

// 只保存并重放脱敏投影。最后回调时间可能晚于本次结束时间，不能用它替换原时间。
function recovered(target, mapping, end, cursors, time, due) {
  exactFields(end, ['eventId', 'at', 'status']);
  const { eventId, at, status } = end;
  requireInput(['completed', 'failed', 'cancelled'].includes(status));
  const ended = checkEnd(target, end, time);
  requireInput(ended < due && !target.pendingRead);
  exactFields(cursors, ['messages', 'activity', 'pendingRead', 'seenDigest', 'lastEventAt']);
  requireInput(cursors.pendingRead === false && utcMillis(cursors.lastEventAt) >= ended);
  requireInput([cursors.messages, cursors.activity].every(value => Number.isSafeInteger(value) && value >= -1));
  requireInput(typeof cursors.seenDigest === 'string' && /^[a-f0-9]{64}$/.test(cursors.seenDigest));
  const event = { eventId, laneId: target.laneId, attemptId: target.attemptId, runId: mapping.runId,
    cursors: { ...cursors } };
  return { status: 'RECOVERED', terminalStatus: status, event, mapping,
    ...(status === 'completed' && { completion: { ...mapping, at } }) };
}

// 事件已读不代表业务已结清。重启只交回本地凭据，旧版没有终态类别的确认记录须冻结核实。
function replay(target, record, time, due, concurrent) {
  exactFields(record, ['phase', 'outcome', 'projectId', 'parentThreadId', 'mapping'], ['end', 'cursors']);
  requireInput(record.projectId === target.projectId && record.parentThreadId === target.parentThreadId);
  const { phase, outcome } = record;
  const mapping = checkMapping(target, record.mapping, phase === 'PROCESSING' || phase === 'UNKNOWN');
  if (phase === 'PENDING_COMPLETION' && outcome === 'RECOVERED') {
    try {
      const result = recovered(target, mapping, record.end, record.cursors, time, due);
      return concurrent ? { status: 'DUPLICATE', mapping } : result;
    } catch {
      return freeze(target, 'EVIDENCE', mapping);
    }
  }
  if (phase !== 'CONFIRMED' || !['WAITING', 'TIMEOUT'].includes(outcome)) {
    return freeze(target, 'EVIDENCE', mapping);
  }
  if (outcome === 'TIMEOUT' || (outcome === 'WAITING' && time >= due)) return freeze(target, 'TIMEOUT', mapping);
  return { status: 'DUPLICATE', mapping };
}

// claim(key, initial) 原子落盘后返回 true，已占用则返回完整旧记录。布尔拒绝不能证明结果已确认。
// saveClaim(key, next, previous) 仅在前态匹配且写入成功时返回 true；失败保留原认领供重启核实。
async function reconcile(target, { claim, saveClaim, listPage, consume }, key, time, due, concurrent = false) {
  const { projectId, parentThreadId, laneId, attemptId } = target;
  let record = { phase: 'PROCESSING', outcome: null, projectId, parentThreadId, mapping: projectMapping(target) };
  checkMapping(target, record.mapping, true);
  const claimed = await claim(key, structuredClone(record));
  if (claimed !== true) return replay(target, claimed, time, due, concurrent);

  async function persist(patch) {
    const next = { ...record, ...patch };
    requireInput(await saveClaim(key, structuredClone(next), structuredClone(record)) === true);
    record = next;
  }

  // 记录只跟随已确认的写入，候选映射独立保留，首次保存失败也不能丢失取消目标。
  let mapping = record.mapping;
  try {
    requireInput(typeof saveClaim === 'function' && target.waitKey !== key);
    const delivery = await findDelivery(target, listPage);
    mapping = projectMapping(delivery);
    // 先保存唯一映射。即使后续读取中断，重启仍能定位待取消的任务。
    await persist({ mapping });
    if (delivery.status === 'running') {
      const expired = time >= due;
      await persist({ phase: 'CONFIRMED', outcome: expired ? 'TIMEOUT' : 'WAITING' });
      return expired ? freeze(target, 'TIMEOUT', mapping) : { status: 'WAITING', waitKey: key, mapping };
    }
    requireInput(['completed', 'cancelled', 'failed'].includes(delivery.status));
    requireInput(delivery.pendingWork === false && delivery.evidenceComplete === true);
    if (checkEnd(target, delivery, time) >= due) {
      await persist({ phase: 'CONFIRMED', outcome: 'TIMEOUT' });
      return freeze(target, 'TIMEOUT', mapping);
    }
    // 只把原回调五字段交给归并器。完成凭据单独交给控制面，不把补录时间当结束时间。
    const { eventId, runId, at, status } = delivery;
    const event = await consume({ eventId, laneId, attemptId, runId, at }, { terminalStatus: status });
    requireInput(event?.eventId === eventId && event.laneId === laneId &&
      event.attemptId === attemptId && event.runId === runId);
    const end = { eventId, at, status };
    const result = recovered(target, mapping, end, event.cursors, time, due);
    await persist({ phase: 'PENDING_COMPLETION', outcome: 'RECOVERED', end, cursors: result.event.cursors });
    return result;
  } catch {
    try {
      await persist({ phase: 'UNKNOWN', mapping });
    } catch {
      // 处理中记录仍阻止重查，但未落盘的候选只能交给本次处置方。
      if (record.mapping !== mapping) return { ...freeze(target, 'EVIDENCE', mapping), mappingPersisted: false };
    }
    return freeze(target, 'EVIDENCE', mapping);
  }
}

// 同一执行器内排队等待本次认领落定。重启不能借用进程内结果，只看持久化证据。
const inFlight = new WeakMap();

export async function wakeWatchdog(input, adapters) {
  const target = { ...input };
  const { cycleId, laneId, attemptId, deadline, now, lastEventAt, staleAfterMs } = target;
  if (target.frozen || target.circuitOpen || target.pausePending || target.cancelPending ||
      target.enabled === false || target.deliveryStatus === 'CANCEL_REQUESTED') {
    return { status: 'FROZEN', frozen: true };
  }
  // 由控制面传入当前交付状态作为业务确认，保持原调用约定，不另发确认请求。
  if (['SETTLED', 'CANCELLED'].includes(target.deliveryStatus)) return { status: 'SETTLED' };

  try {
    const time = utcMillis(now);
    const due = utcMillis(deadline);
    const orphaned = target.orphaned || target.pendingRead || ['INTENT', 'UNCERTAIN'].includes(target.deliveryStatus);
    if (time < due && !target.restart && !orphaned) {
      const last = utcMillis(lastEventAt ?? target.sentAt);
      requireInput(time >= last && Number.isSafeInteger(staleAfterMs) && staleAfterMs >= 60000);
      if (time - last < staleAfterMs) return { status: 'HEALTHY' };
    }
    for (const id of [cycleId, laneId, attemptId, target.projectId, target.parentThreadId, target.clientRequestId]) {
      requireId(id);
    }
    const key = createHash('sha256').update(JSON.stringify([cycleId, laneId, attemptId, due])).digest('hex');
    const { claim } = adapters;
    if (target.restart) return await reconcile(target, adapters, key, time, due);
    if (!inFlight.has(claim)) inFlight.set(claim, new Map());
    const pending = inFlight.get(claim);
    if (pending.has(key)) {
      await pending.get(key);
      return await reconcile(target, adapters, key, time, due, true);
    }
    const operation = reconcile(target, adapters, key, time, due);
    pending.set(key, operation);
    try {
      return await operation;
    } finally {
      pending.delete(key);
    }
  } catch {
    return freeze(target, 'EVIDENCE');
  }
}
