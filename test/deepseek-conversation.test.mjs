import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  acquireDeepSeekLock,
  createDeepSeekAnswerBaseline,
  deepSeekConversationUrl,
  extractDeepSeekConversationId,
  freshDeepSeekAnswers,
  getDeepSeekConversation,
  resolveDeepSeekConversationPlan,
  saveDeepSeekConversation,
  readDeepSeekConversationState,
} from '../runtime/tools/deepseek_web.mjs'
import { callDeepseekWebCli, createDelegationObserver } from '../index.js'
import { routeFreeWork } from '../tier_router.mjs'

const ID_A = '5bbe4ae5-6b37-40d1-b3ce-26983d73f307'
const ID_B = '11111111-2222-4333-8444-555555555555'
const quiet = { info() {}, warn() {} }

test('DeepSeek conversation id extraction accepts only the official chat deep links', () => {
  assert.equal(extractDeepSeekConversationId('https://chat.deepseek.com/a/chat/s/' + ID_A), ID_A)
  assert.equal(extractDeepSeekConversationId('https://chat.deepseek.com/chat/s/' + ID_A + '?from=test#bottom'), ID_A)
  assert.equal(deepSeekConversationUrl(ID_A), 'https://chat.deepseek.com/a/chat/s/' + ID_A)
  for (const bad of ['https://chat.deepseek.com/', 'https://evil.example/a/chat/s/' + ID_A, 'http://chat.deepseek.com/a/chat/s/' + ID_A, 'https://chat.deepseek.com/a/chat/s/..%2F..%2Fadmin', 'https://chat.deepseek.com.evil.example/a/chat/s/' + ID_A, 'javascript:alert(1)']) {
    assert.equal(extractDeepSeekConversationId(bad), '', bad)
  }
  assert.throws(() => deepSeekConversationUrl('../../outside'), /非法的 DeepSeek 网页对话标识/)
})

