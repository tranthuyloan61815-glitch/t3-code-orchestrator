import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import schema from '../../../templates/autopilot-state.schema.json' with { type: 'json' };
import { exactFields, requireInput } from './policy.mjs';
import { preflight, scopeDigest } from './preflight.mjs';
import { isProjectRegistry } from './reservations.mjs';
import { assessLifecycle } from './session.mjs';
import { createT3Events } from './t3-events.mjs';

function utc(value) {
  const match = /^(\d{4}-\d\d-\d\d)T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?Z$/u.exec(value);
  return match && Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString().slice(0, 10) === match[1];
}

// 只解释本仓库快照用到的关键字；模板扩展时先拒绝未知约束，避免静默放宽。
const keywords = new Set([
  '$schema', 'title', 'description', '$defs', '$ref', 'type', 'const', 'enum',
  'required', 'properties', 'additionalProperties', 'items', 'minItems', 'maxItems',
  'uniqueItems', 'contains', 'minContains', 'maxContains', 'minimum', 'maximum',
  'minLength', 'maxLength', 'pattern', 'format', 'allOf', 'anyOf', 'oneOf', 'not', 'if', 'then', 'else',
]);

function matches(rule, value) {
  requireInput(Object.keys(rule).every(key => keywords.has(key)));
  const test = branch => matches(branch, value);
  if (rule.$ref && !test(schema.$defs[rule.$ref.slice('#/$defs/'.length)])) return false;
  if ('const' in rule && rule.const !== value) return false;
  if (rule.enum && !rule.enum.includes(value)) return false;
  const type = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
  if (rule.type === 'integer' ? !Number.isSafeInteger(value) : rule.type && rule.type !== type) return false;
  if (type === 'object') {
    if (rule.required?.some(key => !Object.hasOwn(value, key))) return false;
    if (rule.additionalProperties === false &&
        Object.keys(value).some(key => !Object.hasOwn(rule.properties, key))) return false;
    for (const [key, child] of Object.entries(rule.properties ?? {})) {
      if (Object.hasOwn(value, key) && !matches(child, value[key])) return false;
    }
  } else if (type === 'array') {
    if (value.length < rule.minItems || value.length > rule.maxItems) return false;
    if (rule.items && !value.every(item => matches(rule.items, item))) return false;
    if (rule.uniqueItems && value.some((item, i) =>
      value.slice(0, i).some(other => isDeepStrictEqual(item, other)))) return false;
    if (rule.contains) {
      const count = value.filter(item => matches(rule.contains, item)).length;
      if (count < (rule.minContains ?? 1) || count > rule.maxContains) return false;
    }
  } else if (type === 'string') {
    const size = [...value].length;
    if (size < rule.minLength || size > rule.maxLength) return false;
    if (rule.pattern && !new RegExp(rule.pattern, 'u').test(value)) return false;
    if (rule.format && (rule.format !== 'date-time' || !utc(value))) return false;
  } else if (type === 'number') {
    if (!Number.isFinite(value) || value < rule.minimum || value > rule.maximum) return false;
  }
  if (rule.allOf && !rule.allOf.every(test)) return false;
  if (rule.anyOf && !rule.anyOf.some(test)) return false;
  if (rule.oneOf && rule.oneOf.filter(test).length !== 1) return false;
  if (rule.not && test(rule.not)) return false;
  const branch = rule.if && (test(rule.if) ? rule.then : rule.else);
  return !branch || test(branch);
}

export function assertShape(name, value) {
  if (!matches(schema.$defs[name], value)) throw new TypeError('投影不符合快照约束：' + name);
}

export function assertReason(value) {
  requireInput(value !== null && matches(schema.$defs.circuitBreaker.properties.reason, value));
}

