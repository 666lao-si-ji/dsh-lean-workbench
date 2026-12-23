import test from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createGate, gateReminder, gateSummary, isFreeWorkerTool, observeGateEvent } from '../delegation_gate.js'
import { createDelegationObserver } from '../index.js'
const call = (name) => ({ type: 'tool/call', data: { name } })
const quiet = { info() {}, warn() {} }

test('only productive Doubao work counts; status/quota helpers cannot game the gate', () => {
  for (const n of ['doubao_chat', 'doubao_vision', 'doubao_image', 'doubao_video', 'doubao_free_cli']) assert.equal(isFreeWorkerTool(n), true, n)
  for (const n of ['doubao_status', 'doubao_quota', 'doubao_login', 'run_code', 'fl_bash', null, undefined, 7]) assert.equal(isFreeWorkerTool(n), false, String(n))
})
test('install mid-turn is inert until a real turn/start; reminders at manual 3 and once free work happens never again', () => {
  const s = createGate('unit-a')
  for (let i = 0; i < 5; i++) assert.deepEqual(observeGateEvent(s, call('run_code')), { changed: false, remind: false, finalize: false })
  assert.equal(s.manualCalls, 0)
  observeGateEvent(s, { type: 'turn/start' })
  for (const n of [1, 2]) { const r = observeGateEvent(s, call('run_code')); assert.equal(r.remind, false); assert.equal(s.manualCalls, n) }
  let r = observeGateEvent(s, call('run_code')); assert.equal(r.remind, true); assert.equal(s.remindCount, 1)
  r = observeGateEvent(s, call('doubao_chat')); assert.equal(r.remind, false); assert.equal(s.freeCalls, 1); assert.equal(s.manualCalls, 3)
  for (let i = 0; i < 20; i++) assert.equal(observeGateEvent(s, call('read')).remind, false)
  assert.equal(s.freeCalls, 1); assert.equal(s.remindCount, 1)
  assert.match(gateReminder(s), /3/); assert.match(gateReminder(s), /豆包/)
})
test('no free call: throttled reminder at 3, 9, 15, never a fourth; resets per turn but totals persist', () => {
  const s = createGate('unit-b'); observeGateEvent(s, { type: 'turn/start' })
  const fired = []
  for (let i = 1; i <= 25; i++) { if (observeGateEvent(s, call('fl_bash')).remind) fired.push(i) }
  assert.deepEqual(fired, [3, 9, 15]); assert.equal(s.remindCount, 3); assert.equal(s.manualCalls, 25); assert.equal(s.totalFreeCalls, 0)
  assert.equal(observeGateEvent(s, { type: 'turn/end' }).finalize, true)
  assert.equal(s.auditedTurns, 1); assert.equal(s.totalTurns, 1); assert.deepEqual(s.lastViolation, { turnSerial: 1, manualCalls: 25 })
  observeGateEvent(s, { type: 'turn/end' }); assert.equal(s.auditedTurns, 1)
  observeGateEvent(s, { type: 'turn/start' }); assert.equal(s.freeCalls, 0); assert.equal(s.manualCalls, 0); assert.equal(s.remindCount, 0)
  observeGateEvent(s, call('doubao_vision')); observeGateEvent(s, { type: 'turn/end' }); assert.equal(s.auditedTurns, 1); assert.equal(s.totalFreeCalls, 1); assert.equal(s.totalManualCalls, 25)
})
test('turn-end audit requires at least two main tool calls and one violation per turn', () => {
  const one = createGate('one'); observeGateEvent(one, { type: 'turn/start' }); observeGateEvent(one, call('read')); observeGateEvent(one, { type: 'turn/end' }); assert.equal(one.auditedTurns, 0)
  const s = createGate('two'); observeGateEvent(s, { type: 'turn/start' }); observeGateEvent(s, call('run_code')); observeGateEvent(s, call('read')); observeGateEvent(s, { type: 'turn/end' }); observeGateEvent(s, { type: 'turn/end' })
  assert.equal(s.auditedTurns, 1); assert.equal(s.turnEndedWithoutFree, 1); assert.equal(s.started, false)
})
test('summary is JSON-safe and malformed input does not throw', () => {
  const s = createGate('unit-c'); assert.doesNotThrow(() => observeGateEvent(null, call('x'))); assert.doesNotThrow(() => observeGateEvent(s, null)); assert.doesNotThrow(() => observeGateEvent(s, { type: 'tool/call', data: null }))
  assert.deepEqual(JSON.parse(JSON.stringify(gateSummary(s))), gateSummary(s)); assert.equal(typeof gateReminder(null), 'string')
})

