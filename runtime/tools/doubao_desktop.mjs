#!/usr/bin/env node
/**
 * Authorized bridge to the user's running Doubao Work desktop app (Windows).
 * It never reads cookies/chat databases. It talks to the same local CDP endpoint
 * already used for UI inspection, starts a NEW work task, enters the supplied
 * prompt, clicks send, and reads back the rendered final answer. It never clicks
 * permission/confirmation buttons and never cancels a task on timeout.
 */
import { readFileSync, writeFileSync, openSync, closeSync, unlinkSync, mkdirSync } from 'node:fs'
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
async function targets() { const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 3000); try { return await (await fetch('http://127.0.0.1:' + PORT + '/json/list', { signal: ctl.signal })).json() } finally { clearTimeout(t) } }
async function connect() {
  let list; try { list = await targets() } catch (e) { throw Error('豆包桌面未运行、未开启本机调试端口 ' + PORT + '，或连接失败：' + String(e?.message || e).slice(0, 130)) }
  const target = list.find((x) => x.type === 'page' && /^(doubao|chrome):\/\/doubao-chat\/chat/.test(x.url || ''))
  if (!target?.webSocketDebuggerUrl) throw Error('没找到豆包桌面的主页面；请先打开已登录的豆包桌面工作界面')
  const cdp = new CDP(target.webSocketDebuggerUrl); await cdp.open(); return cdp
}
const STATE = String.raw`(() => { const txt = document.body?.innerText || ''; const edit = document.querySelector('[contenteditable="true"]'); const vis = (e) => { try { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 } catch { return false } }; const assistant = [...document.querySelectorAll('[data-testid="message_text_content"]')].filter(vis); const timers = [...document.querySelectorAll('[data-testid="preamble-elapsed-timer"]')].filter(vis); const buttons = [...document.querySelectorAll('button')].filter(vis).map((b) => (b.innerText || b.getAttribute('aria-label') || '').trim()).filter(Boolean); return { href: location.href, edit: edit ? edit.innerText.trim() : null, editFound: !!edit, running: timers.some((e) => e.innerText.trim().startsWith('已处理')) || /继续处理任务中|正在处理任务中|任务执行中/.test(txt), approval: /等待你的确认|等待你确认|需要你的授权|请求授权|是否允许访问|允许访问该|同意授权/.test(txt), contents: assistant.map((e) => e.innerText.trim()).filter(Boolean), timers: timers.map((e) => e.innerText.trim()), buttons: buttons.slice(-25) } })()`;
/** @returns {Promise<{ready:boolean,error?:string,href?:string,running?:boolean,editEmpty?:boolean}>} */
export async function doubaoDesktopStatus() {
  let cdp; try { cdp = await connect(); const s = await cdp.eval(STATE); return { ready: !s.running && s.editFound && s.edit === '', href: s.href, running: s.running, editEmpty: s.edit === '', approval: s.approval, port: PORT, error: s.running ? '豆包桌面正在处理其他任务' : (!s.editFound ? '找不到输入框，界面可能已改版' : (s.edit ? '输入框已有草稿，不覆盖' : undefined)) } } catch (e) { return { ready: false, port: PORT, error: String(e?.message || e) } } finally { cdp?.close() }
}
function lock() { mkdirSync(dirname(LOCK), { recursive: true }); try { const fd = openSync(LOCK, 'wx'); writeFileSync(fd, String(process.pid)); closeSync(fd); return } catch (e) { if (e.code !== 'EEXIST') throw e; let old = 0; try { old = Number(readFileSync(LOCK, 'utf8').trim()) } catch {} let alive = false; if (old > 0 && old !== process.pid) { try { process.kill(old, 0); alive = true } catch {} } if (alive) throw Error('另一个任务正在使用桌面豆包桥（pid ' + old + '）'); try { unlinkSync(LOCK) } catch {} const fd = openSync(LOCK, 'wx'); writeFileSync(fd, String(process.pid)); closeSync(fd) } }
function unlock() { try { if (Number(readFileSync(LOCK, 'utf8')) === process.pid) unlinkSync(LOCK) } catch {} }
/** Run a fresh work task. Never confirms permissions, never cancels on timeout. */
export async function askDoubaoDesktop(text, { timeoutMs = 240000, debug = false } = {}) {
  const started = Date.now(); const log = (...a) => { if (debug) process.stderr.write('[doubao-desktop] ' + a.join(' ') + '\n') }
  if (!String(text || '').trim()) return { ok: false, error: '任务文本为空', ms: 0 }
  let cdp
  try {
    lock(); cdp = await connect(); const timeout = Math.max(15000, Number(timeoutMs) || 240000); const deadline = started + timeout
    let s = await cdp.eval(STATE)
    if (s.running) return { ok: false, error: '豆包桌面正在处理其他任务；未打断', ms: Date.now() - started, busy: true }
    if (!s.editFound) return { ok: false, error: '未找到豆包桌面工作输入框，界面可能已改版', ms: Date.now() - started }
    if (s.edit) return { ok: false, error: '豆包桌面输入框已有未发送草稿；为免覆盖你的内容，未派单', ms: Date.now() - started }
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
    let lastKey = ''; let observedRun = false; let stableIdle = 0
    while (Date.now() < deadline) {
      await sleep(800); try { s = await cdp.eval(STATE) } catch { continue }
      const key = [s.running, s.approval, s.contents.length, s.timers.length].join('/'); if (key !== lastKey) { log(key, 'elapsed=' + (Date.now() - started)); lastKey = key }
      if (s.running) observedRun = true
      if (s.approval) return { ok: false, needsHuman: true, error: '桌面豆包正在等待你的授权/确认；没有自动批准，任务仍留在桌面端', ms: Date.now() - started, href: s.href, stillRunning: true, partial: s.contents.at(-1) || '' }
      if ((s.running || observedRun) && !s.running && s.timers.length >= 1 && s.contents.length >= 2) { stableIdle++; if (stableIdle >= 2) { const answer = s.contents.at(-1); if (!answer) return { ok: false, error: '桌面豆包任务结束但没有可读的最终正文', ms: Date.now() - started, href: s.href }; log('done', 'elapsed=' + (Date.now() - started), 'chars=' + answer.length); return { ok: true, text: answer, ms: Date.now() - started, href: s.href, model: 'doubao-desktop-work', runningObserved: observedRun, timer: s.timers.at(-1) || '' } } } else stableIdle = 0
    }
    return { ok: false, error: '等待桌面豆包'.concat(s?.running ? '仍在执行而超时（未取消，避免产生不完整文件）' : '完成而超时'), ms: Date.now() - started, href: s?.href, stillRunning: !!s?.running, partial: s?.contents?.at(-1)?.slice(0, 1000) || '' }
  } catch (e) { return { ok: false, error: String(e?.message || e), ms: Date.now() - started } } finally { cdp?.close(); unlock() }
}
const invokedDirectly = (() => { try { return resolve(process.argv[1] || '') === fileURLToPath(import.meta.url) } catch { return false } })()
if (invokedDirectly) {
  const args = process.argv.slice(2); const val = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d }
  if (args.includes('--status')) { const s = await doubaoDesktopStatus(); process.stdout.write(JSON.stringify(s) + String.fromCharCode(10)); process.exit(s.ready || s.error === '豆包桌面正在处理其他任务' ? 0 : 1) }
  const chunks = []; for await (const c of process.stdin) chunks.push(c); const text = Buffer.concat(chunks).toString('utf8'); const r = await askDoubaoDesktop(text, { timeoutMs: Number(val('--timeout-ms', 240000)), debug: args.includes('--debug') }); process.stdout.write(JSON.stringify(r) + String.fromCharCode(10)); process.exit(r.ok ? 0 : 1)
}