test('host session to web conversation mapping persists without storing the raw host session id', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lw-ds-state-'))
  try {
    const file = join(dir, 'conversations.json'); const keyA = 'session-private-host-id-aaaa'; const keyB = 'session-private-host-id-bbbb'
    saveDeepSeekConversation(keyA, { conversationId: ID_A, turns: 1, lastAnswerHash: 'a'.repeat(64) }, { file, now: 1000 })
    assert.equal(getDeepSeekConversation(keyA, { file }).conversationId, ID_A)
    saveDeepSeekConversation(keyA, { conversationId: ID_A, turns: 2, lastAnswerHash: 'b'.repeat(64) }, { file, now: 2000 })
    saveDeepSeekConversation(keyB, { conversationId: ID_B, turns: 1, lastAnswerHash: 'c'.repeat(64) }, { file, now: 2500 })
    const second = getDeepSeekConversation(keyA, { file })
    assert.deepEqual([second.conversationId, second.turns, second.lastAnswerHash, second.createdAt, second.updatedAt], [ID_A, 2, 'b'.repeat(64), 1000, 2000])
    assert.equal(getDeepSeekConversation(keyB, { file }).conversationId, ID_B)
    const raw = readFileSync(file, 'utf8')
    assert.equal(raw.includes(keyA), false); assert.equal(raw.includes(keyB), false)
    // An explicit fresh chat replaces the mapping and must not inherit the old answer hash or turn count.
    saveDeepSeekConversation(keyA, { conversationId: ID_B, turns: 0, resetAnswerHash: true }, { file, now: 3000 })
    const replaced = getDeepSeekConversation(keyA, { file })
    assert.deepEqual([replaced.conversationId, replaced.turns, replaced.createdAt, replaced.updatedAt], [ID_B, 0, 3000, 3000])
    assert.equal('lastAnswerHash' in replaced, false)
    writeFileSync(file, '{broken', 'utf8')
    assert.deepEqual(readDeepSeekConversationState(file), { version: 1, conversations: {} })
    assert.equal(getDeepSeekConversation('', { file }), null)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('conversation plan reuses only keyed sessions and explicit fresh overrides old mapping', () => {
  const existing = { conversationId: ID_A, url: deepSeekConversationUrl(ID_A), turns: 2 }
  const reused = resolveDeepSeekConversationPlan({ conversationKey: 'session-a', existing })
  assert.deepEqual([reused.keyed, reused.reuse, reused.targetUrl], [true, true, deepSeekConversationUrl(ID_A)])
  assert.equal(resolveDeepSeekConversationPlan({ conversationKey: 'session-a', existing, fresh: true }).reuse, false)
  assert.equal(resolveDeepSeekConversationPlan({ conversationKey: '', existing }).reuse, false)
  assert.equal(resolveDeepSeekConversationPlan({ conversationKey: 'session-new', existing: null }).reuse, false)
  assert.equal(resolveDeepSeekConversationPlan({ conversationKey: 'session-a', existing: { url: 'https://evil.example/a/chat/s/' + ID_A } }).reuse, false)
})

test('new-answer detection ignores old answers even when the virtual list unmounts or remounts them', () => {
  const keyed = createDeepSeekAnswerBaseline({ answers: ['旧的回答'], answerKeys: ['2'] }, 'tok')
  assert.equal(keyed.usedKeys, true)
  assert.deepEqual(freshDeepSeekAnswers({ answers: ['旧的回答'], answerKeys: ['2'], answerMarks: ['tok'] }, keyed), [])
  assert.deepEqual(freshDeepSeekAnswers({ answers: ['旧的回答', '新的回答'], answerKeys: ['2', '4'], answerMarks: ['tok', ''] }, keyed), [{ index: 1, key: '4', text: '新的回答' }])
  assert.deepEqual(freshDeepSeekAnswers({ answers: ['新的回答'], answerKeys: ['4'], answerMarks: [''] }, keyed), [{ index: 0, key: '4', text: '新的回答' }], 'old item unmounted: new key is still new')
  assert.deepEqual(freshDeepSeekAnswers({ answers: ['旧的回答'], answerKeys: ['2'], answerMarks: ['tok'] }, keyed), [], 'history remount must not look new')
  const empty = createDeepSeekAnswerBaseline({ answers: [], answerKeys: [] }, 'tok')
  assert.deepEqual(freshDeepSeekAnswers({ answers: ['首条'], answerKeys: ['2'], answerMarks: [''] }, empty), [{ index: 0, key: '2', text: '首条' }])
  const legacy = createDeepSeekAnswerBaseline({ answers: ['旧'], answerKeys: [] }, 'tok')
  assert.equal(legacy.usedMarks, true)
  assert.deepEqual(freshDeepSeekAnswers({ answers: ['旧', '新'], answerKeys: [], answerMarks: ['tok', ''] }, legacy), [{ index: 1, key: '', text: '新' }])
  assert.deepEqual(freshDeepSeekAnswers({ answers: ['旧'], answerKeys: [], answerMarks: ['tok'] }, legacy), [])
})

test('shared browser lock serializes workers, times out honestly, and recovers a dead owner', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lw-ds-lock-'))
  try {
    const file = join(dir, 'browser.lock')
    const first = await acquireDeepSeekLock({ file, timeoutMs: 300 })
    assert.ok(first.token)
    const started = Date.now()
    await assert.rejects(() => acquireDeepSeekLock({ file, timeoutMs: 120 }), /等待专用浏览器空闲超时/)
    assert.ok(Date.now() - started >= 100)
    first.release(); first.release()
    assert.equal(existsSync(file), false)
    const again = await acquireDeepSeekLock({ file, timeoutMs: 200 }); again.release()
    writeFileSync(file, JSON.stringify({ pid: 999999, at: Date.now(), token: 'dead-owner' }), 'utf8')
    const recovered = await acquireDeepSeekLock({ file, timeoutMs: 300, isAlive: () => false })
    recovered.release()
    assert.equal(existsSync(file), false)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('plugin worker passes the stable host session id only through the child environment and preserves its response metadata', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lw-ds-cli-'))
  try {
    const script = join(dir, 'fake-worker.mjs')
    writeFileSync(script, [
      "const chunks = []",
      "for await (const chunk of process.stdin) chunks.push(chunk)",
      "const payload = JSON.parse(JSON.stringify({ ok: true, text: process.env.DS_WEB_CONVERSATION_KEY || '', conversationId: 'conv-abcdef', reused: true, href: 'https://chat.deepseek.com/a/chat/s/conv-abcdef', ms: 1 }))",
      "console.log(JSON.stringify(payload))",
      "",
    ].join('\n'), 'utf8')
    const r = await callDeepseekWebCli('请润色', { nodePath: process.execPath, scriptPath: script, timeoutMs: 5000, conversationKey: 'session-host-123' })
    assert.equal(r.ok, true)
    assert.equal(r.text, 'session-host-123')
    assert.deepEqual([r.provider, r.tier, r.conversationId, r.reused, r.href], ['deepseek-web', 'T1', 'conv-abcdef', true, 'https://chat.deepseek.com/a/chat/s/conv-abcdef'])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('router and live observer forward the same DSH session id on every T1 turn and journal web conversation metadata', async () => {
  let seen
  const routed = await routeFreeWork('请把这句话润色一下：今天天气很好', { sessionId: 'session-route-1', deepseekCall: async (t, o) => { seen = o; return { ok: true, text: '润色结果', ms: 3, model: 'deepseek-web' } }, doubaoCall: async () => { throw Error('must not call Doubao') } })
  assert.equal(routed.ok, true); assert.equal(seen.sessionId, 'session-route-1')
  const dir = mkdtempSync(join(tmpdir(), 'lw-ds-observer-'))
  try {
    const auditFile = join(dir, 'audit.json'), workerLogFile = join(dir, 'none.jsonl'), calls = []
    const stub = async (text, opts) => { calls.push({ text, opts }); return { ok: true, text: '更礼貌的说法', ms: 9, provider: 'deepseek-web', tier: 'T1', model: 'deepseek-web', route: 'T1:deepseek-web', conversationId: 'conv-abcdef', reused: true, href: 'https://chat.deepseek.com/a/chat/s/conv-abcdef' } }
    const o = createDelegationObserver({ ctx: { logger: quiet }, auditFile, workerLogFile, frontdoorCall: stub })
    const sid = 'session-stable-host-id'; const next = async () => ({ kind: 'enter', messages: [] })
    for (let turn = 0; turn < 2; turn++) {
      o.onSessionEvent({ id: sid }, { type: 'turn/start' })
      const msg = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '请把这句话改礼貌些 ' + turn }] }
      await o.onPreStep({ agent: { session: { id: sid } }, messages: [msg], signal: { aborted: false } }, next)
      o.onSessionEvent({ id: sid }, { type: 'turn/end' })
    }
    assert.equal(calls.length, 2)
    assert.deepEqual(calls.map((c) => c.opts.sessionId), [sid, sid], 'both turns in one host conversation use the same stable key')
    const rows = readFileSync(join(dir, 'frontdoor_calls.jsonl'), 'utf8').trim().split(/\r?\n/).map((x) => JSON.parse(x))
    for (const row of rows) assert.deepEqual([row.provider, row.conversationId, row.reused, row.href], ['deepseek-web', 'conv-abcdef', true, 'https://chat.deepseek.com/a/chat/s/conv-abcdef'])
    const artifact = readFileSync(o.gates.get(sid).frontdoor.out, 'utf8')
    assert.match(artifact, /网页对话: conv-abcdef/); assert.match(artifact, /复用已有对话/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