test('native observer counts nested PTC doubao_chat as free work, outer run_code as one manual call, injects once and persists accepted telemetry', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-gate-'))
  try {
    const workerLog = join(dir, 'worker_calls.jsonl'), auditFile = join(dir, 'delegation_audit.json')
    writeFileSync(workerLog, JSON.stringify({ provider: 'doubao-free', status: 'ok' }) + '\n') // historical call: baseline, not credited to this turn
    const o = createDelegationObserver({ ctx: { logger: quiet }, auditFile, workerLogFile: workerLog }); const sid = 'synthetic-session'
    o.onSessionEvent({ id: sid }, { type: 'turn/start' })
    for (let i = 0; i < 3; i++) { o.onSessionEvent({ id: sid }, { type: 'tool/ptc-dispatch-start', data: { name: 'fl_bash' } }); o.onSessionEvent({ id: sid }, call('run_code')) }
    assert.equal(o.gates.get(sid).manualCalls, 3); assert.equal(o.gates.get(sid).freeCalls, 0)
    let d = await o.onPreStep({ agent: { session: { id: sid } } }, async () => ({ kind: 'enter', messages: [] }))
    assert.equal(d.messages.length, 1); assert.match(d.messages[0].content[0].text, /3 次/)
    d = await o.onPreStep({ agent: { session: { id: sid } } }, async () => ({ kind: 'enter', messages: [] })); assert.equal(d.messages.length, 0)
    o.onSessionEvent({ id: sid }, call('run_code')); o.onSessionEvent({ id: sid }, { type: 'tool/ptc-dispatch-start', data: { name: 'doubao_chat' } })
    assert.equal(o.gates.get(sid).freeCalls, 1); assert.equal(o.gates.get(sid).pendingReminder, undefined)
    appendFileSync(workerLog, JSON.stringify({ provider: 'doubao-free', status: 'ok' }) + '\n' + JSON.stringify({ provider: 'doubao-free', status: 'error', error: 'quota' }) + '\n' + JSON.stringify({ provider: 'local-qwen', status: 'ok' }) + '\n')
    d = await o.onPreStep({ agent: { session: { id: sid } } }, async () => ({ kind: 'enter', messages: [] })); assert.equal(d.messages.length, 0); assert.equal(o.gates.get(sid).freeCalls, 2)
    o.onSessionEvent({ id: sid }, { type: 'turn/end' })
    const saved = JSON.parse(readFileSync(auditFile, 'utf8')).sessions[sid]; assert.equal(saved.totalFreeCalls, 2); assert.equal(saved.turnEndedWithoutFree, 0); assert.equal(saved.manualCalls, 4)
    o.onSessionEvent({ id: sid }, { type: 'turn/start' }); o.onSessionEvent({ id: sid }, call('run_code')); o.onSessionEvent({ id: sid }, call('read')); o.onSessionEvent({ id: sid }, { type: 'turn/end' })
    const after = JSON.parse(readFileSync(auditFile, 'utf8')).sessions[sid]; assert.equal(after.turnEndedWithoutFree, 1); assert.deepEqual(after.lastViolation, { turnSerial: 2, manualCalls: 2 })
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
