import { requireThat, select } from './protocol.mjs'

const payloads = {
  'phase.changed': ['from', 'to'],
  'budget.sampled': ['calls', 'assistantTurns', 'inputTokens', 'stage', 'measuredAt'],
  'scope.reserved': ['scopeDigest', 'pathCount'],
  'dispatch.confirmed': ['actionId', 'kind'],
  'progress.updated': ['completedSteps', 'totalSteps'],
  'write.checked': ['path', 'movedFrom', 'added', 'removed', 'inScope'],
  'approval.requested': ['approvalId', 'nodeId', 'attemptId', 'actionDigest', 'scopeDigest', 'expiresAt', 'revision'],
  'approval.resolved': ['approvalId', 'outcome'],
  'test.completed': ['testRef', 'passed', 'failed', 'skipped', 'uncovered', 'durationMs', 'evidenceDigest'],
  'handoff.recorded': ['predecessorId', 'sectionsVerified', 'oldStopped', 'reportDigest'],
  'attempt.terminated': ['outcome', 'engineering', 'sessionVerdict'],
  'dispatch.blocked': ['reason'],
  'circuit.opened': ['incidentId', 'reason', 'manualResetRequired'],
  'schedule.paused': ['kind', 'pausePending'],
  'scheduling.changed': ['state', 'inFlight'],
  'action.settled': ['actionId', 'status'],
}

const resync = reason => ({ event: 'resync', next: 'fetch_snapshot', reason })

async function* frames(events, cursor, snapshot) {
  if (cursor.fence !== snapshot.fence) {
    yield resync('fence_changed')
    return
  }
  let confirmed = cursor.after ?? Number(cursor['Last-Event-ID'])
  for await (const frame of events.stream(cursor)) {
    if (frame.event === 'resync') {
      const reasons = ['outside_retention', 'invalid_cursor', 'fence_changed', 'log_gap']
      yield resync(reasons.includes(frame.reason) ? frame.reason : 'log_gap')
      return
    }
    if (frame.event === 'heartbeat') {
      yield { event: 'heartbeat', occurredAt: frame.occurredAt }
      continue
    }
    const { data } = frame
    if (data.fence !== cursor.fence) {
      yield resync('fence_changed')
      return
    }
    const sources = cursor.mode === 'mock' ? ['mock'] : ['local', 'mcp', 'acp']
    if (data.cycleId !== cursor.cycleId || !sources.includes(data.source)
      || !Object.hasOwn(payloads, data.type) || !Number.isSafeInteger(data.seq)
      || frame.id !== String(data.seq) || data.seq > confirmed + 1) {
      yield resync('log_gap')
      return
    }
    if (data.seq <= confirmed) continue
    confirmed = data.seq
    yield { event: 'event', id: frame.id, data: {
      ...select(data, ['eventId', 'seq', 'cycleId', 'revision', 'fence', 'type', 'occurredAt',
        'source', 'correlationId', 'nodeId', 'laneId', 'attemptId']),
      payload: select(data.payload, payloads[data.type]),
    } }
  }
}

export function streamResponse({ events, projectId, query, lastEventId }, snapshot) {
  requireThat(typeof events?.stream === 'function', 'state_conflict')
  const cursor = {
    projectId, cycleId: snapshot.cycleId, mode: snapshot.mode, fence: query.fence,
    ...(lastEventId === undefined ? { after: query.after } : { 'Last-Event-ID': lastEventId }),
  }
  return {
    status: 200, headers: { 'Content-Type': 'text/event-stream' },
    body: frames(events, cursor, snapshot),
  }
}
