(() => {
  'use strict'
  const api = globalThis[Symbol.for('t3.mission.m15')]
  const {block, unknown} = api
  const allow = {enabled:true}
  const names = ['契约校验','依赖拓扑','路径归属','准入复核','状态快照','调度队列','会话接力','模拟桥接',
    '任务映射','集成门禁','周期接口','事件补放','模板工作台','蓝图编辑器','实时指挥台','审计中心']
  const goals = ['检查版本与必填字段','验证分流与汇合','核实移动前后范围','核对执行边界','重建只读快照','限制并发占用',
    '核验旧尝试回执','模拟状态转移','核对任务与尝试','复核失败断言','核验资源版本','补齐连续序号',
    '生成独立草稿','校验图与表单','联动泳道和回放','统计可见证据']
  const stages = ['规划与准入', '调度与接力', '集成与事件', '应用与审计']
  const numbers = [41,70,32,75,67,52,85,28,100,61,18,55,48,37,62,15]
  const measured = (used, limit = 100) => ({status:'measured', used, limit})
  function demoModel(now = Date.now()) {
    const lanes = names.map((name, i) => {
      const laneId = 'L' + String(i+1).padStart(2,'0')
      const reason = ({3:'等待人工审批',6:'核实停旧回执',8:'预算硬停',9:'工程断言失败'})[i] ?? null
      return {laneId, nodeId:'N'+(i+1), attemptId:laneId+'-'+(i===6 ? 3 : 1), name, goal:goals[i],
        isolation:i%3 === 0 ? '独立工作树' : '隔离目录', writeScope:['modules/'+laneId+'/'],
        status:i===8 ? 'RETIRED' : reason ? 'BLOCKED' : 'RUNNING', tests:null,
        lastCompletedStep:i%3 === 0 ? '范围核验' : '结构检查', confirmedSteps:null, totalSteps:null,
        budget:{calls:measured(numbers[i]), assistantTurns:measured(Math.max(0,numbers[i]-8)),
          inputTokens:i===7 ? unknown('尚未收到计量') : measured((numbers[i]-5)*2500,250000)},
        blockedReason:reason, downstreamNodeIds:['汇合','串行门禁'], cancellation:'none',
        cancel:i===8 ? block('已退役') : allow}
    })
    const groups = stages.map((name,i) => ({id:'group-'+i,name}))
    const nodes = lanes.map((lane,i) => ({id:lane.nodeId, name:lane.name, groupId:groups[Math.floor(i/4)].id}))
    const relay = lanes[6]
    const location = {cycleId:'C-042', seq:0, laneId:relay.laneId, nodeId:relay.nodeId, attemptId:relay.attemptId}
    const handoffs = [2,1,3].map(n => ({attemptId:'L07-'+n, predecessorId:n===1 ? null : 'L07-'+(n-1),
      verifiedSections:[true,true,true,n<3,n<3], stopReceipt:n===3?'pending':'confirmed',
      outcome:n===3?'pending':'retired'}))
    return {cycleId:'C-042', revision:1, baseline:'mock-placeholder', phase:'RUNNING',
      frozen:{id:'unattended-16', revision:3, blueprint:{nodes,canvas:{groups}}},
      lastConfirmedSeq:0, inFlightLaneIds:lanes.filter(l => !l.blockedReason).map(l => l.laneId),
      mode:'live', density:16, orderLocked:true, blockedOnly:false, selectedGroupId:null,
      selection:null, drawer:{location,changes:[],tests:null,handoffs}, diagnosis:null, timeline:[], lanes,
      dispatch:'running', pause:allow, resume:block('尚未暂停'), circuit:{open:false}, resetToNewCycle:block('未熔断'),
      approvals:[{approvalId:'A-04', nodeId:'N4', attemptId:'L04-1', actionDigest:'mock-placeholder',
        scopeDigest:'mock-placeholder', expiresAt:new Date(now+3600000).toISOString(), revision:2,
        action:'放行准入复核', paths:['modules/L04/'], changeSummary:'更新边界检查，共 2 项', status:'pending',
        approve:allow, reject:allow}],
      rework:{ownerNodeId:'N10', failedAssertion:'汇合前必须核实所有输入', invalidatedEvidenceIds:['检查 10','回归 02'],
        remainingRounds:2, request:allow}}
  }

  function createDemoStore(options = {}) {
    const clock = options.now ?? Date.now
    const queue = []
    const store = api.createStore(demoModel(clock()), {now:clock, mode:'mock', fence:1, demo:true,
      onCommand:intent => queue.push(intent)})
    const emit = (type, payload, lane, time = clock()) => {
      const model = store.getState()
      const seq = model.lastConfirmedSeq + 1
      const event = {eventId:'E'+seq, seq, cycleId:model.cycleId, revision:model.revision+1, fence:1,
        type, occurredAt:new Date(time).toISOString(), source:'mock', correlationId:'M'+seq, payload}
      if (lane) Object.assign(event,{nodeId:lane.nodeId, laneId:lane.laneId, attemptId:lane.attemptId})
      store.dispatch({type:'frame', frame:{event:'event', id:String(seq), data:event}})
    }
    const lanes = store.getState().lanes
    const start = clock()-60000
    lanes.forEach((lane,i) => {
      if (i===8) return
      const path = lane.writeScope[0]
      emit('progress.updated',{completedSteps:(i*3+4)%8+1,totalSteps:10},lane,start+i*3000)
      emit('write.checked',{path:path+'index.mjs', ...(i%3 ? {} : {movedFrom:path+'entry.mjs'}),
        added:12+i, removed:3+i, inScope:true},lane,start+i*3000+1000)
      if (i!==7) emit('test.completed',{testRef:'核验入口 '+lane.laneId, passed:12+i, failed:i===9?1:0,
        skipped:0, uncovered:i===9?['边界条件']:i%3?[]:null,durationMs:85+i*6,evidenceDigest:'mock-placeholder'},
      lane,start+i*3000+2000)
    })
    function advance() {
      const model = store.getState()
      const intent = queue.shift()
      const lane = model.lanes.find(item => item.attemptId === intent?.attemptId)
      if (intent) {
        switch (intent.type) {
          case 'pause':
          case 'resume': return emit('scheduling.changed',
            {state:intent.type==='pause'?'paused':'running', inFlight:model.inFlightLaneIds.length})
          case 'cancel': return emit('attempt.terminated',{outcome:'cancelled',engineering:'unknown',sessionVerdict:'unknown'},lane)
          case 'approve':
          case 'reject': return emit('approval.resolved',{approvalId:intent.approvalId,
            outcome:intent.type==='approve'?'approved':'denied'},lane)
          case 'rework': return emit('action.settled',{actionId:'返工准入',status:'completed'},lane)
        }
      }
      const active = model.lanes.find(item => !item.blockedReason && item.confirmedSteps < item.totalSteps)
      if (active && !model.circuit.open) emit('progress.updated',
        {completedSteps:active.confirmedSteps+1,totalSteps:active.totalSteps},active)
      else emit('schedule.paused',{kind:'watchdog',pausePending:false})
    }
    return {...store, dispatch(action) {
      const state = store.getState()
      if (action.type === 'demoStep') {
        if (!state.ui.staleSince) advance()
      } else if (action.type === 'demoCircuit') {
        if (state.mode==='live' && !state.circuit.open)
          emit('circuit.opened',{incidentId:'mock-placeholder',reason:'DISPATCH_FAILED',manualResetRequired:true},lanes[5])
      } else return store.dispatch(action)
    }}
  }
  // 仅本地演练生成模拟回执，外部快照的权限必须由宿主更新。
  function demoReceipt(frame, event) {
    const {model} = frame
    const patch = {}
    if (event.type === 'scheduling.changed') {
      patch.pause = model.dispatch === 'running' ? allow : block('已停派')
      patch.resume = model.dispatch === 'paused' ? allow : block('尚未暂停')
    }
    if (event.type === 'approval.resolved' || event.type === 'action.settled') {
      const denied = event.payload.outcome === 'denied'
      patch.lanes = model.lanes.map(lane => lane.attemptId !== event.attemptId ? lane : {
        ...lane, status:denied ? 'BLOCKED' : 'RUNNING', blockedReason:denied ? '审批拒绝，返回规划' : null})
      if (event.type === 'action.settled') patch.rework = null
      if (!denied) patch.inFlightLaneIds = [...new Set([...model.inFlightLaneIds, event.laneId])]
    }
    return {...frame,model:{...model,...patch}}
  }
  Object.assign(api,{demoModel,createDemoStore,demoReceipt})
})()