export function validateSnapshot(state) {
  if (!matches(schema, state)) throw new TypeError('控制面快照不符合模板');
  const { cycle, metrics, lanes, eventLog, lease, circuitBreaker } = state;
  requireInput(Date.parse(cycle.createdAt) <= Date.parse(cycle.updatedAt) &&
    Date.parse(cycle.createdAt) < Date.parse(cycle.deadline) && lanes.length <= cycle.parallelism);
  requireInput(metrics.started === metrics.running + metrics.terminated &&
    metrics.passed <= metrics.terminated &&
    metrics.passRate === (metrics.terminated ? metrics.passed / metrics.terminated : null));
  requireInput(eventLog.journalPosition === state.revision - 1 &&
    (eventLog.journalDigest === null) === (state.revision === 0) &&
    (eventLog.lastEventId === null) === (state.revision === 0));
  const seen = new Set();
  function unique(kind, id) {
    if (id === null) return;
    const key = kind + ':' + id;
    requireInput(!seen.has(key));
    seen.add(key);
  }

  const occupied = [];
  const closing = lanes.some(lane => ['CLOSING', 'RELAY_PENDING'].includes(lane.status));
  requireInput(closing === (state.phase === 'HANDOFF_RELAY'));
  let running = 0;
  let terminated = 0;
  for (const lane of lanes) {
    unique('lane', lane.laneId);
    requireInput(scopeDigest(lane.scope) === lane.scopeDigest);
    requireInput(Date.parse(lane.deadline) <= Date.parse(cycle.deadline));
    for (const path of lane.scope) {
      const normalized = path.normalize('NFKC').toLowerCase() + '/';
      requireInput(!occupied.some(prior => normalized.startsWith(prior) || prior.startsWith(normalized)));
      occupied.push(normalized);
    }
    let prior = null;
    for (const attempt of lane.attempts) {
      if (lease.exclusive !== 'NONE' || state.phase === 'CYCLE_DONE') requireInput(!attempt.cursors.pendingRead);
      if (attempt.status === 'RETIRED' && attempt.budget.stage !== 'NORMAL') {
        requireInput(attempt.handoff?.deltaHash === null);
      }
      unique('attempt', attempt.attemptId);
      unique('taskHash', attempt.taskHash);
      unique('thread', attempt.childThreadId);
      unique('session', attempt.sessionRef);
      requireInput(attempt.predecessorId === (prior?.attemptId ?? null));
      if (prior) requireInput(prior.status === 'HANDED_OFF' && prior.handoff.deltaHash === attempt.taskHash);
      for (const [i, delivery] of attempt.deliveries.entries()) {
        unique('request', delivery.clientRequestId);
        unique('task', delivery.taskId);
        unique('run', delivery.runId);
        requireInput(delivery.kind === (i ? 'FOLLOWUP' : prior ? 'RELAY' : 'DISPATCH'));
        if (i < attempt.deliveries.length - 1) requireInput(delivery.status === 'SETTLED');
        if (delivery.runId) requireInput(delivery.taskId !== null);
      }
      const last = attempt.deliveries.at(-1);
      if (['RETIRED', 'HANDED_OFF'].includes(attempt.status)) {
        terminated++;
        requireInput(['SETTLED', 'CANCELLED'].includes(last.status));
      } else if (attempt.sessionRef !== null) {
        running++;
      }
      if (attempt.status === 'ACTIVE') requireInput(last.status === 'SENT' && last.runId !== null);
      if (attempt.evidence.sessionVerdict === 'PASS') {
        requireInput(attempt.budget.assistantTurns + attempt.budget.toolCalls >= 15);
      }
      prior = attempt;
    }
    const status = { RESERVED: 'RESERVED', RUNNING: 'ACTIVE', CLOSING: 'CLOSING',
      RELAY_PENDING: 'STOPPING', RETIRED: 'RETIRED', FROZEN: 'FROZEN' };
    requireInput(lane.currentAttemptId === prior.attemptId && prior.status === status[lane.status]);
  }
  requireInput(metrics.running === running && metrics.terminated >= terminated);
  if (circuitBreaker.affectedLaneId) requireInput(seen.has('lane:' + circuitBreaker.affectedLaneId));
  for (const effect of eventLog.pendingEffects) {
    unique('effect', effect.effectId);
    requireInput(effect.fence <= lease.fence && (!effect.laneId || seen.has('lane:' + effect.laneId)));
  }
  return state;
}

