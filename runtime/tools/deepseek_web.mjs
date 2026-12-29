/** DeepSeek web (logged-in account) text worker via a dedicated local Edge + CDP. No API key and no cookie printing. */
import { existsSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..', '..')
export const DEEPSEEK_WEB_PORT = Number(process.env.DS_WEB_CDP_PORT || 9333)
export const DEEPSEEK_WEB_URL = 'https://chat.deepseek.com/'
const EDGE = process.env.DS_WEB_EDGE || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
const PROFILE = process.env.DS_WEB_PROFILE_DIR || join(ROOT, '.tools', 'deepseek-web-profile')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function cdpJSON(pathname, timeoutMs = 1200) {
  const r = await fetch('http://127.0.0.1:' + DEEPSEEK_WEB_PORT + pathname, { signal: AbortSignal.timeout(timeoutMs) }); if (!r.ok) throw Error('CDP HTTP ' + r.status); return r.json()
}
export async function deepseekWebStatus() {
  try { const v = await cdpJSON('/json/version'); const targets = await cdpJSON('/json'); const page = targets.find((x) => x.type === 'page' && String(x.url).startsWith(DEEPSEEK_WEB_URL)); return { browserUp: true, pageReady: Boolean(page), profileExists: existsSync(PROFILE), version: v.Browser || 'Edge' } } catch (err) { return { browserUp: false, pageReady: false, profileExists: existsSync(PROFILE), error: String(err?.message || err) } }
}
/** Launch arguments for the dedicated real (non-headless) Edge window.
 * DeepSeek returns CloudFront 403 to authenticated headless Edge; a normal
 * window using this isolated profile works and is reused when already open.
 */
export function deepseekBrowserArgs({ profile = PROFILE, port = DEEPSEEK_WEB_PORT } = {}) {
  return ['--remote-debugging-port=' + port, '--remote-allow-origins=*', '--user-data-dir=' + profile, '--profile-directory=Default', '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--window-size=1280,1100', DEEPSEEK_WEB_URL]
}

export async function ensureDeepSeekBrowser({ timeoutMs = 20000 } = {}) {
  let up = false; try { await cdpJSON('/json/version'); up = true } catch {}
  if (up) return { launched: false }
  if (!existsSync(PROFILE)) throw Error('缺少专用 DeepSeek 网页浏览器配置；需先登录或建立本地私有配置')
  if (!existsSync(EDGE)) throw Error('找不到 Microsoft Edge：' + EDGE)
  // A real visible window avoids the CDN's headless-only 403; reuse it on later calls.
  const args = deepseekBrowserArgs()
  const child = spawn(EDGE, args, { detached: true, stdio: 'ignore', windowsHide: false }); child.unref()
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) { await sleep(400); try { const targets = await cdpJSON('/json'); if (targets.some((x) => x.type === 'page' && String(x.url).startsWith(DEEPSEEK_WEB_URL))) return { launched: true, pid: child.pid } } catch {} }
  throw Error('DeepSeek 网页工作线程未在限定时间就绪')
}
class CDP {
  constructor(ws) { this.ws = ws; this.seq = 0; this.pending = new Map(); this.closed = false; ws.onmessage = (ev) => { const msg = JSON.parse(ev.data); if (msg.id && this.pending.has(msg.id)) { this.pending.get(msg.id)(msg); this.pending.delete(msg.id) } }; ws.onclose = () => { this.closed = true; for (const fn of this.pending.values()) fn({ error: { message: 'CDP socket closed' } }); this.pending.clear() } }
  send(method, params = {}) { return new Promise((resolve, reject) => { if (this.closed) { reject(Error('CDP socket closed')); return } const id = ++this.seq; const timer = setTimeout(() => { if (this.pending.delete(id)) reject(Error('CDP timeout: ' + method)) }, 20000); this.pending.set(id, (msg) => { clearTimeout(timer); if (msg.error) reject(Error('CDP ' + method + ': ' + JSON.stringify(msg.error).slice(0, 260))); else resolve(msg.result) }); this.ws.send(JSON.stringify({ id, method, params })) }) }
  async eval(expression) { const r = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }); if (r.exceptionDetails) throw Error('page script error: ' + JSON.stringify(r.exceptionDetails).slice(0, 300)); return r.result?.value }
  close() { try { this.ws.close() } catch {} }
}
export async function connectDeepSeekPage() {
  await ensureDeepSeekBrowser()
  const targets = await cdpJSON('/json'); let page = targets.find((x) => x.type === 'page' && String(x.url).startsWith(DEEPSEEK_WEB_URL))
  if (!page) { const r = await fetch('http://127.0.0.1:' + DEEPSEEK_WEB_PORT + '/json/new?' + encodeURIComponent(DEEPSEEK_WEB_URL), { method: 'PUT', signal: AbortSignal.timeout(5000) }); if (!r.ok) throw Error('无法打开 DeepSeek 网页标签'); page = await r.json() }
  if (!page.webSocketDebuggerUrl) throw Error('CDP 没返回页面连接')
  const ws = new WebSocket(page.webSocketDebuggerUrl); await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(Error('CDP WebSocket 连接失败')) }); const cdp = new CDP(ws); await cdp.send('Runtime.enable'); await cdp.send('Page.enable'); return cdp
}
async function waitFor(fn, timeoutMs, intervalMs = 250) { const deadline = Date.now() + timeoutMs; let lastError; while (Date.now() < deadline) { try { const v = await fn(); if (v) return v } catch (err) { lastError = err } await sleep(intervalMs) } throw Error('等待超时' + (lastError ? ': ' + String(lastError.message || lastError).slice(0, 120) : '')) }
const TEXTAREA_JS = "(() => { const t = document.querySelector('textarea'); return t ? {ok:true,value:t.value,disabled:!!t.disabled,rect:t.getBoundingClientRect().toJSON()} : {ok:false} })()"
/** Send one raw text prompt to the already-logged-in DeepSeek web chat and return its completed visible answer. */
export async function askDeepSeekWeb(text, { timeoutMs = 150000, fresh = true, debug = false } = {}) {
  const prompt = String(text || '').trim(); if (!prompt) return { ok: false, error: '提示词为空', ms: 0 }
  const started = Date.now(); let cdp
  try {
    cdp = await connectDeepSeekPage()
    if (fresh) { await cdp.send('Page.navigate', { url: DEEPSEEK_WEB_URL }); await sleep(500) }
    await waitFor(async () => { const ready = await cdp.eval('document.readyState'); const ta = await cdp.eval(TEXTAREA_JS); return ready === 'complete' && ta?.ok && !ta.disabled }, Math.min(25000, timeoutMs))
    const focused = await cdp.eval("(() => { const t=document.querySelector('textarea'); t.focus(); return document.activeElement===t })()"); if (!focused) throw Error('DeepSeek 输入框未聚焦')
    await cdp.send('Input.insertText', { text: prompt }); await sleep(450)
    let ta = await cdp.eval(TEXTAREA_JS); if (String(ta.value || '').trim() !== prompt) { await cdp.eval("(() => { const t=document.querySelector('textarea'); const s=Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set; s.call(t," + JSON.stringify(prompt) + "); t.dispatchEvent(new Event('input',{bubbles:true})); return t.value })()"); await sleep(450); ta = await cdp.eval(TEXTAREA_JS) }
    if (String(ta.value || '').trim() !== prompt) throw Error('提示词未能完整填入 DeepSeek 输入框')
    if (debug) console.error('[deepseek-web] filled chars=' + prompt.length)
    // Prefer the visible send control if it exists, otherwise Enter is DeepSeek's normal send shortcut.
    const clicked = await cdp.eval("(() => { const t=document.querySelector('textarea'); const box=t.closest('form')||t.parentElement?.parentElement?.parentElement; const cand=[...(box?.querySelectorAll('button,[role=button],[tabindex]')||[])]; const b=cand.find(e=>/发送|send/i.test((e.getAttribute('aria-label')||'')+' '+(e.getAttribute('data-testid')||'')+' '+(e.title||''))); if(b){b.click();return true} return false })()")
    if (!clicked) { await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 }); await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 }) }
    if (debug) console.error('[deepseek-web] submitted clicked=' + clicked)
    let lastText = ''; let lastChange = Date.now(); let appeared = false; let lastDiag = 0
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const state = JSON.parse(await cdp.eval("JSON.stringify({href:location.href,answers:[...document.querySelectorAll('.ds-markdown')].map(e=>e.innerText||''),tail:document.body.innerText.slice(-220)})"))
      const joined = state.answers.join('\n\n').trim(); const latest = state.answers.length ? String(state.answers[state.answers.length - 1]).trim() : ''
      if (latest) { if (latest !== lastText) { lastText = latest; lastChange = Date.now() } appeared = true }
      if (appeared && Date.now() - lastChange >= 1800) { if (debug) console.error('[deepseek-web] answer stable chars=' + lastText.length); return { ok: true, text: lastText, ms: Date.now() - started, url: state.href, model: 'deepseek-web', answerBlocks: state.answers.length } }
      if (debug && Date.now() - lastDiag > 5000) { lastDiag = Date.now(); console.error('[deepseek-web] waiting ' + JSON.stringify({ url: state.href, blocks: state.answers.length, chars: lastText.length, tail: state.tail.slice(-110) })) }
      await sleep(300)
    }
    return { ok: false, error: 'DeepSeek 网页答复超时' + (lastText ? '（已有未完成文本，未当成功交付）' : ''), ms: Date.now() - started }
  } catch (err) { return { ok: false, error: String(err?.message || err).slice(0, 500), ms: Date.now() - started } } finally { try { cdp?.close() } catch {} }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  if (args.includes('--status')) { console.log(JSON.stringify(await deepseekWebStatus())); process.exit(0) }
  let prompt = ''; for await (const chunk of process.stdin) prompt += chunk
  const timeoutArg = args.indexOf('--timeout-ms'); const timeoutMs = timeoutArg >= 0 ? Number(args[timeoutArg + 1]) : 150000
  const result = await askDeepSeekWeb(prompt, { timeoutMs: Number.isFinite(timeoutMs) ? timeoutMs : 150000, debug: args.includes('--debug') })
  console.log(JSON.stringify(result)); process.exit(result.ok ? 0 : 1)
}
