(() => {
  'use strict'
  const api = globalThis[Symbol.for('t3.mission.m15')]
  const {freeze, count, block, seed, applyEvent, controls, sortedLanes, filteredLanes, sameBinding,
    locationOf, safeChanges, handoffChain} = api

  function createStore(initial, options = {}) {
    if (!initial) return api.createDemoStore(options)
    const clock = options.now ?? Date.now
    const listeners = new Set(), pending = new Set(), history = new Map()
    const ids = new Set(), correlations = new Set()
    const maxFrames = 512
    let live, events, source, fence, staleSince, resync, gap, cursor, arrived, baseUnread, state
    let order = [], tab = 'diff', selected, group, density, locked, only, page = 0, confirm = null
    let help = false, diagnosis = false, notice = ''
    let limits = {}
    const seq = () => live.model.lastConfirmedSeq
    const remember = event => {
      ids.add(event.eventId)
      correlations.add(event.correlationId)
    }
    function install(input, epoch, first = false) {
      const snapshot = freeze(structuredClone(input))
      const {mode, staleSince: since, atSeq, newEventCount, timeline, ...model} = snapshot
      const previous = live?.model
      const compatible = !first && epoch === fence
      if (previous) {
        model.approvals = model.approvals.map(card => {
          const old = previous.approvals.find(item => item.approvalId === card.approvalId)
          if (!old || card.status !== 'pending') return card
          if (old.status !== 'pending') return {...card, status:old.status}
          return sameBinding(old, card) && previous.baseline === model.baseline ? card : {...card, status:'changed'}
        })
      }
      events = timeline.filter(event => event.cycleId === model.cycleId && event.seq <= model.lastConfirmedSeq &&
        (epoch === undefined || epoch === event.fence)).sort((a,b) => a.seq-b.seq)
      events = events.filter((event,i) => !i || events[i-1].seq !== event.seq).slice(-maxFrames)
      fence = epoch ?? events.at(-1)?.fence
      source = options.mode ?? (events.at(-1)?.source === 'mock' ? 'mock' : 'real')
      staleSince = mode === 'disconnected' ? since : null
      gap = 0
      resync = mode !== 'live'
      if (!compatible) {
        history.clear()
        ids.clear()
        correlations.clear()
      }
      events.forEach(remember)
      live = seed({...model, timeline: []})
      history.set(mode === 'replay' ? atSeq : seq(), live)
      if (first) {
        cursor = mode === 'replay' ? atSeq : null
        density = model.density
        only = model.blockedOnly
        locked = model.orderLocked
        selected = model.selection?.laneId ?? null
        group = model.selectedGroupId
        order = model.lanes.map(lane => lane.laneId)
      }
      arrived = 0
      baseUnread = newEventCount ?? 0
      pending.clear()
      confirm = null
      notice = ''
      if (cursor !== null && (!compatible || !history.has(cursor)) && mode !== 'replay') {
        notice = '原序号没有可用快照，仅显示事件摘要'
      }
      limits = options.limits ?? {}
    }
    install(initial, options.fence)

    function projection() {
      const frame = cursor === null ? live : history.get(cursor)
      const replay = cursor !== null
      const mode = staleSince ? 'disconnected' : replay ? 'replay' : 'live'
      const reason = staleSince ? '事件流已断开，数据过期' : replay ? '历史回放只读' : ''
      // 仅有事件摘要时不以后来的快照冒充当时状态。
      const basis = frame?.model ?? {...live.model, lanes:[], approvals:[], rework:null, diagnosis:null,
        phase:'未知', inFlightLaneIds:[], circuit:{open:false}, drawer:null, selection:null}
      const view = controls({...basis, mode, density, blockedOnly:only, orderLocked:locked,
        selectedGroupId:group, timeline:events, lastConfirmedSeq:seq()}, clock(), reason, pending)
      if (staleSince) view.staleSince = staleSince
      if (replay) Object.assign(view, {atSeq:cursor, newEventCount:baseUnread + arrived})
      view.lanes = sortedLanes(view, order)
      const filtered = filteredLanes(view)
      const pages = Math.max(1, Math.ceil(filtered.length / density))
      page = Math.min(page, pages-1)
      const lane = view.lanes.find(item => item.laneId === selected)
      const drawer = lane && frame.evidence.get(lane.laneId)
      view.selection = lane ? {cycleId:view.cycleId, seq:cursor ?? seq(),
        laneId:selected, nodeId:lane.nodeId, attemptId:lane.attemptId} : null
      view.drawer = null
      let hidden = 0, incomplete = false
      if (drawer) {
        const changes = safeChanges(drawer.changes)
        const chain = handoffChain(drawer.handoffs)
        hidden = drawer.changes.length - changes.length
        incomplete = chain.incomplete
        view.drawer = {...drawer, location:view.selection, changes, handoffs:chain.records}
      }
      const sequences = [...new Set([...events.map(e => e.seq), ...history.keys(), cursor ?? seq()])].sort((a,b) => a-b)
      return freeze({...view, ui:{tab, page, pages, filteredCount:filtered.length,
        visible:filtered.slice(page*density, (page+1)*density), hidden, incomplete, sequences, missing:!frame,
        help, diagnosis, confirm, notice, demo:!!options.demo, staleSince, resync, gap, fence, source}})
    }
    const publish = () => {
      state = projection()
      for (const listener of [...listeners]) listener()
    }
    const disconnect = (needSnapshot, missing = 0, since) => {
      staleSince ??= since || new Date(clock()).toISOString()
      resync ||= needSnapshot
      gap = Math.max(gap, missing)
      confirm = null
      notice = resync ? '需要重新获取可信快照' : gap ? '序号不连续，等待补放' : '等待重连核验'
    }
    function accept(event) {
      if (resync || !event || event.cycleId !== live.model.cycleId) return false
      if (!count(fence) || event.fence !== fence) { disconnect(true); return true }
      if (source === 'mock' ? event.source !== 'mock' : !['local','mcp','acp'].includes(event.source)) return false
      if (!count(event.seq) || event.seq <= seq()) return false
      if (event.seq !== seq()+1) { disconnect(false, event.seq); return true }
      const next = freeze(structuredClone(event))
      const duplicate = ids.has(next.eventId) || correlations.has(next.correlationId)
      remember(next)
      if (duplicate || next.revision < live.model.revision) {
        live = {...live, model:{...live.model, lastConfirmedSeq:next.seq}}
      } else {
        live = applyEvent(live, next, limits)
        if (next.type === 'scheduling.changed') pending.delete('resume')
        if (options.demo) live = api.demoReceipt(live, next)
        events = [...events, next].slice(-maxFrames)
        if (cursor !== null) arrived++
      }
      history.set(seq(), live)
      if (history.size > maxFrames) {
        const oldest = history.keys()
        const first = oldest.next().value
        history.delete(first === cursor ? oldest.next().value : first)
      }
      return true
    }

    function select(id) {
      const lanes = filteredLanes(state)
      const index = lanes.findIndex(item => item.laneId === id)
      if (index < 0) return
      page = Math.floor(index/density)
      selected = id
      tab = 'diff'
      confirm = null
    }
    function seek(value) {
      if (!state.ui.sequences.includes(value)) return
      cursor = value
      confirm = null
      const event = events.find(item => item.seq === value)
      if (event?.laneId) {
        selected = event.laneId
        const previous = history.get(value)
        if (previous) {
          const lanes = sortedLanes({...previous.model, orderLocked:locked},order)
          const index = filteredLanes({...previous.model, lanes, blockedOnly:only, selectedGroupId:group})
            .findIndex(item => item.laneId === selected)
          if (index >= 0) page = Math.floor(index/density)
        }
      }
      tab = event?.type === 'test.completed' ? 'tests' : event?.type === 'handoff.recorded' ? 'handoffs' : 'diff'
    }

    function command(action) {
      const current = projection()
      if (current.mode !== 'live') return
      const {type} = action
      const model = live.model
      const intent = {type, cycleId:model.cycleId, expectedRevision:model.revision}
      let patch = {}
      switch (type) {
        case 'pause':
          if (!current.pause.enabled) return
          patch.dispatch = 'pausing'
          intent.reason = 'manual'
          notice = '停派中，仍在途的尝试继续计量'
          break
        case 'resume':
          if (!current.resume.enabled) return
          pending.add('resume')
          intent.reason = 'manual'
          notice = '等待恢复核验'
          break
        case 'cancel': {
          const lane = current.lanes.find(item => item.laneId === action.laneId)
          if (!lane?.cancel.enabled || action.attemptId !== lane.attemptId) return
          if (!confirm || confirm.laneId !== lane.laneId || confirm.attemptId !== lane.attemptId ||
              confirm.revision !== current.revision) {
            confirm = {laneId:lane.laneId, attemptId:lane.attemptId, revision:current.revision}
            selected = lane.laneId
            return
          }
          Object.assign(intent, {laneId:lane.laneId, attemptId:lane.attemptId})
          patch.lanes = model.lanes.map(item => item.laneId !== lane.laneId ? item : {...item,
            cancellation:'pending', scopeFrozen:true, cancel:block('取消待确认，写集仍冻结')})
          confirm = null
          notice = '取消待确认 · 写集仍冻结，需核实下游输入'
          break
        }
        case 'approve':
        case 'reject': {
          const card = current.approvals.find(item => item.approvalId === action.approvalId)
          if (!card?.[type].enabled || !action.binding || !sameBinding(card, action.binding)) return
          const {approvalId, nodeId, attemptId, actionDigest, scopeDigest, revision} = card
          Object.assign(intent, {approvalId, nodeId, attemptId, actionDigest, scopeDigest,
            approvalRevision:revision, decision:type === 'approve' ? 'approve' : 'deny'})
          pending.add('approval:' + approvalId)
          notice = type === 'approve' ? '已请求放行，等待回执' : '已请求拒绝，等待回执'
          break
        }
        case 'rework': {
          const work = current.rework
          if (!work?.request.enabled || work.ownerNodeId !== action.ownerNodeId) return
          const owner = current.lanes.find(item => item.nodeId === work.ownerNodeId)
          if (owner.attemptId !== action.attemptId) return
          Object.assign(intent,{ownerNodeId:work.ownerNodeId, attemptId:owner.attemptId,
            failedAssertion:work.failedAssertion, invalidatedEvidenceIds:work.invalidatedEvidenceIds})
          pending.add('rework')
          notice = '已请求独立差量准入，等待复核'
          break
        }
        case 'reset':
          if (!current.resetToNewCycle.enabled) return
          pending.add('reset')
          notice = '等待核实停旧与修复证据；原周期保留熔断结论'
          break
        default: return
      }
      live = {...live, model:{...model, ...patch}}
      return freeze(intent)
    }

    function dispatch(action) {
      let result
      switch (action.type) {
        case 'density':
          if (![1,4,8,16].includes(action.value)) return
          density = action.value
          page = Math.floor(Math.max(0, filteredLanes(state).findIndex(l => l.laneId === selected))/density)
          break
        case 'lock':
          order = state.lanes.map(lane => lane.laneId)
          locked = !locked
          break
        case 'blocked': only = !only; page = 0; break
        case 'group': group = action.id ?? null; page = 0; break
        case 'page': if (count(action.value)) page = action.value; break
        case 'select': select(action.laneId); break
        case 'move': {
          const lanes = filteredLanes(state)
          const pos = lanes.findIndex(item => item.laneId === selected)
          if (lanes.length) select(lanes[pos < 0 ? 0 : (pos + action.delta + lanes.length) % lanes.length].laneId)
          break
        }
        case 'tab': if (['diff','tests','handoffs'].includes(action.id)) tab = action.id; break
        case 'help': help = !help; break
        case 'diagnosis': diagnosis = !diagnosis; break
        case 'close':
          if (help) help = false
          else if (confirm) confirm = null
          else if (diagnosis) diagnosis = false
          else selected = null
          break
        case 'seek': seek(action.seq); break
        case 'follow':
          if (resync && !staleSince) return
          cursor = null
          baseUnread = arrived = 0
          break
        case 'disconnect': disconnect(false, 0, action.since); break
        case 'reconnect':
          if (!staleSince || resync) return
          if (action.fence !== fence || !count(fence)) disconnect(true)
          else if (action.through !== seq() || seq() < gap) disconnect(false, action.through)
          else { staleSince = null; gap = 0; notice = '已核实连续序号，事件流在线' }
          break
        case 'frame': {
          const frame = action.frame
          if (frame.event === 'heartbeat') return
          if (frame.event === 'resync' || frame.event !== 'event' || frame.id !== String(frame.data?.seq)) disconnect(true)
          else if (!accept(frame.data)) return
          break
        }
        case 'event': if (!accept(action.event)) return; break
        case 'snapshot':
          if (action.model.cycleId !== live.model.cycleId || action.model.mode !== 'live' ||
              !count(action.fence) || action.fence < fence || action.model.lastConfirmedSeq < seq() ||
              action.model.revision < live.model.revision) return
          install(action.model, action.fence)
          break
        case 'tick': break
        default: result = command(action)
      }
      publish()
      if (result) options.onCommand?.(result)
      return result
    }
    publish()
    return {getState:() => state, dispatch, subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    }}
  }

  Object.assign(api, {createStore})
})()
