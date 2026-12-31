import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { ensureDoubaoDesktop, doubaoLoginWall, findDoubaoExecutable, pickDoubaoPage, STATE as DOUBAO_STATE } from '../runtime/tools/doubao_desktop.mjs'
import { classifyDeepSeekLoginState, DEEPSEEK_PAGE_STATE_JS } from '../runtime/tools/deepseek_web.mjs'
import { callDoubaoFrontdoor, looksLikeLoginFailure, packFrontdoorResult } from '../frontdoor.js'
import { routeFreeWork } from '../tier_router.mjs'
import { createDelegationObserver } from '../index.js'

const target = { type: 'page', url: 'doubao://doubao-chat/chat/work', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/fake' }
const webTarget = { type: 'page', url: 'https://www.doubao.com/chat/123', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/web' }
function fakeChild() { const child = new EventEmitter(); child.pid = 4321; child.unrefCalled = false; child.unref = () => { child.unrefCalled = true }; return child }
const quiet = { info() {}, warn() {} }

test('Doubao auto-start reuses an existing CDP-enabled client without spawning or killing', async () => {
  let bad = 0; const r = await ensureDoubaoDesktop({ port: 9222, env: {}, targetsImpl: async () => [target], findExe: () => { bad++; throw Error('must not search') }, isRunningImpl: () => true, spawnImpl: () => { bad++; throw Error('must not spawn') }, killImpl: () => { bad++; throw Error('must not kill') } })
  assert.deepEqual({ ready: r.ready, reused: r.reused, launched: r.launched }, { ready: true, reused: true, launched: false }); assert.equal(bad, 0)
})

test('Doubao cold start when not running spawns the real app with localhost debugging, detached and visible', async () => {
  let probes = 0; let child; let spawned; const env = { ELECTRON_RUN_AS_NODE: '1', KEEP: 'yes' }
  const r = await ensureDoubaoDesktop({ port: 9222, env, timeoutMs: 1500, targetsImpl: async () => { probes++; if (probes === 1) throw Error('offline'); return probes < 3 ? [] : [webTarget] }, isRunningImpl: () => false, findExe: () => 'D:/app/Doubao.exe', killImpl: () => { throw Error('must not kill absent app') }, spawnImpl: (exe, args, options) => { spawned = { exe, args, options }; return (child = fakeChild()) }, sleepImpl: async () => {} })
  assert.equal(r.ready, true); assert.equal(r.launched, true); assert.equal(r.reused, false); assert.equal(r.pid, 4321)
  assert.equal(spawned.exe, 'D:/app/Doubao.exe'); assert.deepEqual(spawned.args, ['--remote-debugging-port=9222']); assert.equal(spawned.options.detached, true); assert.equal(spawned.options.windowsHide, false); assert.equal(spawned.options.env.KEEP, 'yes'); assert.equal('ELECTRON_RUN_AS_NODE' in spawned.options.env, false); assert.equal(child.unrefCalled, true)
})

test('ordinary running Doubao is never killed by default; explicit opt-in enables restart', async () => {
  let killed = 0; let spawned = 0; let probes = 0; const base = { port: 9222, env: {}, targetsImpl: async () => { throw Error('no cdp') }, findExe: () => 'D:/app/Doubao.exe', isRunningImpl: () => true, spawnImpl: () => { spawned++; return fakeChild() }, killImpl: () => { killed++; return { status: 0 } }, sleepImpl: async () => {}, now: () => 0 }
  const safe = await ensureDoubaoDesktop({ ...base, timeoutMs: 1000 }); assert.equal(safe.ready, false); assert.equal(safe.restartRequired, true); assert.match(safe.error, /没有自动关闭|没有开启/); assert.equal(killed, 0); assert.equal(spawned, 0)
  const opted = await ensureDoubaoDesktop({ ...base, restartExisting: true, timeoutMs: 1500, targetsImpl: async () => { probes++; if (probes === 1) throw Error('no cdp'); return [target] }, now: (() => { let t = 0; return () => (t += 300) })() })
  assert.equal(opted.ready, true); assert.equal(opted.launched, true); assert.equal(opted.restartedExisting, true); assert.equal(opted.stoppedExisting, true); assert.equal(killed, 1); assert.equal(spawned, 1)
})

test('missing executable and foreign port service fail honestly without side effects', async () => {
  let effects = 0; const common = { port: 9222, env: {}, targetsImpl: async () => { throw Error('offline') }, findExe: () => '', isRunningImpl: () => false, spawnImpl: () => { effects++; return fakeChild() }, killImpl: () => { effects++; return { status: 0 } }, sleepImpl: async () => {} }
  const missing = await ensureDoubaoDesktop(common); assert.equal(missing.ready, false); assert.match(missing.error, /DOUBAO_EXE/); assert.equal(effects, 0)
  const foreign = await ensureDoubaoDesktop({ ...common, targetsImpl: async () => [{ type: 'page', url: 'https://example.com/', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/other' }], findExe: () => 'D:/app/Doubao.exe', isRunningImpl: () => true }); assert.equal(foreign.ready, false); assert.equal(foreign.portConflict, true); assert.match(foreign.error, /其他程序占用/); assert.equal(effects, 0)
})

test('auto-start timeout is reported as failure, never as delivered', async () => {
  let clock = 0; let spawned = false; const r = await ensureDoubaoDesktop({ port: 9222, env: {}, timeoutMs: 1200, targetsImpl: async () => { if (!spawned) throw Error('offline'); return [] }, findExe: () => 'D:/app/Doubao.exe', isRunningImpl: () => false, spawnImpl: () => { spawned = true; return fakeChild() }, killImpl: () => ({ status: 1 }), sleepImpl: async (ms) => { clock += ms }, now: () => clock })
  assert.equal(r.ready, false); assert.equal(r.launched, true); assert.match(r.error, /未就绪/); assert.ok(clock >= 1200)
  const disabled = await ensureDoubaoDesktop({ port: 9222, env: {}, autoStart: false, targetsImpl: async () => { throw Error('offline') }, isRunningImpl: () => false, findExe: () => { throw Error('must not execute') } }); assert.equal(disabled.ready, false); assert.match(disabled.error, /自动启动已被禁用/)
})

test('Doubao executable discovery prefers explicit config, keeps the vendor launcher as-is, and never guesses a missing path', () => {
  const launcher = 'D:/Download/doubao/Doubao.exe'; const inner = join(dirname(launcher), 'app', 'Doubao.exe'); const seen = []
  assert.equal(findDoubaoExecutable(launcher, { env: {}, exists: (p) => { seen.push(p); return p === launcher || p === inner } }), launcher); assert.ok(seen.includes(launcher))
  assert.equal(findDoubaoExecutable('D:/custom/app/Doubao.exe', { env: { DOUBAO_EXE: 'D:/ignored/Doubao.exe' }, exists: (p) => p === 'D:/custom/app/Doubao.exe' }), 'D:/custom/app/Doubao.exe')
  assert.equal(findDoubaoExecutable('', { env: {}, exists: () => false }), '')
  assert.equal(pickDoubaoPage([{ type: 'page', url: 'https://example.com' }, webTarget]).url, webTarget.url)
})

test('Doubao login wall is explicit, including modal over stale editor, and ignores ordinary chat words', () => {
  assert.equal(doubaoLoginWall({ editFound: false, loginButton: true, loginWords: ['登录'] }), true)
  assert.equal(doubaoLoginWall({ editFound: true, loginWall: false, loginModal: true }), true)
  assert.equal(doubaoLoginWall({ editFound: true, loginWall: false, loginModal: false, loginWords: ['登录'] }), false)
  assert.equal(doubaoLoginWall({ editFound: true, loginModal: false }), false)
  // Verified against the installed 2026-12 desktop UI, whose stop control says 停止加载 and whose stream node is message_loading.
  assert.match(DOUBAO_STATE, /message_loading/); assert.match(DOUBAO_STATE, /停止加载/); assert.match(DOUBAO_STATE, /workButton/)
})

test('DeepSeek login classifier accepts the real logged-in UI and catches login routes / password forms / login-only landings', () => {
  const logged = { ready: 'complete', href: 'https://chat.deepseek.com/a/chat/s/abc', ta: { ok: true, disabled: false }, passwordField: false, loginControls: ['朗读', '退出登录'], loginWords: [] }
  assert.deepEqual(classifyDeepSeekLoginState(logged), { needsLogin: false, usable: true })
  assert.equal(classifyDeepSeekLoginState({ ...logged, href: 'https://chat.deepseek.com/sign_in', ta: { ok: false } }).needsLogin, true)
  assert.equal(classifyDeepSeekLoginState({ ...logged, passwordField: true }).needsLogin, true)
  assert.equal(classifyDeepSeekLoginState({ ...logged, ta: { ok: false }, loginControls: ['登录 / 注册'], loginWords: ['手机号登录'] }).needsLogin, true)
  assert.equal(classifyDeepSeekLoginState({ ...logged, ready: 'loading' }).usable, false)
  assert.match(DEEPSEEK_PAGE_STATE_JS, /passwordField/); assert.match(DEEPSEEK_PAGE_STATE_JS, /手机号登录/)
})

test('login-required envelopes explicitly ask the user to log in, not retry or bypass', () => {
  assert.equal(looksLikeLoginFailure('HTTP 401: {"error":"豆包账号登录已过期"}'), true); assert.equal(looksLikeLoginFailure('timeout'), false)
  for (const provider of ['doubao', 'doubao-desktop', 'deepseek-web']) { const s = packFrontdoorResult({ ok: false, error: '尚未登录', ms: 12, provider, needsLogin: true }); assert.match(s, /需要用户本人登录/); assert.match(s, /不要读取、索要、代填密码\/验证码\/Cookie/); assert.match(s, /登录后回复/); assert.doesNotMatch(s, /先行承办结果/) }
  assert.match(packFrontdoorResult({ ok: false, error: '需要登录', ms: 1, provider: 'deepseek-web', needsLogin: true }), /专用 Edge 窗口/)
  assert.match(packFrontdoorResult({ ok: false, error: '需要登录', ms: 1, provider: 'doubao-desktop', needsLogin: true }), /豆包桌面窗口/)
  assert.match(packFrontdoorResult({ ok: true, text: '接管结果', ms: 5, provider: 'doubao', fallbackNeedsLogin: true }), /DeepSeek 网页需用户登录.*本轮已由豆包接管/)
})

test('local relay login failure is recognized from HTTP error body', async () => {
  const r = await callDoubaoFrontdoor('你好', { fetchImpl: async () => ({ ok: false, status: 401, text: async () => '{"error":"请先登录豆包"}' }) }); assert.equal(r.ok, false); assert.equal(r.needsLogin, true); assert.match(r.error, /401/)
})

test('router preserves login flags for desktop, Doubao text, and DeepSeek fallback', async () => {
  let r = await routeFreeWork('修复 app.py 并运行测试', { desktopCall: async () => ({ ok: false, needsLogin: true, autoStarted: true, error: '豆包客户端已自动启动，但尚未登录' }) }); assert.equal(r.tier, 'T2D'); assert.equal(r.needsLogin, true); assert.equal(r.autoStarted, true); assert.match(r.error, /尚未登录/)
  r = await routeFreeWork('设计一个五步方案', { doubaoCall: async () => ({ ok: false, needsLogin: true, error: '豆包需要登录' }), deepseekCall: async () => { throw Error('must not call') } }); assert.equal(r.ok, false); assert.equal(r.needsLogin, true)
  r = await routeFreeWork('帮我翻译这句话', { deepseekCall: async () => ({ ok: false, needsLogin: true, error: 'DeepSeek 网页需要登录' }), doubaoCall: async () => ({ ok: true, text: '豆包接管', ms: 5 }) }); assert.equal(r.ok, true); assert.equal(r.fallbackNeedsLogin, true); assert.equal(r.provider, 'doubao')
})

test('automatic frontdoor injects an explicit login notice before the main model and does not count it as free work', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lw-login-notice-')); try {
    const sid = 'login-flow'; const o = createDelegationObserver({ ctx: { logger: quiet }, auditFile: join(dir, 'audit.json'), workerLogFile: join(dir, 'none.jsonl'), frontdoorCall: async () => ({ ok: false, provider: 'doubao-desktop', tier: 'T2D', needsLogin: true, autoStarted: true, error: '豆包客户端已自动启动，但尚未登录', ms: 7 }) }); const next = async () => ({ kind: 'enter', messages: [] }); const msg = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '写 sum_check.py 并实跑' }] }
    o.onSessionEvent({ id: sid }, { type: 'turn/start' }); const d = await o.onPreStep({ agent: { session: { id: sid } }, messages: [msg] }, next); const notice = d.messages.at(-1).content[0].text
    assert.match(notice, /需要用户本人登录/); assert.match(notice, /豆包桌面窗口/); assert.match(notice, /自动启动，但尚未登录/); assert.equal(o.gates.get(sid).freeCalls, 0); assert.equal(o.gates.get(sid).frontdoor.state, 'error')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