function digest(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

// 只交付可按原样序列化的请求；不能让可变容器绕过对象冻结或摘要核验。
function fixedRequest(input) {
  function freeze(value) {
    if (value && typeof value === 'object' && !Object.isFrozen(value)) {
      Object.freeze(value);
      for (const child of Object.values(value)) freeze(child);
    }
    return value;
  }
  try {
    const request = structuredClone(input);
    if (isDeepStrictEqual(request, JSON.parse(JSON.stringify(request)))) return freeze(request);
  } catch { /* 非法请求按核验失败处理，不能签发动作。 */ }
  return null;
}

// 目录由控制服务预先建立。独占创建失败时绝不根据时间删除别人的锁。
export function fileStorage(directory, io = fs) {
  const snapshot = join(directory, 'state.json');
  const journal = join(directory, 'events.jsonl');
  const lock = join(directory, 'writer.lock');
  function read(path) {
    try { return io.readFileSync(path, 'utf8'); }
    catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }
  function write(fd, data) {
    try {
      io.writeFileSync(fd, data, 'utf8');
      io.fsyncSync(fd);
    } catch (error) {
      try { io.closeSync(fd); } catch { /* 保留首次写入或刷盘错误。 */ }
      throw error;
    }
    io.closeSync(fd);
  }
  function syncDirectory() {
    if (process.platform === 'win32') return;
    const fd = io.openSync(directory, 'r');
    try { io.fsyncSync(fd); }
    finally { io.closeSync(fd); }
  }
  return {
    exclusive(fn) {
      const fd = io.openSync(lock, 'wx', 0o600);
      try { return fn(); }
      finally {
        io.closeSync(fd);
        io.unlinkSync(lock);
      }
    },
    load: () => ({ snapshot: read(snapshot), journal: read(journal) }),
    append(line) {
      write(io.openSync(journal, 'a', 0o600), line);
      syncDirectory();
    },
    replace(data) {
      const temp = join(directory, 'state.' + randomUUID() + '.tmp');
      const fd = io.openSync(temp, 'wx', 0o600);
      try {
        write(fd, data);
        io.renameSync(temp, snapshot);
      } catch (error) {
        try { io.unlinkSync(temp); } catch { /* 清理失败不能覆盖原异常。 */ }
        throw error;
      }
      syncDirectory();
    },
  };
}

export function versionOf(state) {
  const { lease: { ownerThreadId, fence }, revision, cycle: { cycleId } } = state;
  return { cycleId, ownerThreadId, fence, revision };
}

function verifyWriter(state, version, at, takeover) {
  requireInput(isDeepStrictEqual(version, versionOf(state)));
  assertShape('time', at);
  requireInput(Date.parse(at) >= Date.parse(state.cycle.updatedAt));
  if (!takeover) requireInput(Date.parse(at) < Date.parse(state.lease.expiresAt));
}

// 索引仅由已确认的日志构造，换一轮修复也不遗忘旧请求号和旧任务。
function newIndex() {
  return { events: new Map(), tickets: new Map(), reservations: new Map(), transactions: new Map(), history: new Set(),
    claims: new Map(), receipts: new Map(), reads: new Map(), checkpoints: new Map(), release: null };
}

function releaseFor(state, event) {
  return state.lanes.filter(lane => lane.status === 'RETIRED' ||
    (event.type === 'HANDOFF' && lane.laneId === event.laneId)).map(lane => lane.attempts.at(-1).taskHash);
}

function matchesRegistry(registry, state, index) {
  if (!isProjectRegistry(registry, state.cycle.projectId)) return false;
  // 同项目同版本也不能替代原事务。历史缺证只允许读取和对账，不签发新许可。
  for (const [id, expected] of index.transactions) {
    if (!id || !isDeepStrictEqual(registry.getTransaction(id), expected)) return false;
  }
  return true;
}

function step(state, index, command, reduce) {
  const { event, version, at } = command;
  exactFields(command, ['event', 'version', 'at'], ['transactionId']);
  verifyWriter(state, version, at, event.type === 'TAKEOVER');
  const slots = event.type === 'ADMIT' ? event.slots : event.type === 'HANDOFF' && event.next ? [event.next] : [];
  if (Object.hasOwn(command, 'transactionId')) {
    assertShape('id', command.transactionId);
    requireInput(slots.length > 0 && !index.transactions.has(command.transactionId));
  }
  for (const slot of slots) requireInput(Number.isSafeInteger(slot.preflight.version) && slot.preflight.version > 0);
  if (slots.length) index.transactions.set(command.transactionId, {
    release: releaseFor(state, event), receipts: slots.map(slot => slot.preflight),
  });
  assertShape('id', event.eventId);
  requireInput(!index.events.has(event.eventId) && state.phase !== 'CYCLE_DONE');
  const next = structuredClone(state);
  reduce(next, event, at, index);
  next.revision++;
  next.cycle.updatedAt = at;
  next.eventLog.journalPosition++;
  next.eventLog.lastEventId = event.eventId;
  next.eventLog.journalDigest = digest({ previous: state.eventLog.journalDigest, command, next });
  validateSnapshot(next);
  index.events.set(event.eventId, event);
  if (event.type === 'INTENT' && next.eventLog.pendingEffects.some(e => e.effectId === event.effectId)) {
    requireInput(!index.tickets.has(event.effectId));
    index.tickets.set(event.effectId, Object.freeze({ ...versionOf(next), effectId: event.effectId }));
  }
  return next;
}

function initial(state) {
  validateSnapshot(state);
  requireInput(state.phase === 'IDLE' && state.revision === 0 && state.cycle.fixRounds === 0 &&
    !state.eventLog.pendingEffects.length && state.metrics.started === 0);
  return state;
}

function parse(value) {
  try { return JSON.parse(value); }
  catch { throw new Error('快照或事件日志损坏，已停止归并'); }
}

const fault = (event, reason, laneId = null) => ({ type: 'FAULT', eventId: event.eventId, reason, laneId });

// 只接受可信计量投影。所有入口统一把缺项写成 null，保留可确认的服务端信号。
function projectBudget(sample) {
  const keys = ['calls', 'assistantTurns', 'toolCalls', 'inputTokens', 'userTurns', 'contextHeadroom'];
  const fields = [...keys, 'stage', 'handoffStatus', 'measuredAt'];
  const budget = Object.fromEntries(fields.map(key => [key, sample?.[key] ?? null]));
  for (const key of keys) if (!matches(schema.$defs.count, budget[key])) budget[key] = null;
  if (!matches(schema.$defs.time, budget.measuredAt)) budget.measuredAt = null;
  if (!['ok', 'warn', 'rotate_required'].includes(budget.handoffStatus)) budget.handoffStatus = null;
  if (!['NORMAL', 'CHECKPOINT_70', 'WARN_75', 'RELAY_85', 'HARD_STOP'].includes(budget.stage)) {
    budget.stage = 'UNKNOWN';
  }
  if (budget.stage === 'NORMAL' && assessLifecycle(budget).budget === 'CHECKPOINT_70') {
    budget.stage = 'CHECKPOINT_70';
  }
  return budget;
}

function project(state, index, event) {
  if (event.type === 'BUDGET' || event.type === 'COMPLETE') event.budget = projectBudget(event.budget);
  if (['RECEIPT', 'RECONCILE'].includes(event.type) && index.reservations.has(event.ticket?.effectId) &&
      event.result && event.result.ok !== false) {
    const previous = state.lanes.find(lane =>
      lane.attempts.at(-1).deliveries.at(-1).clientRequestId === event.ticket.effectId)?.attempts.at(-1);
    event.result.budget = !previous?.sessionRef && event.result.sessionRef === null && event.result.budget == null
      ? null : projectBudget(event.result.budget);
  }
  if (event.type === 'COMPLETE' && event.completion != null) {
    const proof = event.completion;
    const fields = ['clientRequestId', 'taskId', 'childThreadId', 'runId'];
    if (!fields.every(key => matches(schema.$defs.id, proof[key])) ||
        !matches(schema.$defs.time, proof.at) || Object.keys(proof).length !== fields.length + 1) {
      return { event: fault(event, 'EVIDENCE') };
    }
  }
  const slots = event.type === 'ADMIT' ? event.slots : event.type === 'HANDOFF' && event.next ? [event.next] : [];
  const requests = [];
  for (const slot of slots) {
    const scope = event.type === 'ADMIT' ? slot.scope : state.lanes.find(l => l.laneId === event.laneId)?.scope;
    const request = slot.request;
    delete slot.request;
    const checked = preflight(request, []);
    if (!checked.ok || slot.preflight?.ok === false) return { event: fault(event, 'LOCAL_BLOCK') };
    requireInput(checked.scopeDigest === scopeDigest(scope));
    if (Object.hasOwn(request.payload, 'clientRequestId')) {
      requireInput(request.payload.clientRequestId === slot.clientRequestId);
    }
    if (slot.preflight) requireInput(isDeepStrictEqual(slot.preflight, checked));
    slot.preflight = checked;
    requests.push(request);
  }
  return { event, requests, slots };
}

// 账本按到达顺序追加。显式完成凭据无论何时补交，都必须与原回调而非末项一致。
function matchesCompletion(index, event) {
  const checkpoint = index.checkpoints.get(event.attemptId);
  // 没有读者账本时，独立可信凭据仍由归并器核对完整映射、领用时间和期限。
  if (!checkpoint) return true;
  const { runId, at } = event.completion;
  return !checkpoint.pending && checkpoint.callbacks.some(entry =>
    entry.eventId === event.eventId && entry.runId === runId && entry.at === at) &&
    !checkpoint.items.some(item => item.runId === runId && ['failed', 'cancelled'].includes(item.status));
}

// 期限只禁止新动作。受控读者可补齐截止前同一回调的意图、各页和最终去重记录。
function timelyBackfill(state, index, event, at, fromReader) {
  if (!fromReader || event.type !== 'CURSORS') return false;
  const lane = state.lanes.find(item => item.laneId === event.laneId);
  if (lane?.currentAttemptId !== event.attemptId ||
      !['RUNNING', 'CLOSING', 'RELAY_PENDING'].includes(lane.status)) return false;
  const attempt = lane.attempts.at(-1);
  const delivery = attempt.deliveries.at(-1);
  const claim = index.claims.get(delivery.clientRequestId);
  const { pending, callbacks } = event.checkpoint;
  const original = pending ?? callbacks.find(entry => entry.eventId === event.readId);
  if (!original) return false;
  const end = Date.parse(original.at);
  const due = Math.min(Date.parse(lane.deadline), Date.parse(state.cycle.deadline));
  return delivery.status === 'SENT' && delivery.taskId && attempt.childThreadId && attempt.sessionRef &&
    event.readId === original.eventId && delivery.runId === original.runId &&
    end >= Date.parse(claim?.claimedAt) && end >= Date.parse(attempt.budget.measuredAt) &&
    end < due && due <= Date.parse(at);
}

function reserveBatch(state, index, projection, at, reduce, reservations, save) {
  const { event, slots, requests } = projection;
  // 先在副本上验完整控制面转移，避免无效交接释放旧写集。重放仅使用已记账的摘要。
  const draft = structuredClone(state);
  reduce(draft, event, at, structuredClone(index));
  validateSnapshot(draft);
  if (draft.circuitBreaker.open) return save(state, index, fault(event, draft.circuitBreaker.reason), at);
  // 每次尝试独立编号，并将编号纳入日志摘要。登记器持有互斥直到日志确认。
  const transaction = { transactionId: randomUUID(), recorded: false };
  let attempted = false;
  let saved;
  const result = reservations.reserveBatch(requests, {
    release: releaseFor(state, event), transactionId: transaction.transactionId,
    commit(receipts) {
      if (attempted) return false;
      attempted = true;
      try {
        requireInput(Array.isArray(receipts) && receipts.length === slots.length);
        for (const [i, slot] of slots.entries()) {
          const { version, ...receipt } = receipts[i];
          requireInput(isDeepStrictEqual(receipt, slot.preflight));
          slot.preflight.version = version;
        }
        saved = save(state, index, event, at, transaction);
        return true;
      } catch (error) {
        // 先让登记器按实际追加结果发布或回滚，再向上层转交首次异常。
        transaction.error = error;
        return transaction.recorded;
      }
    },
  });
  if (Object.hasOwn(transaction, 'error')) throw transaction.error;
  if (!result?.ok && !attempted) return save(state, index, fault(event, 'LOCAL_BLOCK'), at);
  requireInput(result?.ok && saved);
  return saved;
}

export function createStateStore(storage, reduce, { clock = () => new Date().toISOString(),
  verifyStopped = () => false, reservations } = {}) {
  const permits = new Map();
  const live = new Set();
  let blocked = false;
  function locked(fn, receiving = false) {
    if (blocked) throw new Error('存储异常，须重新校验后恢复');
    if (!receiving) return storage.exclusive(fn);
    // 回执到达即停发，只有成功取得写锁才能归并。入锁失败后原实例永久封锁。
    blocked = true;
    return storage.exclusive(() => {
      blocked = false;
      return fn();
    });
  }
  function persist(record, state, transaction) {
    const line = record && JSON.stringify(record) + '\n';
    try {
      if (line) storage.append(line);
      if (transaction) transaction.recorded = true;
      storage.replace(JSON.stringify(state));
    } catch (error) {
      blocked = true;
      if (transaction && !transaction.recorded) {
        // 追加可能写完后才抛错。仍在写锁内，须逐字匹配带本次唯一编号的完整尾记录。
        try { transaction.recorded = storage.load().journal?.endsWith(line) === true; }
        catch { /* 读回也失败时不发布，保留最初的写入异常。 */ }
      }
      throw error;
    }
  }

  // 只调用确定性归并器。先验证完整链和快照锚点，最后才允许修补落后的快照。
  function recover() {
    const { snapshot, journal } = storage.load();
    requireInput(journal?.endsWith('\n'));
    const [head, ...lines] = journal.slice(0, -1).split('\n');
    const genesis = parse(head);
    exactFields(genesis, ['initial', 'digest']);
    requireInput(digest(genesis.initial) === genesis.digest);
    let state = initial(genesis.initial);
    const saved = snapshot === null ? null : validateSnapshot(parse(snapshot));
    requireInput(saved ? saved.revision <= lines.length : lines.length === 0);
    const index = newIndex();
    if (saved?.revision === 0) requireInput(isDeepStrictEqual(saved, state));
    for (const line of lines) {
      const record = parse(line);
      exactFields(record, ['command', 'digest']);
      state = step(state, index, record.command, reduce);
      requireInput(record.digest === state.eventLog.journalDigest);
      if (saved?.revision === state.revision) requireInput(isDeepStrictEqual(saved, state));
    }
    if (saved?.revision !== state.revision) persist(null, state);
    return { state, index };
  }
  function save(state, index, event, at, transaction) {
    const command = { version: versionOf(state), event, at };
    if (transaction) command.transactionId = transaction.transactionId;
    const next = step(state, index, command, reduce);
    persist({ command, digest: next.eventLog.journalDigest }, next, transaction);
    const ticket = event.type === 'INTENT' ? index.tickets.get(event.effectId) : undefined;
    if (ticket) permits.set(ticket.effectId, ticket);
    return { state: next, applied: true, ticket };
  }

  function applyLocked({ state, index }, version, input, at, fromReader = false) {
    verifyWriter(state, version, at, input.type === 'TAKEOVER');
    requireInput(input.type !== 'CLAIM');
    if (input.type === 'CURSORS' && !fromReader) requireInput(!Object.hasOwn(input, 'checkpoint'));
    const projection = project(state, index, structuredClone(input));
    let { event } = projection;
    requireInput(isDeepStrictEqual(event, parse(JSON.stringify(event))));
    assertShape('id', event.eventId);
    const prior = index.events.get(event.eventId);
    if (prior) {
      const original = structuredClone(prior);
      if (original.type === 'ADMIT') for (const slot of original.slots) delete slot.preflight.version;
      if (original.type === 'HANDOFF' && original.next) delete original.next.preflight.version;
      requireInput(isDeepStrictEqual(original, event));
      return { state, applied: false };
    }
    const receipt = ['RECEIPT', 'RECONCILE'].includes(event.type);
    if (receipt) {
      const { ticket, result } = event;
      requireInput(isDeepStrictEqual(ticket, index.tickets.get(ticket.effectId)));
      if (event.type === 'RECEIPT') requireInput(ticket.fence === state.lease.fence &&
        ticket.ownerThreadId === state.lease.ownerThreadId && index.claims.has(ticket.effectId));
      if (index.receipts.has(ticket.effectId) && isDeepStrictEqual(index.receipts.get(ticket.effectId), result)) {
        return { state, applied: false };
      }
      if (event.type === 'RECEIPT') requireInput(live.has(ticket.effectId));
    }
    if (event.type === 'TAKEOVER') {
      requireInput(verifyStopped(versionOf(state)) === true);
    } else if (!state.circuitBreaker.open && event.type !== 'FAULT') {
      const overdue = state.lanes.find(lane => lane.status !== 'RETIRED' && Date.parse(lane.deadline) <= Date.parse(at));
      const expired = overdue || Date.parse(state.cycle.deadline) <= Date.parse(at);
      const completion = event.type === 'COMPLETE' && event.completion;
      const needsRegistry = ['ADMIT', 'HANDOFF'].includes(event.type) ||
        (event.type === 'COMPLETE' && event.handoff) || (event.type === 'INTENT' && event.kind === 'DISPATCH');
      if (completion && !matchesCompletion(index, event)) {
        event = fault(event, expired ? 'TIMEOUT' : 'EVIDENCE', overdue?.laneId);
      } else if (expired && !receipt && !completion && !timelyBackfill(state, index, event, at, fromReader)) {
        event = fault(event, 'TIMEOUT', overdue?.laneId);
      } else if (needsRegistry) {
        if (!matchesRegistry(reservations, state, index)) event = fault(event, 'LOCAL_BLOCK');
        else if (projection.requests?.length) return reserveBatch(state, index, projection, at, reduce, reservations, save);
      }
    }
    // 仅本实例正在执行的动作可并行。孤立意图、未知结果和恢复实例必须先按原票对账。
    if (event.type === 'INTENT' && !['CANCEL', 'PAUSE'].includes(event.kind)) {
      requireInput(state.eventLog.pendingEffects.every(effect =>
        effect.status === 'INTENT' && live.has(effect.effectId)));
    }
    const result = save(state, index, event, at);
    if (receipt) live.delete(event.ticket.effectId);
    return result;
  }

  return {
    initialize(seed) {
      return locked(() => {
        const { snapshot, journal } = storage.load();
        requireInput(snapshot === null && journal === null);
        const state = initial(structuredClone(seed));
        persist({ initial: state, digest: digest(state) }, state);
        return state;
      });
    },
    read: () => locked(() => recover().state),
    outstanding: () => locked(() => {
      const { state, index } = recover();
      return state.eventLog.pendingEffects.map(effect => {
        const ticket = index.tickets.get(effect.effectId);
        const status = effect.status === 'UNCERTAIN' ? 'UNCERTAIN' : live.has(effect.effectId) ? 'CLAIMED'
          : permits.has(effect.effectId) && ticket.revision === state.revision ? 'INTENT' : 'UNCERTAIN';
        return { ticket, status };
      });
    }),
    // 每页和最终确认都携带前序摘要。外部翻页不持锁，原代号和当前检查点必须仍匹配。
    openReader(version, laneId, attemptId, readPage) {
      const { runIds, checkpoint } = locked(() => {
        const { state, index } = recover();
        verifyWriter(state, version, clock(), false);
        const lane = state.lanes.find(item => item.laneId === laneId);
        const attempt = lane?.attempts.find(item => item.attemptId === attemptId);
        requireInput(attempt?.sessionRef);
        return { runIds: attempt.deliveries.map(item => item.runId), checkpoint: index.checkpoints.get(attemptId) };
      });
      const fence = version.fence;
      return createT3Events({ laneId, attemptId, runIds, checkpoint, readPage,
        commit(next, callback, previousDigest) {
          return locked(() => {
            const current = recover();
            const latest = versionOf(current.state);
            requireInput(latest.fence === fence);
            const event = { type: 'CURSORS', laneId, attemptId, eventId: randomUUID(),
              readId: (next.pending ?? callback).eventId, previousDigest, cursors: next.cursors, checkpoint: next };
            const saved = applyLocked(current, latest, event, clock(), true);
            return saved.applied && !saved.state.circuitBreaker.open;
          });
        },
      });
    },
    apply(version, input) {
      return locked(() => applyLocked(recover(), version, input, clock()), ['RECEIPT', 'RECONCILE'].includes(input.type));
    },
    // 锁外执行结束后才读取最新状态；归并失败仅冻结原票，不重发外部请求。
    receive(ticket, result) {
      return locked(() => {
        const current = recover();
        const { state, index } = current;
        const at = clock();
        const pending = state.eventLog.pendingEffects.find(item => item.effectId === ticket.effectId);
        const late = pending?.status === 'UNCERTAIN' && ticket.fence === state.lease.fence &&
          ticket.ownerThreadId === state.lease.ownerThreadId && live.has(ticket.effectId);
        const event = { type: late ? 'RECONCILE' : 'RECEIPT', eventId: 'receipt:' + ticket.revision, ticket, result };
        try {
          return applyLocked(current, versionOf(state), event, at);
        } catch (error) {
          if (blocked || state.circuitBreaker.open || state.phase === 'CYCLE_DONE') throw error;
          const fresh = recover();
          return save(fresh.state, fresh.index, fault({ eventId: randomUUID() }, 'EVIDENCE'), at);
        }
      }, true);
    },
    // 领用也写入日志。成功刷盘以后才把动作交给锁外执行器。
    consume(ticket, request) {
      return locked(() => {
        requireInput(ticket && permits.get(ticket.effectId) === ticket);
        permits.delete(ticket.effectId);
        const { state, index } = recover();
        const { effectId, ...version } = ticket;
        const at = clock();
        verifyWriter(state, version, at, false);
        requireInput(isDeepStrictEqual(index.tickets.get(effectId), ticket));
        const effect = state.eventLog.pendingEffects.find(item => item.effectId === effectId);
        requireInput(effect?.status === 'INTENT');
        const finalRequest = effect.kind === 'DISPATCH' ? fixedRequest(request) : null;
        function verifyDispatch(current) {
          const lane = current.lanes.find(item => item.laneId === effect.laneId);
          const { deadline, ...binding } = index.reservations.get(effectId);
          const checked = finalRequest && matchesRegistry(reservations, current, index) &&
            reservations.verify(binding.taskHash, finalRequest, binding.version);
          if (deadline !== lane.deadline || !isDeepStrictEqual(checked, { ok: true, ...binding })) {
            save(current, index, fault({ eventId: randomUUID() }, 'LOCAL_BLOCK', effect.laneId), at);
            throw new Error('发前登记核验失败，已停派');
          }
        }
        if (!state.circuitBreaker.open) {
          const overdue = state.lanes.find(lane => lane.status !== 'RETIRED' && Date.parse(lane.deadline) <= Date.parse(at));
          if (overdue || Date.parse(at) >= Date.parse(state.cycle.deadline)) {
            save(state, index, fault({ eventId: randomUUID() }, 'TIMEOUT', overdue?.laneId), at);
            throw new Error('动作许可已超过截止时间，已停派');
          }
          if (effect.kind === 'DISPATCH') verifyDispatch(state);
        } else requireInput(['CANCEL', 'PAUSE'].includes(effect.kind));
        const claimed = save(state, index, { type: 'CLAIM', eventId: randomUUID(), ticket }, at);
        // 写入领用记录期间同项目可能确认了冻结。返回动作前再核对同一个不可变副本。
        if (effect.kind === 'DISPATCH') verifyDispatch(claimed.state);
        live.add(effectId);
        return finalRequest ? Object.freeze({ ...effect, request: finalRequest }) : effect;
      });
    },
  };
}
