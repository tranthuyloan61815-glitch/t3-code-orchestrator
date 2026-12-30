import './domain.mjs'
import './store.mjs'
import './demo.mjs'

const key = Symbol.for('t3.mission.m15')
const api = globalThis[key]
delete globalThis[key]

export const {
  block,
  unknown,
  metrics,
  count,
  blocked,
  terminal,
  locationOf,
  freeze,
  meterView,
  progressView,
  relative,
  safeChanges,
  handoffChain,
  sameBinding,
  controls,
  seed,
  applyEvent,
  sortedLanes,
  filteredLanes,
  createStore,
  demoModel,
  createDemoStore,
  demoReceipt,
} = api
