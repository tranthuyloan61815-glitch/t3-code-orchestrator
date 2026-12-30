import { BRIDGE_RECONCILIATION } from '../../../spec/bridge.ts'
import { attemptKey, binding, check, equal, id, integer, key, matches, origin, pick } from './protocol.mjs'

const claimFields = ['cycleId', 'laneId', 'attemptId', 'deadline', 'clientRequestId', 'claimRef', 'pageLimit']
const kinds = { messages: ['human', 'agent', 'assistant', 'system'], activity: ['tool', 'delivery', 'terminal'] }

function summary(raw, r) {
  check(raw?.projectId === r.projectId && raw.parentThreadId === r.parentThreadId, 'SCOPE')
  check(typeof raw.writable === 'boolean' && Array.isArray(raw.pendingRequestIds)
    && raw.pendingRequestIds.every(id)
    && ['queued', 'running', 'completed', 'cancelled', 'failed', 'unknown'].includes(raw.status), 'HISTORY')
  return { ...origin(r), ...binding(raw), ...pick(raw, ['writable', 'pendingRequestIds', 'status']) }
}

function streamPage(name, raw, r, seen) {
  const before = r[name].afterPosition
  check(Array.isArray(raw?.items) && raw.items.length <= r.limit && typeof raw.hasMore === 'boolean'
    && Number.isSafeInteger(raw.nextPosition) && raw.nextPosition >= before
    && (!raw.hasMore || raw.nextPosition > before), 'HISTORY')
  const items = []
  for (const item of raw.items) {
    check(id(item?.itemId) && id(item.runId) && (item.messageId === null || id(item.messageId))
      && kinds[name].includes(item.kind) && id(item.evidenceRef), 'HISTORY')
    const projected = pick(item, ['itemId', 'runId', 'messageId', 'kind', 'evidenceRef'])
    if (seen.has(item.itemId)) {
      check(equal(seen.get(item.itemId), projected), 'HISTORY')
    } else {
      seen.set(item.itemId, projected)
      items.push(projected)
    }
  }
  check(!items.length || raw.nextPosition > before, 'HISTORY')
  return { items, nextPosition: raw.nextPosition, hasMore: raw.hasMore }
}

// 本地只保留已归并页的位置。持久资格和扣页在交接事务核对，重建适配器不能重领。
export function preparePage(pages, r, view, read) {
  const init = r.reason === 'initialize'
  const reasons = read ? BRIDGE_RECONCILIATION.readReasons : BRIDGE_RECONCILIATION.listReasons
  check(reasons.includes(r.reason) && id(r.cycleId), 'POLICY')
  check([r.limit, r.pageLimit, r.pageNumber].every(n => integer(n) && n > 0)
    && r.pageNumber <= r.pageLimit, 'HISTORY')
  const pageKey = init ? key('initialize', r.projectId, r.parentThreadId, r.cycleId) : attemptKey(r)
  const last = pages.get(pageKey)
  const claim = pick(r, init ? ['deadline', 'pageLimit'] : claimFields)
  if (last) {
    const startRead = read && !last.positions && !last.more && last.found
    check((last.more || startRead) && last.number + 1 === r.pageNumber && equal(last.claim, claim)
      && last.parentThreadId === r.parentThreadId, 'HISTORY')
  } else {
    check(r.pageNumber === 1, 'HISTORY')
  }
  if (init) {
    check(!Object.hasOwn(r, 'claimRef') && !Object.hasOwn(r, 'clientRequestId'), 'POLICY')
  } else {
    check([r.laneId, r.attemptId, r.clientRequestId, r.claimRef].every(id)
      && view.claim?.type === 'RECONCILIATION_CLAIM' && equal(pick(view.claim, claimFields), claim)
      && view.claim.chargedPages === r.pageNumber - 1 && view.claim.pendingPage === null
      && view.task?.clientRequestId === r.clientRequestId, 'HISTORY')
  }
  const page = { claim, parentThreadId: r.parentThreadId, number: r.pageNumber,
    cursors: new Set(last?.cursors), found: last?.found }
  let args
  if (read) {
    check(!last?.cursor && id(r.threadId) && r.pendingRead === true && view.task.childThreadId === r.threadId
      && r.readIntent.clientRequestId !== r.clientRequestId, 'HISTORY')
    for (const name of Object.keys(kinds)) {
      const position = r[name]?.afterPosition
      check(Number.isSafeInteger(position) && position >= -1 && position === view.positions?.[name]
        && (!last?.positions || position === last.positions[name]), 'HISTORY')
    }
    args = { threadId: r.threadId, limit: r.limit,
      messages: { afterPosition: r.messages.afterPosition }, activity: { afterPosition: r.activity.afterPosition } }
  } else {
    check(r.includeChildren === true && !last?.positions && r.cursor === (last?.cursor ?? null), 'HISTORY')
    args = pick(r, ['projectId', 'includeChildren', 'cursor', 'limit'])
  }

  function list(raw) {
    check(Array.isArray(raw.threads) && raw.threads.length <= r.limit
      && (raw.nextCursor === null || id(raw.nextCursor) && !page.cursors.has(raw.nextCursor)), 'HISTORY')
    const threads = raw.threads.map(row => summary(row, r))
    page.cursor = raw.nextCursor
    page.cursors.add(raw.nextCursor)
    page.more = raw.nextCursor !== null
    if (!init) {
      for (const thread of threads) {
        if (thread.clientRequestId !== r.clientRequestId) continue
        check(!page.found, 'HISTORY')
        matches(thread, view.task)
        page.found = thread
      }
      check(page.more || page.found?.childThreadId, 'HISTORY')
    }
    return { threads, nextCursor: page.cursor }
  }

  function history(raw) {
    if (raw.state === 'blocked') {
      check(['truncated', 'gap', 'unknown_origin'].includes(raw.reason), 'HISTORY')
      return { state: 'blocked', reason: raw.reason }
    }
    check(raw.state === 'complete', 'HISTORY')
    const thread = summary(raw.thread, r)
    matches(thread, view.task)
    if (last?.found) matches(thread, last.found)
    const seen = new Map(last?.seen)
    for (const item of view.seenItems ?? []) {
      check(id(item?.itemId) && (!seen.has(item.itemId) || equal(seen.get(item.itemId), item)), 'HISTORY')
      seen.set(item.itemId, item)
    }
    const messages = streamPage('messages', raw.messages, r, seen)
    const activity = streamPage('activity', raw.activity, r, seen)
    page.seen = seen
    page.found = thread
    page.more = messages.hasMore || activity.hasMore
    page.positions = { messages: messages.nextPosition, activity: activity.nextPosition }
    return { state: 'complete', thread, messages, activity }
  }

  return {
    args,
    parse(raw) {
      const value = read ? history(raw) : list(raw)
      check(!page.more || r.pageNumber < r.pageLimit, 'HISTORY')
      return value
    },
    merged() { pages.set(pageKey, page) },
  }
}
