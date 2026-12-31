#!/usr/bin/env node
/**
 * Authorized bridge to the user's running Doubao Work desktop app (Windows).
 * It never reads cookies/chat databases. It talks to the same local CDP endpoint
 * already used for UI inspection, starts a NEW work task, enters the supplied
 * prompt, clicks send, and reads back the rendered final answer. It never clicks
 * permission/confirmation buttons and never cancels a task on timeout.
 */
import { readFileSync, writeFileSync, openSync, closeSync, unlinkSync, mkdirSync, existsSync } from 'node:fs'
import { spawn, spawnSync } from 'node:child_process'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..')
const PORT = Number(process.env.DOUBAO_DESKTOP_PORT || 9222)
const LOCK = join(ROOT, 'data', 'runtime', 'doubao_desktop.lock')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
class CDP {
  constructor(url) { this.ws = new WebSocket(url); this.id = 0; this.pending = new Map() }
  async open(timeoutMs = 8000) {
    await new Promise((res, rej) => { const t = setTimeout(() => rej(Error('CDP 连接超时')), timeoutMs); this.ws.onopen = () => { clearTimeout(t); res() }; this.ws.onerror = () => { clearTimeout(t); rej(Error('CDP 连接失败')) } })
    this.ws.onmessage = (e) => { let m; try { m = JSON.parse(e.data) } catch { return } if (m.id && this.pending.has(m.id)) { this.pending.get(m.id)(m); this.pending.delete(m.id) } }
  }
  call(method, params = {}, timeoutMs = 15000) {
    return new Promise((resolvePromise, reject) => { const id = ++this.id; const timer = setTimeout(() => { this.pending.delete(id); reject(Error('CDP ' + method + ' 超时')) }, timeoutMs); this.pending.set(id, (m) => { clearTimeout(timer); if (m.error) reject(Error(m.error.message || JSON.stringify(m.error))); else resolvePromise(m.result) }); try { this.ws.send(JSON.stringify({ id, method, params })) } catch (e) { clearTimeout(timer); this.pending.delete(id); reject(e) } })
  }
  async eval(expression, timeoutMs = 15000) { const r = await this.call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, timeoutMs); if (r.exceptionDetails) throw Error('页面表达式失败: ' + String(r.exceptionDetails.exception?.description || r.exceptionDetails.text).slice(0, 240)); return r.result?.value }
  close() { try { this.ws.close() } catch {} }
}
async function targets(port = PORT) { const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 3000); try { const r = await fetch('http://127.0.0.1:' + port + '/json/list', { signal: ctl.signal }); if (!r.ok) throw Error('HTTP ' + r.status); return await r.json() } finally { clearTimeout(t) } }
/** Both the historical internal Doubao URL and the Chromium https://www.doubao.com UI used by newer builds. */
export function pickDoubaoPage(list = []) {
  const pages = list.filter((x) => x?.type === 'page' && typeof x.url === 'string'); const old = /^(doubao|chrome):\/\/doubao-chat\/chat/; const web = /^https:\/\/(?:www\.)?doubao\.com\//i
  return pages.find((x) => old.test(x.url)) || pages.find((x) => web.test(x.url) && /\/chat(?:[/?#]|$)/.test(x.url)) || pages.find((x) => web.test(x.url))
}
export async function connect({ port = PORT, timeoutMs = 15000 } = {}) {
  const deadline = Date.now() + timeoutMs; let last = '尚未连接'
  while (Date.now() < deadline) {
    try {
      const list = await targets(port); const target = pickDoubaoPage(list)
      if (target?.webSocketDebuggerUrl) { const cdp = new CDP(target.webSocketDebuggerUrl); try { await cdp.open(Math.min(8000, Math.max(1000, deadline - Date.now()))); return cdp } catch (e) { cdp.close(); last = String(e?.message || e) } } else last = '没找到豆包桌面主页面（可能仍在加载）'
    } catch (e) { last = String(e?.message || e) }
    await sleep(250)
  }
  throw Error('无法连接豆包桌面页面（调试端口 ' + port + '）：' + last.slice(0, 160))
}
export const STATE = String.raw`(() => { const txt = document.body?.innerText || ''; const edit = document.querySelector('[contenteditable="true"]'); const vis = (e) => { try { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 } catch { return false } }; const assistant = [...document.querySelectorAll('[data-testid="message_text_content"]')].filter(vis); const timers = [...document.querySelectorAll('[data-testid="preamble-elapsed-timer"]')].filter(vis); const buttons = [...document.querySelectorAll('button')].filter(vis).map((b) => (b.innerText || b.getAttribute('aria-label') || '').trim()).filter(Boolean); const overlays = [...document.querySelectorAll('[role="dialog"],[aria-modal="true"],[class*="modal" i],[class*="login-dialog" i],[class*="login-modal" i]')].filter(vis); const loginModal = overlays.some((e) => { const t = (e.innerText || '').slice(0, 4000); return /登录/.test(t) && /(扫码|手机号|验证码|一键登录|密码|请先登录|登录后)/.test(t) }); const loginWords = ((txt || '').slice(0, 20000).match(/扫码登录|验证码登录|密码登录|手机号登录|请先登录|登录后即可|立即登录|账号登录|登录\s*\/\s*注册/g) || []).slice(0, 8); const loginButton = buttons.some((b) => /^(登录|立即登录|扫码登录|一键登录|登录\s*\/\s*注册)$/.test(b)); const loginWall = loginModal || (!edit && (loginButton || loginWords.length > 0)); return { href: location.href, edit: edit ? edit.innerText.trim() : null, editFound: !!edit, workButton: !!document.querySelector('[data-testid="create_office_task_button"]'), loginWall, loginModal, loginButton, loginWords, running: !!document.querySelector('[data-testid="message_loading"]') || [...document.querySelectorAll('button,[role=button]')].filter(vis).some((e) => /^(停止加载|停止生成|停止回答|暂停生成|终止任务)$/.test([e.getAttribute('aria-label'), e.getAttribute('title'), (e.innerText || '').trim()].filter(Boolean).join(' ').trim())) || timers.some((e) => e.innerText.trim().startsWith('已处理')) || /继续处理任务中|正在处理任务中|任务执行中|正在思考|正在搜索|正在执行/.test(txt), approval: /等待你的确认|等待你确认|需要你的授权|请求授权|是否允许访问|允许访问该|同意授权/.test(txt), contents: assistant.map((e) => e.innerText.trim()).filter(Boolean), timers: timers.map((e) => e.innerText.trim()), buttons: buttons.slice(-25) } })()`;
export function doubaoLoginWall(state = {}) { return state.loginModal === true || state.loginWall === true || (!state.editFound && (state.loginButton || (Array.isArray(state.loginWords) && state.loginWords.length > 0))) }
function loginMessage(state, launched) { const hint = state.loginWords?.[0] || state.buttons?.find((b) => /登录/.test(b)) || '登录入口'; return (launched ? '豆包客户端已自动启动，但尚未登录' : '豆包客户端尚未登录') + '（界面显示：' + String(hint).replace(/\s+/g, ' ').slice(0, 24) + '）。请在弹出的豆包窗口由你手动完成扫码/验证码登录，登录后重试；主模型不会代填账号、验证码或点击授权。' }
/** Locate the installed Doubao launcher/app. Explicit config/env wins; known per-user locations only fill a missing value. */
export function doubaoExecutableCandidates(explicit = '', env = process.env) {
  const local = env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'); const roots = [env.ProgramFiles || 'C:/Program Files', env['ProgramFiles(x86)'] || 'C:/Program Files (x86)']
  return [...new Set([explicit, env.DOUBAO_EXE, env.DOUBAO_EXE_PATH, join(local, 'Programs', 'Doubao', 'Doubao.exe'), join(local, 'Doubao', 'Doubao.exe'), join(local, 'Doubao', 'app', 'Doubao.exe'), ...roots.map((r) => join(r, 'Doubao', 'Doubao.exe'))].filter(Boolean).map(String))]
}
export function findDoubaoExecutable(explicit = '', { env = process.env, exists = existsSync } = {}) {
  // Return the configured executable as-is. On Windows the small vendor launcher prepares its
  // app/ runtime and forwards switches; invoking app/Doubao.exe directly with a debugging switch
  // was observed exiting with code 14. Common candidates include both layouts explicitly.
  for (const candidate of doubaoExecutableCandidates(explicit, env)) { if (exists(candidate)) return candidate }
  return ''
}
function stopDoubaoProcesses(env) {
  try { return spawnSync('taskkill.exe', ['/IM', 'Doubao.exe', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 15000, env }) } catch (error) { return { error } }
}
/** Read-only process-name probe; never terminates anything. */
export function doubaoProcessesRunning(env = process.env) {
  try { const r = spawnSync('tasklist.exe', ['/FI', 'IMAGENAME eq Doubao.exe', '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true, timeout: 8000, env }); return /"Doubao\.exe"/i.test(String(r.stdout || '')) } catch { return false }
}
/**
 * Reuse an existing CDP-enabled Doubao, or transparently launch the Electron client with its localhost debugging port.
 * Safe default: if no Doubao is running, launch it with the debugging flag. If the user's ordinary Doubao is already
 * running without the flag, do NOT kill it (unsaved chats/drafts); return restartRequired unless the user explicitly
 * opted in with DOUBAO_RESTART_EXISTING=1 / restartExisting:true. Never use a foreign service just because the port answers.
 * Only called for an actual request (never by a read-only --status probe). No credentials/cookies are read here.
 */
export async function ensureDoubaoDesktop({ env = process.env, port = PORT, exePath = '', autoStart = env.DOUBAO_AUTO_START !== '0', restartExisting = env.DOUBAO_RESTART_EXISTING === '1', timeoutMs = Number(env.DOUBAO_START_TIMEOUT_MS) || 45000, targetsImpl = targets, findExe = findDoubaoExecutable, isRunningImpl = doubaoProcessesRunning, spawnImpl = spawn, killImpl = stopDoubaoProcesses, sleepImpl = sleep, now = Date.now } = {}) {
  let existingList; try { existingList = await targetsImpl(port) } catch {}
  const running = !!isRunningImpl(env)
  if (Array.isArray(existingList)) {
    if (pickDoubaoPage(existingList)) return { ready: true, reused: true, launched: false, port }
    const foreignPage = existingList.some((x) => x?.type === 'page')
    if (foreignPage || !running) return { ready: false, reused: false, launched: false, port, portConflict: true, error: '本机调试端口 ' + port + ' 已被其他程序占用，返回页面不属于豆包；未复用、未终止任何进程。请释放该端口或配置其他端口。' }
    // Doubao is running and its debugger answered but the page target is still hydrating: let connect() wait for it.
    return { ready: true, reused: true, pendingPage: true, launched: false, port }
  }
  if (!autoStart) return { ready: false, reused: false, launched: false, port, error: '豆包桌面未运行或未开启本机调试端口 ' + port + '；自动启动已被禁用' }
  const exe = findExe(exePath, { env }); if (!exe) return { ready: false, reused: false, launched: false, port, error: '找不到豆包客户端可执行文件；请在 provider 配置 exePath 或设置环境变量 DOUBAO_EXE' }
  if (running && !restartExisting) return { ready: false, reused: false, launched: false, port, exe, restartRequired: true, error: '豆包客户端正在运行，但没有开启本机调试端口 ' + port + '。为避免打断你正在进行的聊天或丢失未发送草稿，我没有自动关闭它。请保存后手动退出豆包再重试（之后会自动带调试端口启动），或在配置/环境变量中显式启用 restartExisting 允许自动重启。' }
  let killed
  if (running) { try { killed = killImpl(env) } catch (error) { killed = { error } }; await sleepImpl(1200) }
  const childEnv = { ...env }; delete childEnv.ELECTRON_RUN_AS_NODE
  let child
  try { child = spawnImpl(exe, ['--remote-debugging-port=' + port], { detached: true, stdio: 'ignore', windowsHide: false, env: childEnv }) } catch (error) { return { ready: false, reused: false, launched: false, port, exe, error: '无法启动豆包客户端：' + String(error?.message || error) } }
  let spawnError = null; child?.on?.('error', (error) => { spawnError = error }); child?.on?.('exit', (code) => { if (code !== 0 && code !== null) spawnError = spawnError || Error('进程提前退出，exit ' + code) }); child?.unref?.()
  const deadline = now() + Math.max(1000, timeoutMs)
  while (now() < deadline) {
    if (spawnError) return { ready: false, reused: false, launched: false, port, exe, error: '无法启动豆包客户端：' + String(spawnError.message || spawnError).slice(0, 180) }
    try { const list = await targetsImpl(port); if (pickDoubaoPage(list)) return { ready: true, reused: false, launched: true, port, exe, pid: child?.pid, stoppedExisting: killed?.status === 0, restartedExisting: running } } catch {}
    await sleepImpl(Math.min(350, Math.max(1, deadline - now())))
  }
  return { ready: false, reused: false, launched: true, port, exe, pid: child?.pid, error: '已尝试自动启动豆包客户端，但本机调试端口 ' + port + ' 在 ' + Math.round(Math.max(1000, timeoutMs) / 1000) + ' 秒内未就绪；可能仍在校验/更新或被杀软拦截，请查看桌面窗口' }
}
/** @returns {Promise<{ready:boolean,error?:string,href?:string,running?:boolean,editEmpty?:boolean}>} */
export async function doubaoDesktopStatus({ autoStart = false, exePath = '', restartExisting, startTimeoutMs } = {}) {
  let cdp; let boot = null
  try {
    if (autoStart) { boot = await ensureDoubaoDesktop({ port: PORT, exePath, restartExisting, timeoutMs: startTimeoutMs ?? (Number(process.env.DOUBAO_START_TIMEOUT_MS) || 45000) }); if (!boot.ready) return { ready: false, port: PORT, launched: !!boot.launched, restartRequired: !!boot.restartRequired, portConflict: !!boot.portConflict, error: boot.error } }
    cdp = await connect({ port: PORT, timeoutMs: autoStart ? 15000 : 3500 })
    // The first CDP page target exists before Electron paints the real UI. Wait for the editor or a login wall instead of misreporting a loading screen as a changed interface.
    let s; const uiDeadline = Date.now() + (autoStart ? 25000 : 5000)
    do { try { s = await cdp.eval(STATE) } catch {} if (s && (doubaoLoginWall(s) || (s.editFound && s.workButton))) break; await sleep(400) } while (Date.now() < uiDeadline)
    if (!s) throw Error('豆包页面尚未返回可读界面')
    if (doubaoLoginWall(s)) return { ready: false, needsLogin: true, launched: !!boot?.launched, autoStarted: !!boot?.launched, href: s.href, port: PORT, error: loginMessage(s, !!boot?.launched) }
    return { ready: !s.running && s.editFound && s.workButton && s.edit === '', href: s.href, running: s.running, editEmpty: s.edit === '', approval: s.approval, launched: !!boot?.launched, port: PORT, ...(s.editFound ? {} : { editFound: false, buttons: s.buttons, loginWords: s.loginWords }), error: s.running ? '豆包桌面正在处理其他任务' : (!s.editFound ? '找不到工作输入框，界面可能已改版或尚在加载（未发现登录墙）' : (!s.workButton ? '找不到新建工作任务入口，界面可能已改版或尚在加载' : (s.edit ? '输入框已有草稿，不覆盖' : undefined))) }
  } catch (e) { return { ready: false, port: PORT, launched: !!boot?.launched, error: String(e?.message || e) } } finally { cdp?.close() }
}
function lock() { mkdirSync(dirname(LOCK), { recursive: true }); try { const fd = openSync(LOCK, 'wx'); writeFileSync(fd, String(process.pid)); closeSync(fd); return } catch (e) { if (e.code !== 'EEXIST') throw e; let old = 0; try { old = Number(readFileSync(LOCK, 'utf8').trim()) } catch {} let alive = false; if (old > 0 && old !== process.pid) { try { process.kill(old, 0); alive = true } catch {} } if (alive) throw Error('另一个任务正在使用桌面豆包桥（pid ' + old + '）'); try { unlinkSync(LOCK) } catch {} const fd = openSync(LOCK, 'wx'); writeFileSync(fd, String(process.pid)); closeSync(fd) } }
function unlock() { try { if (Number(readFileSync(LOCK, 'utf8')) === process.pid) unlinkSync(LOCK) } catch {} }
/** Run a fresh work task. Never confirms permissions, never cancels on timeout. */
export async function askDoubaoDesktop(text, { timeoutMs = 240000, debug = false, exePath = '', restartExisting, startTimeoutMs } = {}) {
  const started = Date.now(); const log = (...a) => { if (debug) process.stderr.write('[doubao-desktop] ' + a.join(' ') + '\n') }
  if (!String(text || '').trim()) return { ok: false, error: '任务文本为空', ms: 0 }
  let cdp
  try {
    lock(); const timeout = Math.max(15000, Number(timeoutMs) || 240000)
    const boot = await ensureDoubaoDesktop({ port: PORT, exePath, restartExisting, timeoutMs: startTimeoutMs ?? (Number(process.env.DOUBAO_START_TIMEOUT_MS) || 45000) })
    if (!boot.ready) return { ok: false, error: boot.error, autoStarted: !!boot.launched, launched: !!boot.launched, restartRequired: !!boot.restartRequired, portConflict: !!boot.portConflict, ms: Date.now() - started, port: PORT }
    log(boot.launched ? 'launched' : 'reused', 'port=' + PORT)
    cdp = await connect({ port: PORT }); const deadline = Date.now() + timeout
    let s; const uiDeadline = Date.now() + 25000
    do { try { s = await cdp.eval(STATE) } catch {} if (s && (doubaoLoginWall(s) || (s.editFound && s.workButton))) break; await sleep(400) } while (Date.now() < uiDeadline)
    if (!s) return { ok: false, error: '豆包页面尚未返回可读界面', ms: Date.now() - started, port: PORT }
    if (doubaoLoginWall(s)) return { ok: false, needsLogin: true, autoStarted: !!boot.launched, launched: !!boot.launched, error: loginMessage(s, !!boot.launched), ms: Date.now() - started, href: s.href, port: PORT }
    if (s.running) return { ok: false, error: '豆包桌面正在处理其他任务；未打断', ms: Date.now() - started, busy: true }
    if (!s.editFound) { log('ui-not-ready', JSON.stringify({ buttons: s.buttons?.slice(-12), words: s.loginWords })); return { ok: false, error: '未找到豆包桌面工作输入框，界面可能已改版或尚在加载（未发现登录墙）', ms: Date.now() - started, buttons: s.buttons } }
    if (s.edit) return { ok: false, error: '豆包桌面输入框已有未发送草稿；为免覆盖你的内容，未派单', ms: Date.now() - started }
    if (!s.workButton) return { ok: false, error: '找不到新建工作任务入口，界面可能已改版或尚在加载', ms: Date.now() - started }
    const beforeHref = s.href
    const clicked = await cdp.eval(`(() => { const b = document.querySelector('[data-testid="create_office_task_button"]'); if (!b) return false; const hit = b.querySelector('[role=button]') || b; hit.click(); return true })()`)
    if (!clicked) return { ok: false, error: '找不到新建工作任务按钮，界面可能已改版', ms: Date.now() - started }
    for (let i = 0; i < 20; i++) { await sleep(250); try { s = await cdp.eval(STATE) } catch { continue } if (s.editFound && !s.edit && s.contents.length === 0 && !s.running) break }
    // A freshly created task can still be hydrating. Give the editor a short settle window before inserting, otherwise the app may reset the first insert.
    await sleep(650); try { s = await cdp.eval(STATE) } catch {}
    if (!s.editFound || s.edit || s.contents.length !== 0 || s.running) return { ok: false, error: '新建工作任务后界面未清空或尚未就绪；未发送，避免混入旧上下文', ms: Date.now() - started }
    await cdp.eval(`(() => { const e = document.querySelector('[contenteditable="true"]'); if (!e) return false; e.focus(); return true })()`)
    await cdp.call('Input.insertText', { text: String(text) })
    const norm = (x) => Array.from(String(x || '')).filter((ch) => ch.trim().length > 0).join('')
    // The editor updates asynchronously (and is slower on some launches); poll for the complete text instead of checking once after a fixed delay.
    let matched = false
    for (let i = 0; i < 30; i++) { await sleep(150); try { s = await cdp.eval(STATE) } catch { continue } if (s.edit && norm(s.edit) === norm(text)) { matched = true; break } }
    if (!matched) { if (debug) log('input mismatch', JSON.stringify({ expectedChars: norm(text).length, actualChars: norm(s?.edit || '').length })); return { ok: false, error: '输入框文字校验失败，未发送（可能界面已改版、仍在加载或文本含不支持字符）', ms: Date.now() - started } }
    let sent = false
    for (let i = 0; i < 20 && !sent; i++) { try { sent = await cdp.eval(`(() => { const b = [...document.querySelectorAll('button')].find((x) => (x.innerText || x.getAttribute('aria-label') || '').trim() === '发送' && !x.disabled); if (!b) return false; b.click(); return true })()`) } catch {} if (!sent) await sleep(150) }
    if (!sent) return { ok: false, error: '文本已填入但找不到可用的发送按钮，未发送；草稿保留在输入框', ms: Date.now() - started }
    log('sent', 'chars=' + String(text).length)
    // Newer desktop builds stream into a second message_text_content node. Their stop/loading indicator
    // can disappear before token streaming ends, so require a settled answer (unchanged for >2.2s)
    // while no busy/stop/loading indicator is present. Never accept the user's own prompt as the answer.
    let lastKey = ''; let observedRun = false; let lastAnswer = ''; let lastChange = 0; let answerSeen = false
    while (Date.now() < deadline) {
      await sleep(800); try { s = await cdp.eval(STATE) } catch { continue }
      const key = [s.running, s.approval, s.contents.length, s.timers.length].join('/'); if (key !== lastKey) { log(key, 'elapsed=' + (Date.now() - started)); lastKey = key }
      const candidate = s.contents.length >= 2 ? String(s.contents.at(-1) || '').trim() : ''
      if (candidate && norm(candidate) !== norm(text)) { if (!answerSeen || candidate !== lastAnswer) lastChange = Date.now(); answerSeen = true } else { answerSeen = false; lastAnswer = ''; lastChange = 0 }
      if (candidate) lastAnswer = candidate
      if (s.running) { observedRun = true }
      if (s.approval) return { ok: false, needsHuman: true, error: '桌面豆包正在等待你的授权/确认；没有自动批准，任务仍留在桌面端', ms: Date.now() - started, href: s.href, stillRunning: true, partial: s.contents.at(-1) || '' }
      if (answerSeen && !s.running && !s.approval && Date.now() - lastChange >= 2200) {
        log('done', 'elapsed=' + (Date.now() - started), 'chars=' + lastAnswer.length); return { ok: true, text: lastAnswer, ms: Date.now() - started, href: s.href, model: 'doubao-desktop-work', runningObserved: observedRun, timer: s.timers.at(-1) || '' }
      }
    }
    return { ok: false, error: '等待桌面豆包'.concat(s?.running ? '仍在执行而超时（未取消，避免产生不完整文件）' : '完成而超时'), ms: Date.now() - started, href: s?.href, stillRunning: !!s?.running, partial: s?.contents?.at(-1)?.slice(0, 1000) || '' }
  } catch (e) { return { ok: false, error: String(e?.message || e), ms: Date.now() - started } } finally { cdp?.close(); unlock() }
}
const invokedDirectly = (() => { try { return resolve(process.argv[1] || '') === fileURLToPath(import.meta.url) } catch { return false } })()
if (invokedDirectly) {
  const args = process.argv.slice(2); const val = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d }
  if (args.includes('--status') || args.includes('--ensure')) { const s = await doubaoDesktopStatus({ autoStart: args.includes('--ensure'), exePath: val('--exe', process.env.DOUBAO_EXE || ''), restartExisting: args.includes('--restart-existing') ? true : undefined }); process.stdout.write(JSON.stringify(s) + String.fromCharCode(10)); process.exit(s.ready || s.error === '豆包桌面正在处理其他任务' ? 0 : 1) }
  const chunks = []; for await (const c of process.stdin) chunks.push(c); const text = Buffer.concat(chunks).toString('utf8'); const r = await askDoubaoDesktop(text, { timeoutMs: Number(val('--timeout-ms', 240000)), debug: args.includes('--debug'), exePath: val('--exe', process.env.DOUBAO_EXE || ''), restartExisting: args.includes('--restart-existing') ? true : undefined }); process.stdout.write(JSON.stringify(r) + String.fromCharCode(10)); process.exit(r.ok ? 0 : 1)
}
