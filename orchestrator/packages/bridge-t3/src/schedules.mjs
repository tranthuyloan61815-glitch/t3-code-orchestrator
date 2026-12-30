import { check, equal, id, identity, key, origin, scheduleConfig, scheduleRecord, scopeKey } from './protocol.mjs'

export function createSchedules() {
  const listings = new Map()
  const registered = new Map()
  const paused = new Map()
  const watchdogs = new Set()
  const ready = new Set()

  function list(r, view) {
    const scope = scopeKey(r)
    const verify = r.reason === 'verify_pause'
    check(verify || r.reason === 'initialize', 'SCHEDULE')
    if (verify) {
      check(id(r.scheduledTaskId) && r.pause?.effectKind === 'PAUSE'
        && equal(view.pause, r.pause) && view.schedule?.scheduledTaskId === r.scheduledTaskId
        && view.schedule.threadId === r.parentThreadId, 'SCHEDULE')
      const known = paused.get(key(scope, r.scheduledTaskId))
      check(!known || equal(known, r.pause), 'SCHEDULE')
    }
    const pageKey = key(scope, r.reason, verify ? r.scheduledTaskId : null)
    const last = listings.get(pageKey)
    check(last ? last.cursor !== null && r.cursor === last.cursor : r.cursor === null, 'SCHEDULE')
    const rows = new Map(last?.rows)
    const cursors = new Set(last?.cursors)
    const args = { ...origin(r), cursor: r.cursor }
    if (verify) args.scheduledTaskId = r.scheduledTaskId
    return {
      args,
      parse(raw) {
        const cursor = raw.nextCursor
        check(Array.isArray(raw.schedules) && (cursor === null || id(cursor) && !cursors.has(cursor)), 'SCHEDULE')
        const schedules = raw.schedules.map(item => scheduleRecord(item, r))
        for (const item of schedules) {
          check(!rows.has(item.scheduledTaskId) && (!verify || r.scheduledTaskId === item.scheduledTaskId), 'SCHEDULE')
          rows.set(item.scheduledTaskId, item)
        }
        const watches = [...rows.values()].filter(row => row.kind === 'watchdog')
        check(watches.length <= 1, 'SCHEDULE')
        if (!cursor) {
          if (verify) {
            check(rows.size === 1, 'SCHEDULE')
          } else {
            if (watches.length) watchdogs.add(scope)
            ready.add(scope)
          }
          for (const item of rows.values()) registered.set(key(scope, item.scheduledTaskId), item)
        }
        cursors.add(cursor)
        listings.set(pageKey, { rows, cursors, cursor })
        return { schedules, nextCursor: cursor }
      },
    }
  }

  function pause(r, view) {
    const scheduleKey = key(scopeKey(r), r.scheduledTaskId)
    const local = registered.get(scheduleKey)
    check(r.dispatchBlocked === true && view.dispatchBlocked === true && r.enabled === false
      && id(r.scheduledTaskId) && ['watchdog', 'trigger'].includes(r.kind)
      && view.schedule?.scheduledTaskId === r.scheduledTaskId && view.schedule.kind === r.kind
      && view.schedule.threadId === r.parentThreadId && view.schedule.enabled === true
      && (!local || local.enabled && local.kind === r.kind) && !paused.has(scheduleKey), 'SCHEDULE')
    return {
      args: { scheduledTaskId: r.scheduledTaskId, enabled: false },
      start() { paused.set(scheduleKey, identity(r)) },
      parse(raw) {
        check(raw.scheduledTaskId === r.scheduledTaskId && raw.accepted !== false, 'SCHEDULE')
        const confirmed = raw.state === 'paused' && raw.enabled !== true
          || raw.enabled === false && raw.state == null
        return { state: confirmed ? 'paused' : 'pausePending', scheduledTaskId: r.scheduledTaskId }
      },
    }
  }

  function register(r, view) {
    const scope = scopeKey(r)
    const config = scheduleConfig(r)
    check(r.enabled === true && view.dispatchBlocked === false, 'SCHEDULE')
    if (r.kind === 'watchdog') {
      check(ready.has(scope) && !watchdogs.has(scope) && view.schedule === null, 'SCHEDULE')
    }
    return {
      args: { ...config, enabled: true },
      start() { if (r.kind === 'watchdog') watchdogs.add(scope) },
      parse(raw) {
        check(raw.accepted !== false && (raw.state == null || raw.state === 'registered'), 'SCHEDULE')
        const schedule = scheduleRecord(raw.schedule ?? raw, r)
        const scheduleKey = key(scope, schedule.scheduledTaskId)
        check(schedule.enabled && equal(scheduleConfig(schedule), config) && !registered.has(scheduleKey), 'SCHEDULE')
        registered.set(scheduleKey, schedule)
        return { state: 'registered', schedule }
      },
    }
  }

  return {
    prepare(r, view, tool) {
      if (tool === 'list_scheduled_tasks') return list(r, view)
      return r.enabled === false ? pause(r, view) : register(r, view)
    },
  }
}
