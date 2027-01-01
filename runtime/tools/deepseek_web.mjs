/** DeepSeek web (logged-in account) text worker via a dedicated local Edge + CDP. No API key and no cookie printing. */
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..', '..')
export const DEEPSEEK_WEB_PORT = Number(process.env.DS_WEB_CDP_PORT || 9333)
export const DEEPSEEK_WEB_URL = 'https://chat.deepseek.com/'
const EDGE = process.env.DS_WEB_EDGE || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
const PROFILE = resolve(process.env.DS_WEB_PROFILE_DIR || join(ROOT, '.tools', 'deepseek-web-profile'))
// Private local state lives beside the isolated login profile (outside the repository).
export const DEEPSEEK_CONVERSATION_FILE = process.env.DS_WEB_STATE_FILE || join(dirname(PROFILE), 'deepseek-web-conversations.json')
export const DEEPSEEK_LOCK_FILE = process.env.DS_WEB_LOCK_FILE || join(dirname(PROFILE), 'deepseek-web.lock')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const sha256 = (value) => createHash('sha256').update(String(value ?? ''), 'utf8').digest('hex')

/** Extract only a real chat.deepseek.com conversation id; never follow an arbitrary stored URL. */
export function extractDeepSeekConversationId(url) {
  let parsed
  try { parsed = new URL(String(url || '').trim()) } catch { return '' }
  if (parsed.protocol !== 'https:' || parsed.hostname !== 'chat.deepseek.com') return ''
  const match = parsed.pathname.match(/^\/(?:a\/)?chat\/s\/([^/]+)\/?$/)
  if (!match) return ''
  let id
  try { id = decodeURIComponent(match[1]) } catch { return '' }
  return /^[A-Za-z0-9_-]{6,128}$/.test(id) ? id : ''
}
export function deepSeekConversationUrl(conversationId) {
  const id = String(conversationId || '').trim()
  if (!/^[A-Za-z0-9_-]{6,128}$/.test(id)) throw Error('非法的 DeepSeek 网页对话标识')
  return DEEPSEEK_WEB_URL + 'a/chat/s/' + encodeURIComponent(id)
}
/** Host conversation ids are hashed before touching disk; the mapping file holds no raw host session id. */
export function deepSeekConversationKeyHash(conversationKey) {
  const key = String(conversationKey ?? '').trim()
  return key ? sha256('dsh-deepseek-web-conversation\0' + key) : ''
}
function cleanConversationRecord(entry) {
  if (!entry || typeof entry !== 'object') return null
  const id = extractDeepSeekConversationId(entry.url)
  if (!id || (entry.conversationId && entry.conversationId !== id)) return null
  const record = { conversationId: id, url: deepSeekConversationUrl(id), createdAt: Number(entry.createdAt) || 0, updatedAt: Number(entry.updatedAt) || 0 }
  if (Number.isFinite(Number(entry.turns)) && Number(entry.turns) >= 0) record.turns = Math.floor(Number(entry.turns))
  if (typeof entry.lastAnswerHash === 'string' && /^[a-f0-9]{64}$/.test(entry.lastAnswerHash)) record.lastAnswerHash = entry.lastAnswerHash
  return record
}
export function readDeepSeekConversationState(file = DEEPSEEK_CONVERSATION_FILE) {
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'))
    const conversations = {}
    if (raw && raw.conversations && typeof raw.conversations === 'object' && !Array.isArray(raw.conversations)) {
      for (const [keyHash, entry] of Object.entries(raw.conversations)) {
        if (!/^[a-f0-9]{64}$/.test(keyHash)) continue
        const record = cleanConversationRecord(entry)
        if (record) conversations[keyHash] = record
      }
    }
    return { version: 1, conversations }
  } catch { return { version: 1, conversations: {} } }
}
export function getDeepSeekConversation(conversationKey, { file = DEEPSEEK_CONVERSATION_FILE } = {}) {
  const keyHash = deepSeekConversationKeyHash(conversationKey)
  if (!keyHash) return null
  return readDeepSeekConversationState(file).conversations[keyHash] || null
}
export function saveDeepSeekConversation(conversationKey, patch = {}, { file = DEEPSEEK_CONVERSATION_FILE, now = Date.now(), maxEntries = 500 } = {}) {
  const keyHash = deepSeekConversationKeyHash(conversationKey)
  if (!keyHash) return null
  const id = extractDeepSeekConversationId(patch.url) || String(patch.conversationId || '')
  if (!/^[A-Za-z0-9_-]{6,128}$/.test(id)) throw Error('拒绝保存无效的 DeepSeek 网页对话')
  const state = readDeepSeekConversationState(file)
  const previous = state.conversations[keyHash] || null
  const sameConversation = previous?.conversationId === id
  const record = {
    conversationId: id,
    url: deepSeekConversationUrl(id),
    createdAt: sameConversation && previous.createdAt ? previous.createdAt : now,
    updatedAt: now,
  }
  if (patch.turns != null && Number.isFinite(Number(patch.turns))) record.turns = Math.max(0, Math.floor(Number(patch.turns)))
  else if (sameConversation && previous.turns != null) record.turns = previous.turns
  if (typeof patch.lastAnswerHash === 'string' && /^[a-f0-9]{64}$/.test(patch.lastAnswerHash)) record.lastAnswerHash = patch.lastAnswerHash
  else if (sameConversation && patch.resetAnswerHash !== true && previous.lastAnswerHash) record.lastAnswerHash = previous.lastAnswerHash
  state.conversations[keyHash] = record
  const ordered = Object.entries(state.conversations).sort((a, b) => Number(b[1].updatedAt || 0) - Number(a[1].updatedAt || 0))
  if (ordered.length > maxEntries) state.conversations = Object.fromEntries(ordered.slice(0, maxEntries))
  mkdirSync(dirname(file), { recursive: true })
  const tmp = file + '.' + process.pid + '.' + randomUUID() + '.tmp'
  try {
    writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', 'utf8')
    renameSync(tmp, file)
  } finally { try { if (existsSync(tmp)) unlinkSync(tmp) } catch {} }
  return record
}
/** Reuse only when this is a keyed host conversation with a saved web conversation; explicit --fresh forces a new chat. */
export function resolveDeepSeekConversationPlan({ conversationKey = '', fresh, existing = null } = {}) {
  const keyed = Boolean(deepSeekConversationKeyHash(conversationKey))
  if (fresh === true || !keyed || !existing) return { keyed, reuse: false, targetUrl: DEEPSEEK_WEB_URL, existing: null }
  const record = cleanConversationRecord(existing)
  if (!record) return { keyed, reuse: false, targetUrl: DEEPSEEK_WEB_URL, existing: null }
  return { keyed, reuse: true, targetUrl: record.url, existing: record }
}
function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch (err) { return err?.code === 'EPERM' }
}
/** One shared Edge page means requests from separate DSH sessions/worker processes must be serialized. */
export async function acquireDeepSeekLock({ file = DEEPSEEK_LOCK_FILE, timeoutMs = 15000, staleMs = 15 * 60 * 1000, now = Date.now, sleepImpl = sleep, isAlive = processAlive } = {}) {
  mkdirSync(dirname(file), { recursive: true })
  const started = now()
  while (true) {
    const token = randomUUID()
    let fd = null
    try {
      fd = openSync(file, 'wx')
      writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now(), token }))
      closeSync(fd); fd = null
      let released = false
      return {
        token,
        release() {
          if (released) return
          released = true
          try { const current = JSON.parse(readFileSync(file, 'utf8')); if (current?.token === token) unlinkSync(file) } catch {}
        },
      }
    } catch (err) {
      if (fd != null) { try { closeSync(fd) } catch {} }
      if (err?.code !== 'EEXIST') throw err
    }
    let stale = false
    try {
      const info = JSON.parse(readFileSync(file, 'utf8'))
      const age = Date.now() - Number(info?.at || 0)
      if (!info?.token || !Number.isFinite(age) || age > staleMs || !isAlive(Number(info.pid))) stale = true
    } catch {
      try { if (Date.now() - statSync(file).mtimeMs > 5000) stale = true } catch {}
    }
    if (stale) { try { unlinkSync(file) } catch {}; continue }
    if (now() - started >= timeoutMs) throw Error('DeepSeek 网页正在处理其他消息，等待专用浏览器空闲超时')
    await sleepImpl(150)
  }
}
async function cdpJSON(pathname, timeoutMs = 1200) {
  const r = await fetch('http://127.0.0.1:' + DEEPSEEK_WEB_PORT + pathname, { signal: AbortSignal.timeout(timeoutMs) }); if (!r.ok) throw Error('CDP HTTP ' + r.status); return r.json()
}
export async function deepseekWebStatus() {
  try { const v = await cdpJSON('/json/version'); const targets = await cdpJSON('/json'); const page = targets.find((x) => x.type === 'page' && String(x.url).startsWith(DEEPSEEK_WEB_URL)); return { browserUp: true, pageReady: Boolean(page), conversationId: page ? extractDeepSeekConversationId(page.url) : '', profileExists: existsSync(PROFILE), version: v.Browser || 'Edge' } } catch (err) { return { browserUp: false, pageReady: false, profileExists: existsSync(PROFILE), error: String(err?.message || err) } }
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
// Virtual-list item keys identify already-present answers; marks are a legacy fallback when the UI has no keys.
export const ANSWER_STATE_JS = `JSON.stringify((() => {
  const vis = (e) => { try { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 } catch { return false } };
  const main = [...document.querySelectorAll('.ds-assistant-message-main-content')].filter(vis);
  const legacy = main.length ? [] : [...document.querySelectorAll('.ds-markdown')].filter((e) => vis(e) && !e.closest('.ds-think-content'));
  const nodes = main.length ? main : legacy;
  const answers = nodes.map((e) => e.innerText || '');
  const answerKeys = nodes.map((e) => { const item = e.closest('[data-virtual-list-item-key]'); return item ? item.getAttribute('data-virtual-list-item-key') : '' });
  const answerMarks = nodes.map((e) => e.getAttribute('data-dsh-seen') || '');
  const t = document.querySelector('textarea');
  const controls = [...document.querySelectorAll('button,[role=button]')].filter(vis);
  const stopping = controls.some((e) => /停止生成|停止回答|stop generating/i.test([e.getAttribute('aria-label'), e.getAttribute('title'), e.innerText].filter(Boolean).join(' ').slice(0, 160)));
  return { href: location.href, answers, answerKeys, answerMarks, thinking: !!document.querySelector('.ds-think-content'), taValue: t ? t.value : null, stopping };
})())`
export const SEND_CONTROL_JS = "(() => { const t=document.querySelector('textarea'); if(!t) return {clicked:false,reason:'no-textarea'}; const r=t.getBoundingClientRect(); const named=[...document.querySelectorAll('button,[role=button]')].filter(e=>!e.disabled).find(e=>/发送|send/i.test((e.getAttribute('aria-label')||'')+' '+(e.getAttribute('data-testid')||'')+' '+(e.title||''))); if(named){named.click();return {clicked:true,how:'named'}} const cand=[...document.querySelectorAll('button,[role=button]')].filter(e=>{ if(e.disabled) return false; const b=e.getBoundingClientRect(); return b.width>0&&b.height>0&&b.left>=r.left-1&&b.right<=r.right+1&&b.top>=r.top&&b.top<=r.bottom+100 }).sort((a,b)=>{const A=a.getBoundingClientRect(),B=b.getBoundingClientRect();return B.right-A.right||B.bottom-A.bottom}); const b=cand[0]; if(!b) return {clicked:false,reason:'no-send-control'}; b.click(); return {clicked:true,how:'bottom-right-control',cls:String(b.className).slice(0,100)} })()"
export function markDeepSeekAnswersExpression(token) {
  return `(() => { const token = ${JSON.stringify(String(token))}; let marked = 0; for (const e of document.querySelectorAll('.ds-assistant-message-main-content, .ds-markdown')) { if (e.closest('.ds-think-content')) continue; const r = e.getBoundingClientRect(); if (!(r.width > 0 && r.height > 0)) continue; e.setAttribute('data-dsh-seen', token); marked += 1 } return marked })()`
}
export function createDeepSeekAnswerBaseline(state = {}, token = '') {
  const answers = Array.isArray(state.answers) ? state.answers.map((x) => String(x ?? '')) : []
  const keys = Array.isArray(state.answerKeys) ? state.answerKeys.map((x) => String(x ?? '')) : []
  const keySet = [...new Set(keys.filter(Boolean))]
  return { count: answers.length, keys: keySet, usedKeys: keySet.length > 0, usedMarks: Boolean(token) && answers.length > 0, token: String(token || ''), lastAnswer: answers.length ? answers[answers.length - 1] : '' }
}
/** Return only answer blocks that were not present before this prompt; never mistake an earlier answer for the new one. */
export function freshDeepSeekAnswers(state = {}, baseline = {}) {
  const answers = Array.isArray(state.answers) ? state.answers.map((x) => String(x ?? '')) : []
  const keys = Array.isArray(state.answerKeys) ? state.answerKeys.map((x) => String(x ?? '')) : []
  const marks = Array.isArray(state.answerMarks) ? state.answerMarks.map((x) => String(x ?? '')) : []
  const priorKeys = new Set(Array.isArray(baseline.keys) ? baseline.keys : [])
  const fresh = []
  for (let i = 0; i < answers.length; i++) {
    const key = keys[i] || ''
    let isFresh
    if (baseline.usedKeys && key) isFresh = !priorKeys.has(key)
    else if (baseline.usedMarks) isFresh = marks[i] !== baseline.token
    else if (baseline.usedKeys) isFresh = true
    else isFresh = i >= Number(baseline.count || 0)
    if (isFresh) fresh.push({ index: i, key, text: answers[i] })
  }
  return fresh
}
async function navigateDeepSeek(cdp, url, timeoutMs) {
  // Mark the old document and wait until navigation really replaced it; otherwise a click can race the page unload.
  const navToken = '__dsh_nav_' + Date.now() + '_' + Math.random().toString(36).slice(2)
  try { await cdp.eval('window[' + JSON.stringify(navToken) + ']=true') } catch {}
  await cdp.send('Page.navigate', { url }); await sleep(300)
  await waitFor(async () => { const s = JSON.parse(await cdp.eval('JSON.stringify({ready:document.readyState,href:location.href,old:!!window[' + JSON.stringify(navToken) + ']})')); return s.ready === 'complete' && s.href.startsWith(DEEPSEEK_WEB_URL) && !s.old }, Math.min(25000, timeoutMs))
}
async function waitUsable(cdp, timeoutMs) {
  return waitFor(async () => {
    let pageState
    try { pageState = JSON.parse(await cdp.eval(DEEPSEEK_PAGE_STATE_JS)) } catch { return null }
    if (!String(pageState.href || '').startsWith(DEEPSEEK_WEB_URL)) return null
    const login = classifyDeepSeekLoginState(pageState)
    if (login.needsLogin) return { needsLogin: true, state: pageState }
    if (login.usable) return { needsLogin: false, state: pageState }
    return null
  }, Math.min(30000, timeoutMs), 400)
}
async function readAnswerState(cdp) { return JSON.parse(await cdp.eval(ANSWER_STATE_JS)) }
/** After reopening a saved chat, wait for its real history (identified by the last answer hash) to render before snapshotting it. */
async function waitForLoadedConversation(cdp, existing, timeoutMs, pump = async () => {}) {
  const budget = Math.max(500, Math.min(6000, timeoutMs))
  if (existing?.lastAnswerHash) {
    try { await waitFor(async () => { await pump(); const s = await readAnswerState(cdp); return Array.isArray(s.answers) && s.answers.some((a) => sha256(String(a || '').trim()) === existing.lastAnswerHash) }, budget, 300) } catch {}
  } else if (existing && existing.turns !== 0) {
    try { await waitFor(async () => { await pump(); const s = await readAnswerState(cdp); return Array.isArray(s.answers) && s.answers.length > 0 }, Math.min(2500, budget), 300) } catch {}
  }
  // Let hydration settle so an old answer arriving late is part of the baseline, not "new".
  const end = Date.now() + 1100; let signature = ''; let since = 0
  while (Date.now() < end) {
    let s; try { await pump(); s = await readAnswerState(cdp) } catch { break }
    const next = JSON.stringify([s.href, s.answers, s.answerKeys, s.answerMarks])
    if (next !== signature) { signature = next; since = Date.now() }
    else if (Date.now() - since >= 500) break
    await sleep(150)
  }
}

/** Send one raw text prompt to the already-logged-in DeepSeek web chat and return only the completed final answer.
 * With a conversationKey, reuse the saved chat and append this prompt to it; without one, preserve fresh-chat behaviour.
 */
export async function askDeepSeekWeb(text, { timeoutMs = 150000, fresh, conversationKey = '', debug = false } = {}) {
  const prompt = String(text || '').trim(); if (!prompt) return { ok: false, error: '提示词为空', ms: 0 }
  const started = Date.now(); const budget = Math.max(1000, Number(timeoutMs) || 150000); let cdp; let lock; let release
  try {
    lock = await acquireDeepSeekLock({ timeoutMs: Math.min(15000, budget) })
    const saved = getDeepSeekConversation(conversationKey)
    const plan = resolveDeepSeekConversationPlan({ conversationKey, fresh, existing: saved })
    let reuse = plan.reuse; let existing = plan.existing; let recovering = false
    cdp = await connectDeepSeekPage()
    try { await cdp.send('Page.bringToFront') } catch {}
    // In an occluded non-headless window Chromium can defer the virtualized message render until a frame is produced. A tiny screenshot pumps one frame without touching the user's other windows.
    const pump = async () => { try { await cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 1 }) } catch {} }
    if (reuse) {
      let alreadyThere = false
      try { alreadyThere = extractDeepSeekConversationId(await cdp.eval('location.href')) === existing.conversationId } catch {}
      if (!alreadyThere) await navigateDeepSeek(cdp, plan.targetUrl, budget)
    } else await navigateDeepSeek(cdp, DEEPSEEK_WEB_URL, budget)
    let ready = await waitUsable(cdp, budget)
    const loginError = () => ({ ok: false, needsLogin: true, autoStarted: !!cdp.autoStarted, error: 'DeepSeek 网页需要登录：专用浏览器窗口已打开，请在窗口内完成登录后重试（不要把密码或验证码发给主模型）。', ms: Date.now() - started, url: ready.state?.href || DEEPSEEK_WEB_URL })
    if (ready.needsLogin) return loginError()
    if (reuse && extractDeepSeekConversationId(ready.state?.href) !== existing.conversationId) {
      // A deleted/expired saved chat redirects to the homepage. Recover with a new chat rather than silently claiming continuity.
      if (debug) console.error('[deepseek-web] saved conversation unavailable, starting a new chat')
      reuse = false; recovering = true; existing = null
      await navigateDeepSeek(cdp, DEEPSEEK_WEB_URL, budget)
      ready = await waitUsable(cdp, budget)
      if (ready.needsLogin) return loginError()
    }
    if (reuse) await waitForLoadedConversation(cdp, existing, budget, pump)
    await pump()
    if ((await readAnswerState(cdp)).stopping) {
      try { await waitFor(async () => { await pump(); return !(await readAnswerState(cdp)).stopping }, Math.min(10000, budget), 300) } catch { throw Error('DeepSeek 网页上一轮仍在生成，暂不追加新消息') }
    }
    const token = randomUUID()
    const baseline = createDeepSeekAnswerBaseline(await readAnswerState(cdp), token)
    try { await cdp.eval(markDeepSeekAnswersExpression(token)) } catch {}
    const focused = await cdp.eval("(() => { const t=document.querySelector('textarea'); if(!t) return false; t.focus(); return document.activeElement===t })()"); if (!focused) throw Error('DeepSeek 输入框未聚焦')
    await cdp.send('Input.insertText', { text: prompt }); await sleep(450)
    let ta = await cdp.eval(TEXTAREA_JS); if (String(ta.value || '').trim() !== prompt) { await cdp.eval("(() => { const t=document.querySelector('textarea'); const s=Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set; s.call(t," + JSON.stringify(prompt) + "); t.dispatchEvent(new Event('input',{bubbles:true})); return t.value })()"); await sleep(450); ta = await cdp.eval(TEXTAREA_JS) }
    if (String(ta.value || '').trim() !== prompt) throw Error('提示词未能完整填入 DeepSeek 输入框')
    if (debug) console.error('[deepseek-web] filled chars=' + prompt.length + ' reuse=' + reuse)
    // Current UI renders the send arrow as a role=button div with no aria-label/title; find it by position as a fallback.
    const click = await cdp.eval(SEND_CONTROL_JS)
    if (debug) console.error('[deepseek-web] send click=' + JSON.stringify(click))
    const sentState = async () => JSON.parse(await cdp.eval(ANSWER_STATE_JS))
    const newAnswersIn = (state) => freshDeepSeekAnswers(state, baseline)
    let submitted = false; const sendDeadline = Date.now() + 3500
    while (Date.now() < sendDeadline) { await sleep(250); await pump(); let s; try { s = await sentState() } catch { continue } if (String(s.taValue || '').trim() === '' || newAnswersIn(s).length > 0) { submitted = true; break } }
    if (!submitted) {
      // Some builds submit on Enter only; send a complete key event including text.
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', text: '\r', unmodifiedText: '\r', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 }); await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 })
      const enterDeadline = Date.now() + 3000
      while (Date.now() < enterDeadline) { await sleep(250); await pump(); let s; try { s = await sentState() } catch { continue } if (String(s.taValue || '').trim() === '' || newAnswersIn(s).length > 0) { submitted = true; break } }
    }
    if (!submitted) throw Error('提示词已填入但未能发送（未在界面找到可用的发送控件）')
    let lastText = ''; let lastChange = Date.now(); let appeared = false; let lastDiag = 0; let lastState = null
    let knownId = reuse ? existing.conversationId : ''
    const rememberObservedConversation = (href) => {
      const id = extractDeepSeekConversationId(href)
      if (!id || !plan.keyed) return
      if (id !== knownId) {
        knownId = id
        try { saveDeepSeekConversation(conversationKey, { conversationId: id, url: deepSeekConversationUrl(id), turns: 0, resetAnswerHash: true }) } catch (err) { if (debug) console.error('[deepseek-web] state early-save failed: ' + String(err?.message || err)) }
      }
    }
    const deadline = Date.now() + budget
    while (Date.now() < deadline) {
      await pump()
      let state
      try { state = await sentState() } catch { await sleep(300); continue }
      lastState = state
      rememberObservedConversation(state.href)
      const fresh = newAnswersIn(state)
      const latest = fresh.length ? String(fresh[fresh.length - 1].text || '').trim() : ''
      if (latest) { if (latest !== lastText) { lastText = latest; lastChange = Date.now() } appeared = true }
      // Only final answer nodes count; ignore reasoning blocks and old answers, and wait for the new answer to settle before returning.
      if (appeared && !state.stopping && Date.now() - lastChange >= 2200) {
        const id = extractDeepSeekConversationId(state.href) || knownId
        let saved = true
        if (plan.keyed && id) {
          try {
            const priorTurns = existing && existing.conversationId === id ? Number(existing.turns || 0) : 0
            saveDeepSeekConversation(conversationKey, { conversationId: id, url: deepSeekConversationUrl(id), turns: priorTurns + 1, lastAnswerHash: sha256(latest) })
            knownId = id
          } catch (err) { saved = false; if (debug) console.error('[deepseek-web] state save failed: ' + String(err?.message || err)) }
        }
        if (debug) console.error('[deepseek-web] final answer stable chars=' + lastText.length + ' conversation=' + id)
        return { ok: true, text: lastText, ms: Date.now() - started, url: state.href, href: state.href, model: 'deepseek-web', answerBlocks: state.answers.length, ...(id ? { conversationId: id } : {}), conversationKeyed: plan.keyed, reused: reuse, ...(recovering ? { recovered: true } : {}), ...(saved ? {} : { conversationSaved: false }) }
      }
      if (debug && Date.now() - lastDiag > 5000) { lastDiag = Date.now(); console.error('[deepseek-web] waiting ' + JSON.stringify({ url: state.href, blocks: state.answers.length, fresh: fresh.length, chars: lastText.length, thinking: state.thinking, stopping: state.stopping, reuse })) }
      await sleep(300)
    }
    const lastUrl = lastState?.href || ''; const lastId = extractDeepSeekConversationId(lastUrl) || knownId
    return { ok: false, error: 'DeepSeek 网页答复超时' + (lastText ? '（已有未完成文本，未当成功交付）' : (lastState?.thinking ? '（仅出现思考过程，未取到最终答复）' : '')), ms: Date.now() - started, ...(lastUrl ? { url: lastUrl, href: lastUrl } : {}), ...(lastId ? { conversationId: lastId } : {}), conversationKeyed: plan.keyed, reused: reuse }
  } catch (err) { return { ok: false, error: String(err?.message || err).slice(0, 500), ms: Date.now() - started } } finally { try { cdp?.close() } catch {} try { lock?.release?.() } catch {} }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  if (args.includes('--status')) { console.log(JSON.stringify(await deepseekWebStatus())); process.exit(0) }
  let prompt = ''; for await (const chunk of process.stdin) prompt += chunk
  const timeoutArg = args.indexOf('--timeout-ms'); const timeoutMs = timeoutArg >= 0 ? Number(args[timeoutArg + 1]) : 150000
  let conversationKey = process.env.DS_WEB_CONVERSATION_KEY || ''
  for (const flag of ['--conversation-key', '--session']) { const at = args.indexOf(flag); if (at >= 0 && args[at + 1]) conversationKey = args[at + 1] }
  const result = await askDeepSeekWeb(prompt, { timeoutMs: Number.isFinite(timeoutMs) ? timeoutMs : 150000, debug: args.includes('--debug'), conversationKey, fresh: args.includes('--fresh') ? true : undefined })
  console.log(JSON.stringify(result)); process.exit(result.ok ? 0 : 1)
}
