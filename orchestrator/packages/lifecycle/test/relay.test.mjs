import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { HANDOFF_SECTIONS, LIFECYCLE_RELAY } from '../../../spec/lifecycle.ts'
import { inspectHandoff, reviewHandoff, prepareRelay } from '../src/index.mjs'

const digest = text => createHash('sha256').update(text).digest('hex')
const checks = Object.fromEntries(LIFECYCLE_RELAY.checks.map(key => [key, true]))
const delta = '仅补测未覆盖的边界'
const parts = HANDOFF_SECTIONS.map((heading, i) => heading + '\r\n' + (i === 4 ? delta : 'mock-placeholder'))
const markdown = parts.join('\r\n\r\n')
const handoff = {
  path: 'mock-placeholder/HANDOFF.md', reportDigest: digest(markdown), audit: 'PASS',
  oldStopped: true, deltaHash: digest(delta), approvedAt: '2026-01-01T00:00:00Z',
}
const attempt = {
  attemptId: 'mock-placeholder', sessionRef: 'mock-placeholder', childThreadId: 'mock-placeholder', handoff,
}

test('交接要求五节有序、唯一且非空，兼容两种换行', () => {
  assert.equal(inspectHandoff(markdown).deltaSource, delta)
  assert.equal(inspectHandoff(markdown.replaceAll('\r', '')).sections.length, 5)
  for (const invalid of [
    parts.slice(1).join('\n'), parts.toReversed().join('\n'), markdown + '\n' + parts[4],
    markdown.replace(delta, ''), markdown.replace(HANDOFF_SECTIONS[1], HANDOFF_SECTIONS[0]),
  ]) assert.equal(inspectHandoff(invalid), null)
})

test('逐项核验交接证明和旧路停止，缺任一证据都不转交', () => {
  const frozen = { action: 'KEEP_FROZEN', handoff: null }
  for (const key of Object.keys(checks)) {
    assert.deepEqual(reviewHandoff(attempt, { ...checks, [key]: false }), frozen)
  }
  for (const patch of [
    { oldStopped: false }, { audit: 'FAIL' }, { approvedAt: null },
    { reportDigest: '' }, { deltaHash: '' }, { path: '错误.md' }, { path: '../HANDOFF.md' },
  ]) assert.deepEqual(reviewHandoff({ ...attempt, handoff: { ...handoff, ...patch } }, checks), frozen)
  assert.deepEqual(reviewHandoff({ ...attempt, handoff: null }, checks), frozen)
  const complete = { ...handoff, deltaHash: null }
  assert.deepEqual(reviewHandoff({ ...attempt, handoff: complete }, checks), {
    action: 'FINISH_AND_MERGE', handoff: complete,
  })
})

test('原文和差量摘要都匹配才可重审，仅关联前序和第五节，不继承旧历史', () => {
  assert.deepEqual(reviewHandoff(attempt, checks), {
    action: 'READMIT_DELTA', predecessorId: attempt.attemptId, handoff,
  })
  assert.deepEqual(prepareRelay(attempt, checks, markdown, digest), {
    predecessorId: attempt.attemptId, deltaSource: delta, deltaHash: digest(delta), previous: null,
  })
  assert.equal(prepareRelay(attempt, checks, markdown.replace('mock-placeholder', '内容变化'), digest), null)
  const different = { ...attempt, handoff: { ...handoff, deltaHash: digest('其他差量') } }
  assert.equal(prepareRelay(different, checks, markdown, digest), null)
})
