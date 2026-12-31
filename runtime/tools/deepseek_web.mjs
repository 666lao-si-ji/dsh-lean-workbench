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
  // Keep timers/frames alive when the dedicated window is occluded; otherwise the virtualized chat list can defer rendering its answer.
  return ['--remote-debugging-port=' + port, '--remote-allow-origins=*', '--user-data-dir=' + profile, '--profile-directory=Default', '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--window-size=1280,1100', '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--disable-features=CalculateNativeWinOcclusion', DEEPSEEK_WEB_URL]
}

export async function ensureDeepSeekBrowser({ timeoutMs = 20000 } = {}) {
  let up = false; try { await cdpJSON('/json/version'); up = true } catch {}
  if (up) return { launched: false }
  if (!existsSync(EDGE)) throw Error('找不到 Microsoft Edge：' + EDGE)
  // A real visible window avoids the CDN's headless-only 403; reuse it on later
  // calls. Edge creates a fresh isolated profile on first use, so a new machine
  // can start automatically and ask the user to log in inside the opened window.
  const args = deepseekBrowserArgs()
  let spawnError = null
  const child = spawn(EDGE, args, { detached: true, stdio: 'ignore', windowsHide: false }); child.unref()
  child.on('error', (error) => { spawnError = error })
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (spawnError) throw Error('无法启动 Microsoft Edge：' + String(spawnError.message || spawnError))
    await sleep(400)
    try { const targets = await cdpJSON('/json'); if (targets.some((x) => x.type === 'page' && String(x.url).startsWith(DEEPSEEK_WEB_URL))) return { launched: true, pid: child.pid } } catch {}
  }
  throw Error('DeepSeek 专用 Edge 已尝试启动但未在限定时间就绪')
}
class CDP {
  constructor(ws) { this.ws = ws; this.seq = 0; this.pending = new Map(); this.closed = false; ws.onmessage = (ev) => { const msg = JSON.parse(ev.data); if (msg.id && this.pending.has(msg.id)) { this.pending.get(msg.id)(msg); this.pending.delete(msg.id) } }; ws.onclose = () => { this.closed = true; for (const fn of this.pending.values()) fn({ error: { message: 'CDP socket closed' } }); this.pending.clear() } }
  send(method, params = {}) { return new Promise((resolve, reject) => { if (this.closed) { reject(Error('CDP socket closed')); return } const id = ++this.seq; const timer = setTimeout(() => { if (this.pending.delete(id)) reject(Error('CDP timeout: ' + method)) }, 20000); this.pending.set(id, (msg) => { clearTimeout(timer); if (msg.error) reject(Error('CDP ' + method + ': ' + JSON.stringify(msg.error).slice(0, 260))); else resolve(msg.result) }); this.ws.send(JSON.stringify({ id, method, params })) }) }
  async eval(expression) { const r = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }); if (r.exceptionDetails) throw Error('page script error: ' + JSON.stringify(r.exceptionDetails).slice(0, 300)); return r.result?.value }
  close() { try { this.ws.close() } catch {} }
}
export async function connectDeepSeekPage() {
  const launch = await ensureDeepSeekBrowser()
  const targets = await cdpJSON('/json'); let page = targets.find((x) => x.type === 'page' && String(x.url).startsWith(DEEPSEEK_WEB_URL))
  if (!page) { const r = await fetch('http://127.0.0.1:' + DEEPSEEK_WEB_PORT + '/json/new?' + encodeURIComponent(DEEPSEEK_WEB_URL), { method: 'PUT', signal: AbortSignal.timeout(5000) }); if (!r.ok) throw Error('无法打开 DeepSeek 网页标签'); page = await r.json() }
  if (!page.webSocketDebuggerUrl) throw Error('CDP 没返回页面连接')
  const ws = new WebSocket(page.webSocketDebuggerUrl); await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(Error('CDP WebSocket 连接失败')) }); const cdp = new CDP(ws); await cdp.send('Runtime.enable'); await cdp.send('Page.enable'); cdp.autoStarted = !!launch.launched; return cdp
}
async function waitFor(fn, timeoutMs, intervalMs = 250) { const deadline = Date.now() + timeoutMs; let lastError; while (Date.now() < deadline) { try { const v = await fn(); if (v) return v } catch (err) { lastError = err } await sleep(intervalMs) } throw Error('等待超时' + (lastError ? ': ' + String(lastError.message || lastError).slice(0, 120) : '')) }
const TEXTAREA_JS = "(() => { const t = document.querySelector('textarea'); return t ? {ok:true,value:t.value,disabled:!!t.disabled,rect:t.getBoundingClientRect().toJSON()} : {ok:false} })()"
export const DEEPSEEK_PAGE_STATE_JS = "JSON.stringify((()=>{const vis=(e)=>{try{const r=e.getBoundingClientRect();return r.width>0&&r.height>0}catch{return false}};const t=document.querySelector('textarea');const txt=(document.body?.innerText||'').slice(0,12000);const labels=[...document.querySelectorAll('button,[role=button],a')].filter(vis).map(e=>(e.getAttribute('aria-label')||e.innerText||'').trim()).filter(Boolean).slice(0,100);return {ready:document.readyState,href:location.href,title:document.title||'',ta:t?{ok:true,value:t.value,disabled:!!t.disabled}:{ok:false},passwordField:!!document.querySelector('input[type=password]'),loginControls:labels.filter(x=>/登录|注册|sign\\s*in|log\\s*in/i.test(x)).slice(0,12),loginWords:(txt.match(/手机号登录|邮箱登录|验证码登录|密码登录|扫码登录|登录\\s*\\/\\s*注册|登录后.{0,20}/g)||[]).slice(0,6)};})())"
/** Pure login-wall classifier. Textarea usable means the chat is usable even if the page also mentions “登录” elsewhere. */
export function classifyDeepSeekLoginState(state = {}) {
  if (!state || state.ready !== 'complete') return { needsLogin: false, usable: false }
  const usable = !!(state.ta?.ok && !state.ta?.disabled)
  const href = String(state.href || '')
  const loginRoute = /\/(?:sign_in|signin|login)(?:[/?#]|$)/i.test(href)
  const words = Array.isArray(state.loginWords) ? state.loginWords : []
  const controls = Array.isArray(state.loginControls) ? state.loginControls : []
  const strongCta = controls.some((x) => /^(?:登录|注册|立即登录|登录\s*\/\s*注册|sign\s*in|log\s*in)$/i.test(String(x).replace(/\s+/g, ' ').trim()))
  if (state.passwordField || loginRoute) return { needsLogin: true, usable: false, reason: '登录页或密码输入框' }
  if (!usable && (strongCta || words.length)) return { needsLogin: true, usable: false, reason: '页面显示登录入口且没有可用输入框' }
  return { needsLogin: false, usable }
}
// 2026-12 DeepSeek chat UI: final answers carry ds-assistant-message-main-content; reasoning is also rendered in .ds-markdown inside .ds-think-content. Never treat reasoning as the final answer.
export const ANSWER_STATE_JS = "JSON.stringify((() => { const vis=(e)=>{try{const r=e.getBoundingClientRect();return r.width>0&&r.height>0}catch{return false}}; const main=[...document.querySelectorAll('.ds-assistant-message-main-content')].filter(vis).map(e=>e.innerText||''); const legacy=main.length?[]:[...document.querySelectorAll('.ds-markdown')].filter(e=>vis(e)&&!e.closest('.ds-think-content')).map(e=>e.innerText||''); const answers=main.length?main:legacy; const t=document.querySelector('textarea'); const controls=[...document.querySelectorAll('button,[role=button]')].filter(vis); const stopping=controls.some(e=>/停止生成|停止回答|stop generating/i.test([e.getAttribute('aria-label'),e.getAttribute('title'),e.innerText].filter(Boolean).join(' ').slice(0,160))); return {href:location.href,answers,thinking:!!document.querySelector('.ds-think-content'),taValue:t?t.value:null,stopping}; })())"
export const SEND_CONTROL_JS = "(() => { const t=document.querySelector('textarea'); if(!t) return {clicked:false,reason:'no-textarea'}; const r=t.getBoundingClientRect(); const named=[...document.querySelectorAll('button,[role=button]')].filter(e=>!e.disabled).find(e=>/发送|send/i.test((e.getAttribute('aria-label')||'')+' '+(e.getAttribute('data-testid')||'')+' '+(e.title||''))); if(named){named.click();return {clicked:true,how:'named'}} const cand=[...document.querySelectorAll('button,[role=button]')].filter(e=>{ if(e.disabled) return false; const b=e.getBoundingClientRect(); return b.width>0&&b.height>0&&b.left>=r.left-1&&b.right<=r.right+1&&b.top>=r.top&&b.top<=r.bottom+100 }).sort((a,b)=>{const A=a.getBoundingClientRect(),B=b.getBoundingClientRect();return B.right-A.right||B.bottom-A.bottom}); const b=cand[0]; if(!b) return {clicked:false,reason:'no-send-control'}; b.click(); return {clicked:true,how:'bottom-right-control',cls:String(b.className).slice(0,100)} })()"
/** Send one raw text prompt to the already-logged-in DeepSeek web chat and return only the completed final answer. */
export async function askDeepSeekWeb(text, { timeoutMs = 150000, fresh = true, debug = false } = {}) {
  const prompt = String(text || '').trim(); if (!prompt) return { ok: false, error: '提示词为空', ms: 0 }
  const started = Date.now(); let cdp
  try {
    cdp = await connectDeepSeekPage()
    try { await cdp.send('Page.bringToFront') } catch {}
    // In an occluded non-headless window Chromium can defer the virtualized message render until a frame is produced. A tiny screenshot pumps one frame without touching the user's other windows.
    const pump = async () => { try { await cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 1 }) } catch {} }
    if (fresh) {
      // Mark the old document and wait until navigation really replaced it; otherwise a click can race the page unload.
      const navToken = '__dsh_nav_' + Date.now(); await cdp.eval('window[' + JSON.stringify(navToken) + ']=true')
      await cdp.send('Page.navigate', { url: DEEPSEEK_WEB_URL }); await sleep(300)
      await waitFor(async () => { const s = JSON.parse(await cdp.eval('JSON.stringify({ready:document.readyState,href:location.href,old:!!window[' + JSON.stringify(navToken) + ']})')); return s.ready === 'complete' && s.href.startsWith(DEEPSEEK_WEB_URL) && !s.old }, Math.min(25000, timeoutMs))
    }
    const ready = await waitFor(async () => {
      let pageState
      try { pageState = JSON.parse(await cdp.eval(DEEPSEEK_PAGE_STATE_JS)) } catch { return null }
      if (!String(pageState.href || '').startsWith(DEEPSEEK_WEB_URL)) return null
      const login = classifyDeepSeekLoginState(pageState)
      if (login.needsLogin) return { needsLogin: true, state: pageState }
      if (login.usable) return { needsLogin: false, state: pageState }
      return null
    }, Math.min(30000, timeoutMs), 400)
    if (ready.needsLogin) return { ok: false, needsLogin: true, autoStarted: !!cdp.autoStarted, error: 'DeepSeek 网页需要登录：专用浏览器窗口已打开，请在窗口内完成登录后重试（不要把密码或验证码发给主模型）。', ms: Date.now() - started, url: ready.state?.href || DEEPSEEK_WEB_URL }
    const focused = await cdp.eval("(() => { const t=document.querySelector('textarea'); t.focus(); return document.activeElement===t })()"); if (!focused) throw Error('DeepSeek 输入框未聚焦')
    await cdp.send('Input.insertText', { text: prompt }); await sleep(450)
    let ta = await cdp.eval(TEXTAREA_JS); if (String(ta.value || '').trim() !== prompt) { await cdp.eval("(() => { const t=document.querySelector('textarea'); const s=Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set; s.call(t," + JSON.stringify(prompt) + "); t.dispatchEvent(new Event('input',{bubbles:true})); return t.value })()"); await sleep(450); ta = await cdp.eval(TEXTAREA_JS) }
    if (String(ta.value || '').trim() !== prompt) throw Error('提示词未能完整填入 DeepSeek 输入框')
    if (debug) console.error('[deepseek-web] filled chars=' + prompt.length)
    // Current UI renders the send arrow as a role=button div with no aria-label/title; find it by position as a fallback.
    const click = await cdp.eval(SEND_CONTROL_JS)
    if (debug) console.error('[deepseek-web] send click=' + JSON.stringify(click))
    const sentState = async () => JSON.parse(await cdp.eval(ANSWER_STATE_JS))
    let submitted = false; const sendDeadline = Date.now() + 3500
    while (Date.now() < sendDeadline) { await sleep(250); await pump(); let s; try { s = await sentState() } catch { continue } if (String(s.taValue || '').trim() === '' || s.answers.length) { submitted = true; break } }
    if (!submitted) {
      // Some builds submit on Enter only; send a complete key event including text.
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', text: '\r', unmodifiedText: '\r', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 }); await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 })
      const enterDeadline = Date.now() + 3000
      while (Date.now() < enterDeadline) { await sleep(250); await pump(); let s; try { s = await sentState() } catch { continue } if (String(s.taValue || '').trim() === '' || s.answers.length) { submitted = true; break } }
    }
    if (!submitted) throw Error('提示词已填入但未能发送（未在界面找到可用的发送控件）')
    let lastText = ''; let lastChange = Date.now(); let appeared = false; let lastDiag = 0; let lastState = null
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      await pump()
      const state = await sentState(); lastState = state
      const latest = state.answers.length ? String(state.answers[state.answers.length - 1]).trim() : ''
      if (latest) { if (latest !== lastText) { lastText = latest; lastChange = Date.now() } appeared = true }
      // Only final answer nodes count; ignore reasoning blocks, and wait for the answer to settle before returning.
      if (appeared && !state.stopping && Date.now() - lastChange >= 2200) { if (debug) console.error('[deepseek-web] final answer stable chars=' + lastText.length); return { ok: true, text: lastText, ms: Date.now() - started, url: state.href, model: 'deepseek-web', answerBlocks: state.answers.length } }
      if (debug && Date.now() - lastDiag > 5000) { lastDiag = Date.now(); console.error('[deepseek-web] waiting ' + JSON.stringify({ url: state.href, blocks: state.answers.length, chars: lastText.length, thinking: state.thinking, stopping: state.stopping })) }
      await sleep(300)
    }
    return { ok: false, error: 'DeepSeek 网页答复超时' + (lastText ? '（已有未完成文本，未当成功交付）' : (lastState?.thinking ? '（仅出现思考过程，未取到最终答复）' : '')), ms: Date.now() - started }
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
