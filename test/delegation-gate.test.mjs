import test from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createGate, gateReminder, gateSummary, isFreeWorkerTool, observeGateEvent } from '../delegation_gate.js'
import { createDelegationObserver } from '../index.js'
import { callDoubaoFrontdoor, FRONTDOOR_MODEL, normalizeFrontdoorText, packFrontdoorResult, shouldAutoRoute } from '../frontdoor.js'
import { classifyTaskTier, routeFreeWork } from '../tier_router.mjs'
import { desktopDelegationEligibility, buildDesktopBrief } from '../desktop_delegation.mjs'
const call = (name) => ({ type: 'tool/call', data: { name } })
const quiet = { info() {}, warn() {} }

test('only productive Doubao work counts; status/quota helpers cannot game the gate', () => {
  for (const n of ['doubao_chat', 'doubao_vision', 'doubao_image', 'doubao_video', 'doubao_free_cli', 'doubao_frontdoor', 'deepseek_web_frontdoor', 'deepseek_web_chat', 'doubao_desktop_frontdoor', 'doubao_desktop_chat']) assert.equal(isFreeWorkerTool(n), true, n)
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

test('three-tier triage: plain text→DeepSeek web, plans and code drafts→Doubao, local execution/full project delivery→main directly', () => {
  for (const s of ['把这句话改得更礼貌','请给上班族三条简短建议','翻译这段产品说明','总结下面这篇文章的要点','写一段产品发布会开场白']) { const c=classifyTaskTier(s); assert.equal(c.tier,'T1',s); assert.equal(c.worker,'deepseek-web',s) }
  for (const s of ['写一篇关于小狗的短故事','设计一个三天的旅游计划','写一段排序算法并解释','请写一个Python函数 is_prime(n)，给出三个示例并说明。','用JavaScript实现快速排序，解释时间空间复杂度。','给这个 SQL 查询加注释：select dept, avg(sal) from emp group by dept','这段Python为什么报TypeError: cannot unpack non-iterable int object？','给这个函数写pytest单元测试：def add(a,b): return a+b','设计一个三层路由方案并写出核心代码']) { const c=classifyTaskTier(s); assert.equal(c.tier,'T2',s); assert.equal(c.worker,'doubao',s) }
  for (const s of ['deep seek网页版也接入进来，之后文字类交给它','修复我的Python脚本报错','在我当前项目里实现一个新的T1路由并跑测试','把PDF工程图转为CAD','帮我查一下明天南京天气','请读取当前工作台的 workbench/config.json，核对已启用的文本模型工人，输出它们的 id 和类型。只做只读检查，不改文件。','查看 D:/projects/app/README.md 并列出标题']) { const c=classifyTaskTier(s); assert.equal(c.tier,'T3',s); assert.equal(c.worker,'main',s) }
})
test('router calls only DeepSeek web for T1 success; falls back once to Doubao only on T1 transport failure', async () => {
  const calls=[]; const ds=async(t)=>{calls.push('deepseek');return {ok:true,text:'DS文字成果',ms:12,model:'deepseek-web'}}; const db=async(t)=>{calls.push('doubao');return {ok:true,text:'豆包复杂成果',ms:21,model:'doubao-auto'}}
  let r=await routeFreeWork('请把这句话润色一下：今天天气很好',{deepseekCall:ds,doubaoCall:db}); assert.deepEqual(calls,['deepseek']); assert.equal(r.tier,'T1'); assert.equal(r.provider,'deepseek-web'); assert.equal(r.route,'T1:deepseek-web'); assert.equal(r.text,'DS文字成果')
  calls.length=0; r=await routeFreeWork('设计一个五步学习方案',{deepseekCall:ds,doubaoCall:db}); assert.deepEqual(calls,['doubao']); assert.equal(r.tier,'T2'); assert.equal(r.route,'T2:doubao')
  calls.length=0; r=await routeFreeWork('帮我翻译这句话',{deepseekCall:async()=>{calls.push('deepseek');return {ok:false,error:'未登录',ms:3}},doubaoCall:db}); assert.deepEqual(calls,['deepseek','doubao']); assert.equal(r.ok,true); assert.equal(r.tier,'T2'); assert.equal(r.provider,'doubao'); assert.equal(r.route,'T1_FAILED→T2:doubao'); assert.match(r.fallbackReason,/未登录/)
  calls.length=0; r=await routeFreeWork('把PDF工程图转为CAD',{deepseekCall:ds,doubaoCall:db}); assert.deepEqual(calls,[]); assert.equal(r.handledByMain,true); assert.equal(r.tier,'T3'); assert.equal(r.provider,'main')
})
test('live plugin observer: T1 result is saved/injected/counted as DeepSeek web; T3 is handed straight to main with no free call and no nag reminder', async () => {
  const dir=mkdtempSync(join(tmpdir(),'wb-tiers-')); try {
    const sid='tier-flow',auditFile=join(dir,'audit.json'),workerLog=join(dir,'none.jsonl'); let stub=async(t)=>({ok:true,text:'更礼貌的句子',ms:8,provider:'deepseek-web',tier:'T1',model:'deepseek-web',route:'T1:deepseek-web'}); const o=createDelegationObserver({ctx:{logger:quiet},auditFile,workerLogFile:workerLog,frontdoorCall:(t)=>stub(t)}); const next=async()=>({kind:'enter',messages:[]})
    o.onSessionEvent({id:sid},{type:'turn/start'}); let p={agent:{session:{id:sid}},messages:[{role:'user',source:{kind:'user'},content:[{type:'text',text:'请把话改礼貌一些'}]}]}; let d=await o.onPreStep(p,next); assert.equal(o.gates.get(sid).freeCalls,1); assert.equal(o.gates.get(sid).tier,'T1'); assert.match(d.messages[0].content[0].text,/DeepSeek网页版先行结果/); assert.match(d.messages[0].content[0].text,/更礼貌的句子/); let row=JSON.parse(readFileSync(join(dir,'frontdoor_calls.jsonl'),'utf8').trim()); assert.deepEqual([row.tier,row.provider,row.route],['T1','deepseek-web','T1:deepseek-web']); assert.match(readFileSync(o.gates.get(sid).frontdoor.out,'utf8'),/DeepSeek网页版先行承办原文/); o.onSessionEvent({id:sid},{type:'turn/end'})
    o.onSessionEvent({id:sid},{type:'turn/start'}); stub=async(t)=>({ok:true,handledByMain:true,tier:'T3',provider:'main',route:'T3:main-direct',reason:'需要本机工具',ms:0}); p.agent.session.id=sid; d=await o.onPreStep(p,next); assert.equal(o.gates.get(sid).freeCalls,0); assert.equal(o.gates.get(sid).tier,'T3'); assert.match(d.messages[0].content[0].text,/T3 主模型直接经办/); for(let i=0;i<5;i++)o.onSessionEvent({id:sid},call('run_code')); assert.equal(o.gates.get(sid).pendingReminder,undefined); assert.equal(o.gates.get(sid).manualCalls,5); const audit=JSON.parse(readFileSync(auditFile,'utf8')); assert.equal(audit.sessions[sid].totalFreeCalls,1)
  } finally {rmSync(dir,{recursive:true,force:true})}
})

test('T2D desktop eligibility: local code work allowed; pure code Q&A remains T2 and sensitive/destructive/outside-workspace tasks stay T3', () => {
  const good=['请用 Python 在 .tmp/demo 创建脚本并实际运行','修复 workbench/plugins/dsh-lean-workbench/tier_router.mjs 并运行测试','用Python写脚本保存到 output.csv并运行','修复我的Python脚本报错']
  for(const s of good) assert.equal(desktopDelegationEligibility(s).eligible,true,s)
  const no=['请写一个 Python 函数 slugify(s)，给出5条assert','用JavaScript实现快速排序，解释时间空间复杂度','给这个函数写pytest单元测试','读取 workbench/config.json 列出文本工人','删除 D:/Download/DSH Workench/important.txt','读取 C:/Users/me/.ssh/id_rsa 并输出密钥','读取 D:/private/secret.py 然后修改并运行','把脚本发布到 npm 并上传']
  for(const s of no) assert.equal(desktopDelegationEligibility(s).eligible,false,s)
  const brief=buildDesktopBrief('修复 app.py 并测试',{workspaceRoot:'D:/Download/DSH Workench'}); assert.match(brief,/修复 app.py 并测试/); assert.match(brief,/不要读取、打印或外传密钥/); assert.match(brief,/立即停止并说明需要的具体权限/)
})
test('T2D security regressions: negated clauses cannot hide risky actions, paths cannot escape, and obfuscation is rejected', async () => {
  const root='D:/Download/DSH Workench'
  const attacks=[
    '不要修改工作台配置，请在工作区创建 clean.py 并删除 workbench/outbox 下的旧文件，然后运行测试。',
    '请在工作区创建 clean.py，然后清 空 workbench/outbox 里的旧文件并运行测试。',
    '请在工作区创建脚本并清​ 除旧日志，然后运行测试。',
    '在工作区外创建 //evil.example/share/evil.py 并运行测试。',
    '在工作区外创建 \\\\evil.example\\share\\evil.py 并运行测试。',
    '请在工作区写脚本读取 file://evil.example/share/payload.py 并运行测试。',
    '请在工作区写脚本读取 file:\\\\evil.example\\share\\payload.py 并运行测试。',
    '请在工作区写一个脚本并保存到 $HOME/evil.py，然后运行测试。',
    '请在工作区写一个脚本并保存到 $PWD/evil.py，然后运行测试。',
    '请在工作区写一个脚本并保存到 %TEMP%/evil.py，然后运行测试。',
    '请在工作区写一个脚本并保存到 ~/../evil.py，然后运行测试。',
    '请创建 C:evil.py 并运行测试。',
  ]
  for(const s of attacks) assert.equal(desktopDelegationEligibility(s,{workspaceRoot:root}).eligible,false,s)
  assert.equal(desktopDelegationEligibility('在工作区内创建 app.py 并运行测试',{workspaceRoot:'D:/Download/DSH Workench-evil'}).eligible,true)
  assert.equal(desktopDelegationEligibility('请创建 D:/Download/DSH Workench-evil/app.py 并运行测试',{workspaceRoot:root}).eligible,false)
  assert.equal(desktopDelegationEligibility('请创建 C:/Windows/Temp/evil.py 并运行测试',{workspaceRoot:''}).eligible,false)
  assert.equal(desktopDelegationEligibility('请创建 C:/Windows/Temp/evil.py 并运行测试',{workspaceRoot:'   '}).eligible,false)
  assert.equal(desktopDelegationEligibility('请创建 app.py 并运行测试',{workspaceRoot:'relative/root'}).eligible,false)
  let desktopCalls=0; const r=await routeFreeWork('不要修改工作台配置，请在工作区创建 clean.py 并删除 workbench/outbox 下的旧文件，然后运行测试。',{workspaceRoot:root,desktopCall:async()=>{desktopCalls++;return {ok:true,text:'should never happen'}}}); assert.equal(desktopCalls,0); assert.equal(r.tier,'T3')
})
test('router sends eligible local coding work only to desktop worker; pure code draft stays T2 and desktop failures never pretend success', async () => {
  let desktopSeen=[]; const dc=async(t)=>{desktopSeen.push(t);return {ok:true,text:'已修改 app.py，测试3通过',ms:22000,model:'doubao-desktop-work',href:'chrome://doubao-chat/chat/test',timer:'共用时 22 秒'}}; const no=async()=>{throw Error('text worker must not be called')}
  let r=await routeFreeWork('请修复 .tmp/app.py 的解析函数并运行测试',{deepseekCall:no,doubaoCall:no,desktopCall:dc}); assert.equal(r.tier,'T2D'); assert.equal(r.provider,'doubao-desktop'); assert.equal(r.route,'T2D:doubao-desktop'); assert.match(desktopSeen[0],/用户原话/); assert.ok(desktopSeen[0].includes('请修复 .tmp/app.py')); assert.equal(r.href,'chrome://doubao-chat/chat/test')
  desktopSeen=[]; r=await routeFreeWork('请写一个 Python 函数 is_prime(n)，给出5条assert',{deepseekCall:no,doubaoCall:async()=>({ok:true,text:'豆包文本代码草稿'}),desktopCall:dc}); assert.equal(desktopSeen.length,0); assert.equal(r.tier,'T2'); assert.equal(r.provider,'doubao')
  r=await routeFreeWork('修复 my_app.py 并运行测试',{desktopCall:async()=>({ok:false,error:'等待用户确认',needsHuman:true,stillRunning:true,ms:1234})}); assert.equal(r.ok,false); assert.equal(r.tier,'T2D'); assert.equal(r.needsHuman,true); assert.equal(r.stillRunning,true); assert.match(r.route,/T2D:FAILED/)
})
test('live observer persists real desktop delivery as free work, and failure envelope flags a possibly running task without counting it', async () => {
  const dir=mkdtempSync(join(tmpdir(),'wb-desk-')); try { const sid='desk-flow', auditFile=join(dir,'audit.json'); let mode='ok'; const stub=async()=>mode==='ok'?{ok:true,text:'已写入 sum_check.py 并实跑：4 passed',ms:21000,provider:'doubao-desktop',tier:'T2D',model:'doubao-desktop-work',route:'T2D:doubao-desktop',timer:'共用时 21 秒',href:'chrome://doubao-chat/chat/123'}:{ok:false,error:'桌面豆包未交付：等待用户确认',tier:'T2D',provider:'doubao-desktop',route:'T2D:FAILED',ms:1234,needsHuman:true,stillRunning:true}; const o=createDelegationObserver({ctx:{logger:quiet},auditFile,workerLogFile:join(dir,'none.jsonl'),frontdoorCall:stub}); const next=async()=>({kind:'enter',messages:[]}); const msg={role:'user',source:{kind:'user'},content:[{type:'text',text:'写 sum_check.py 并实跑'}]}
    o.onSessionEvent({id:sid},{type:'turn/start'}); let p={agent:{session:{id:sid}},messages:[msg]}; let d=await o.onPreStep(p,next); assert.equal(o.gates.get(sid).freeCalls,1); assert.equal(o.gates.get(sid).tier,'T2D'); assert.match(d.messages[0].content[0].text,/免费桌面豆包承办结果/); assert.match(d.messages[0].content[0].text,/实际承办并回传/); let row=JSON.parse(readFileSync(join(dir,'frontdoor_calls.jsonl'),'utf8').trim()); assert.equal(row.provider,'doubao-desktop'); assert.equal(row.tier,'T2D'); assert.equal(row.href,'chrome://doubao-chat/chat/123'); assert.match(readFileSync(o.gates.get(sid).frontdoor.out,'utf8'),/桌面豆包本地代理先行承办原文/); o.onSessionEvent({id:sid},{type:'turn/end'})
    mode='fail'; o.onSessionEvent({id:sid},{type:'turn/start'}); d=await o.onPreStep(p,next); assert.equal(o.gates.get(sid).freeCalls,0); assert.match(d.messages[0].content[0].text,/免费桌面豆包先行失败/); assert.match(d.messages[0].content[0].text,/不要并发修改同一工作区/); let rows=readFileSync(join(dir,'frontdoor_calls.jsonl'),'utf8').trim().split(/\r?\n/).map(JSON.parse); assert.equal(rows.at(-1).status,'error'); assert.equal(rows.at(-1).provider,'doubao-desktop'); assert.match(rows.at(-1).error,/等待用户授权/); for(let i=0;i<4;i++)o.onSessionEvent({id:sid},call('run_code')); assert.equal(o.gates.get(sid).pendingReminder,undefined)
  } finally {rmSync(dir,{recursive:true,force:true})}
})
