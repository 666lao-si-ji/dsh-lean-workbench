import test from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createGate, gateReminder, gateSummary, isFreeWorkerTool, observeGateEvent } from '../delegation_gate.js'
import { createDelegationObserver } from '../index.js'
import { callDoubaoFrontdoor, FRONTDOOR_MODEL, normalizeFrontdoorText, packFrontdoorResult, shouldAutoRoute } from '../frontdoor.js'
const call = (name) => ({ type: 'tool/call', data: { name } })
const quiet = { info() {}, warn() {} }

test('only productive Doubao work counts; status/quota helpers cannot game the gate', () => {
  for (const n of ['doubao_chat', 'doubao_vision', 'doubao_image', 'doubao_video', 'doubao_free_cli', 'doubao_frontdoor']) assert.equal(isFreeWorkerTool(n), true, n)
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

test('front door sends every substantive raw request; only empty/social pings are exempt', () => {
  for (const s of ['把PDF工程图1:1转成CAD', '帮我想清楚这个项目怎么做', 'fix the failing test', '看下这份报告 ?']) assert.equal(shouldAutoRoute(s), true, s)
  for (const s of ['', '   ', '你好！', '在吗？', '谢谢', '好的', 'OK', 'hello!', '👍']) assert.equal(shouldAutoRoute(s), false, s)
})
test('frontdoor actually calls local relay with raw task and fixed self-directed brief, handles success/HTTP failure/timeout without throwing', async () => {
  let seen = null
  const okFetch = async (url, init) => { seen = { url, body: JSON.parse(init.body), signal: init.signal }; return { ok: true, status: 200, async text() { return JSON.stringify({ model: 'doubao-test', choices: [{ message: { content: '  成果正文XYZ  ' } }] }) } } }
  const good = await callDoubaoFrontdoor('原始用户任务ABC', { fetchImpl: okFetch }); assert.deepEqual([good.ok, good.text, good.model], [true, '成果正文XYZ', 'doubao-test'])
  assert.equal(seen.url, 'http://127.0.0.1:8793/v1/chat/completions'); assert.equal(seen.body.model, FRONTDOOR_MODEL); assert.equal(seen.body.messages[1].content, '原始用户任务ABC'); assert.match(seen.body.messages[0].content, /不要把规划工作返还给付费主模型/); assert.match(seen.body.messages[0].content, /不.*谎称已运行/); assert.ok(seen.signal)
  const bad = await callDoubaoFrontdoor('任务', { fetchImpl: async () => ({ ok: false, status: 429, async text() { return 'limit reached' } }) }); assert.equal(bad.ok, false); assert.match(bad.error, /HTTP 429/)
  const timeout = await callDoubaoFrontdoor('任务', { fetchImpl: async () => { const e = new Error('aborted'); e.name = 'TimeoutError'; throw e } }); assert.equal(timeout.ok, false); assert.match(timeout.error, /超时/)
  const empty = await callDoubaoFrontdoor('任务', { fetchImpl: async () => ({ ok: true, status: 200, async text() { return '{}' } }) }); assert.equal(empty.ok, false); assert.match(empty.error, /空内容/)
})
test('success envelope carries free result + artifact and forbids re-planning; failure envelope is explicit', () => {
  const a = packFrontdoorResult({ ok: true, text: '豆包给的方案', ms: 42, artifact: 'X.md' }); assert.match(a, /豆包给的方案/); assert.match(a, /X\.md/); assert.match(a, /不重写拆解/); assert.match(a, /不算事实/)
  const b = packFrontdoorResult({ ok: false, error: '额度不足', ms: 9 }); assert.match(b, /先行失败/); assert.match(b, /额度不足/); assert.doesNotMatch(b, /已成功/)
})

test('host automatically gets Doubao result BEFORE first inference, injects once per turn, saves raw artifact + journal, and counts it as productive', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-frontdoor-'))
  try {
    const auditFile = join(dir, 'audit.json'), workerLogFile = join(dir, 'no-workers.jsonl'); const calls = []
    const stub = async (text, opts) => { calls.push({ text, opts }); return { ok: true, text: '自主拆解：第一步做模块\n直接成果：完整代码', ms: 42, model: 'doubao-stub' } }
    const o = createDelegationObserver({ ctx: { logger: quiet }, auditFile, workerLogFile, frontdoorCall: stub }); const sid = 'auto-ok'
    o.onSessionEvent({ id: sid }, { type: 'turn/start' }); o.onSessionEvent({ id: sid }, { type: 'user/message', seq: 101, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '原始任务：请自主完成X' }] } })
    const next = async () => ({ kind: 'enter', messages: [] }); const d = await o.onPreStep({ agent: { session: { id: sid } }, signal: { aborted: false } }, next)
    assert.equal(calls.length, 1); assert.equal(calls[0].text, '原始任务：请自主完成X'); assert.equal(d.kind, 'enter'); assert.equal(d.messages.length, 1)
    const injected = d.messages[0].content[0].text; assert.match(injected, /免费豆包先行承办结果/); assert.match(injected, /完整代码/); assert.match(injected, /不重写拆解/); assert.equal(d.messages[0].source.kind, 'dsh-lean-workbench')
    const st = o.gates.get(sid); assert.equal(st.freeCalls, 1); assert.equal(st.manualCalls, 0); assert.equal(st.frontdoor.state, 'done'); assert.match(readFileSync(st.frontdoor.out, 'utf8'), /自主拆解：第一步做模块/)
    const row = JSON.parse(readFileSync(join(dir, 'frontdoor_calls.jsonl'), 'utf8').trim()); assert.deepEqual([row.status, row.ms, row.sessionId, row.turnSerial], ['ok', 42, sid, 1]); assert.equal(row.promptChars, '原始任务：请自主完成X'.length)
    assert.equal((await o.onPreStep({ agent: { session: { id: sid } }, signal: { aborted: false } }, next)).messages.length, 0); assert.equal(calls.length, 1); assert.equal(st.freeCalls, 1)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('automatic frontdoor failure is handed to main as an explicit poor-result signal, not counted as free work; trivial ping makes zero calls', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-frontdoor-fail-'))
  try {
    const auditFile = join(dir, 'audit.json'), workerLogFile = join(dir, 'no-workers.jsonl'); let n = 0
    const okStub = async () => { n++; return { ok: false, error: 'HTTP 429: limit', ms: 7 } }
    const o = createDelegationObserver({ ctx: { logger: quiet }, auditFile, workerLogFile, frontdoorCall: okStub }); const sid = 'auto-fail'; const next = async () => ({ kind: 'enter', messages: [] })
    o.onSessionEvent({ id: sid }, { type: 'turn/start' }); o.onSessionEvent({ id: sid }, { type: 'user/message', seq: 3, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '做一件复杂的事' }] } })
    const d = await o.onPreStep({ agent: { session: { id: sid } } }, next); assert.equal(n, 1); assert.equal(d.messages.length, 1); assert.match(d.messages[0].content[0].text, /先行失败/); assert.match(d.messages[0].content[0].text, /HTTP 429/); assert.equal(o.gates.get(sid).freeCalls, 0)
    const row = JSON.parse(readFileSync(join(dir, 'frontdoor_calls.jsonl'), 'utf8').trim()); assert.equal(row.status, 'error'); assert.match(row.error, /HTTP 429/)
    o.onSessionEvent({ id: sid }, { type: 'turn/start' }); o.onSessionEvent({ id: sid }, { type: 'user/message', seq: 4, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '谢谢你' }] } }); const d2 = await o.onPreStep({ agent: { session: { id: sid } } }, next); assert.equal(n, 1); assert.equal(d2.messages.length, 0); assert.equal(o.gates.get(sid).frontdoor.state, 'skip-trivial')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('a CLI free call arriving before injection clears a previously queued stale reminder', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-stale-')); try {
    const workerLog = join(dir, 'worker_calls.jsonl'), auditFile = join(dir, 'audit.json'); writeFileSync(workerLog, JSON.stringify({ provider: 'doubao-free', status: 'ok' }) + '\n')
    const o = createDelegationObserver({ ctx: { logger: quiet }, auditFile, workerLogFile: workerLog }); const sid = 'stale'; o.onSessionEvent({ id: sid }, { type: 'turn/start' })
    for (let i = 0; i < 3; i++) o.onSessionEvent({ id: sid }, call('run_code')); assert.ok(o.gates.get(sid).pendingReminder)
    appendFileSync(workerLog, JSON.stringify({ provider: 'doubao-free', status: 'ok' }) + '\n'); const d = await o.onPreStep({ agent: { session: { id: sid } } }, async () => ({ kind: 'enter', messages: [] }))
    assert.equal(d.messages.length, 0); assert.equal(o.gates.get(sid).freeCalls, 1); assert.equal(o.gates.get(sid).pendingReminder, undefined)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('FIRST claimed step only in payload.messages: Doubao completes before next() starts, late user event cannot reset state or duplicate the call', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-first-claim-')); try {
    const order = []; const o = createDelegationObserver({ ctx: { logger: quiet }, auditFile: join(dir, 'audit.json'), workerLogFile: join(dir, 'none.jsonl'), frontdoorCall: async (text) => { order.push('doubao'); assert.equal(text, '首步原始问题'); return { ok: true, text: '豆包首步答案', ms: 12, model: 'stub' } } })
    const sid = 'claimed-first'; o.onSessionEvent({ id: sid }, { type: 'turn/start' })
    const claimed = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '首步原始问题' }] }; const payload = { agent: { session: { id: sid } }, messages: [claimed], signal: { aborted: false } }
    const decision = await o.onPreStep(payload, async () => { order.push('next'); return { kind: 'enter', messages: [claimed] } })
    assert.deepEqual(order, ['doubao', 'next']); assert.equal(decision.messages.length, 2); assert.match(decision.messages[1].content[0].text, /豆包首步答案/); assert.equal(o.gates.get(sid).freeCalls, 1)
    // DSH emits user/message after it committed the first step input; at that late point the frontdoor is already done.
    o.onSessionEvent({ id: sid }, { type: 'user/message', seq: 8, data: claimed }); assert.equal(o.gates.get(sid).frontdoor.state, 'done'); assert.equal(o.gates.get(sid).frontdoor.text, '首步原始问题')
    const second = await o.onPreStep(payload, async () => ({ kind: 'enter', messages: [] })); assert.equal(second.messages.length, 0); assert.deepEqual(order, ['doubao', 'next']); assert.equal(o.gates.get(sid).totalFreeCalls, 1)
    o.onSessionEvent({ id: sid }, { type: 'turn/end' }); o.onSessionEvent({ id: sid }, { type: 'turn/start' }); assert.equal(o.gates.get(sid).frontdoor, null)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
test('T0 normalizer removes relay-repeated tag prefix without a second model call', () => {
  const raw = '[豆包交接] status=DONE; tool_calls=0; need=无\n\n1. 午睡二十分钟。\n2. 起身[豆包交接] status=DONE; tool_calls=0; need=无\n\n1. 午睡二十分钟。\n2. 起身走动。\n验收要点：两条'
  const clean = normalizeFrontdoorText(raw); assert.equal(clean, '[豆包交接] status=DONE; tool_calls=0; need=无\n\n1. 午睡二十分钟。\n2. 起身走动。\n验收要点：两条'); assert.equal(normalizeFrontdoorText('普通回答 [豆包交接] 仅引用'), '普通回答 [豆包交接] 仅引用')
})
