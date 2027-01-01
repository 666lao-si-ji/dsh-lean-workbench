/** Host half: keep the local Lean Workbench running and enforce free-Doubao-first division of labour. */
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import http from 'node:http'
import { createGate, gateReminder, gateSummary, isFreeWorkerTool, observeGateEvent } from './delegation_gate.js'
import { callDoubaoFrontdoor, looksLikeLoginFailure, packFrontdoorResult, shouldAutoRoute } from './frontdoor.js'
import { routeFreeWork } from './tier_router.mjs'

export const name = 'dsh-lean-workbench'
export const version = '0.7.5'
const PLUGIN_ROOT = dirname(fileURLToPath(import.meta.url))
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
function sessionIdOf(value) {
  if (!value || typeof value !== 'object') return ''
  const id = value.session?.id ?? value.sessionId ?? value.id ?? value.header?.id ?? ''
  return typeof id === 'string' ? id : ''
}
function healthy(port) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/api/health', timeout: 450 }, (res) => { res.resume(); resolve(res.statusCode === 200) })
    req.on('timeout', () => { req.destroy(); resolve(false) })
    req.on('error', () => resolve(false))
  })
}

/**
 * Own the optional local console process. Its cwd deliberately lives outside the
 * installed package: on Windows a live process whose cwd is inside node_modules
 * makes pnpm's directory rename fail with EPERM during plugin updates. Disposing
 * the plugin must also stop the process we started instead of leaking a server.
 */
export function createControlCenterService({ runtimeDir, python, port, env, home, spawnImpl = spawn, checkHealthy = healthy, wait = sleep, attempts = 20, intervalMs = 250, logger = console } = {}) {
  let child = null
  let disposed = false
  const runDir = join(home, 'run')
  async function start() {
    if (disposed) return
    if (await checkHealthy(port)) return
    mkdirSync(runDir, { recursive: true })
    const spawned = spawnImpl(python, [join(runtimeDir, 'control_center.py'), '--serve', '--port', String(port)], { cwd: runDir, env, detached: false, windowsHide: true, stdio: 'ignore' })
    child = spawned
    if (typeof spawned?.on === 'function') spawned.on('error', (error) => { logger?.warn?.('[dsh-lean-workbench] local console failed: %s', String(error?.message || error)) })
    spawned?.unref?.()
    for (let i = 0; i < attempts; i++) {
      await wait(intervalMs)
      if (disposed || child !== spawned) return
      if (await checkHealthy(port)) return
      if (spawned?.exitCode != null) return
    }
  }
  function stop() {
    disposed = true
    const current = child
    child = null
    if (current && current.exitCode == null) {
      try { current.kill() } catch {}
    }
  }
  return { start, stop, get pid() { return child?.pid ?? null } }
}
/** The console runs from the installed package, but must read data from the real workspace. */
export function controlCenterEnvironment({ baseEnv = process.env, dshData, python, workspaceRoot = '' } = {}) {
  const env = { ...baseEnv, DSH_HOME: dshData, WB_VAULT_PYTHON: python, PYTHONIOENCODING: 'utf-8' }
  if (workspaceRoot) {
    env.WB_WORKSPACE_ROOT = workspaceRoot
    env.WB_HOME = join(workspaceRoot, 'workbench')
    // The installed console imports context_vault.py from the package runtime. Its module-level
    // defaults point at node_modules unless these explicit workspace paths are supplied.
    const vaultData = join(workspaceRoot, 'workbench', 'data', 'vault')
    env.WB_VAULT_DATA_DIR = vaultData
    env.WB_VAULT_DB = join(vaultData, 'context-vault.sqlite3')
    env.WB_VAULT_DEPS = join(workspaceRoot, '.tools', 'vault-deps')
    env.WB_VAULT_MODELS = join(workspaceRoot, '.tools', 'vault-models')
  }
  return env
}
function pickPython(config, home, dshData) {
  const explicit = config.pythonPath || process.env.WB_RUNTIME_PYTHON || process.env.WB_VAULT_PYTHON
  if (explicit) return explicit
  const candidates = [join(home, 'runtime', 'python', 'python.exe')]
  for (const base of [dshData, process.env.DSH_HOME, join(homedir(), '.dsh', 'data')].filter(Boolean)) {
    const runs = join(base, 'dsh-runtimes')
    try { for (const id of readdirSync(runs)) candidates.push(join(runs, id, 'dependencies', 'python', 'python.exe')) } catch {}
  }
  return candidates.find((p) => existsSync(p)) || (process.platform === 'win32' ? 'python.exe' : 'python3')
}

/** Deterministic host telemetry. Pure classification lives in delegation_gate.js (Doubao draft, reviewed here). */
export function createDelegationObserver({ ctx, auditFile, workerLogFile, logger = ctx?.logger, frontdoorCall = callDoubaoFrontdoor, frontdoorDir, frontdoorJournal, frontdoorTimeoutMs = 150000 } = {}) {
  const gates = new Map()
  let seenWorkerCalls = countDoubaoWorkerCalls(workerLogFile)
  const frontdoorDirectory = frontdoorDir || join(dirname(auditFile || '.'), 'frontdoor')
  const journalFile = frontdoorJournal || join(dirname(auditFile || '.'), 'frontdoor_calls.jsonl')
  function readAudit() {
    try { const value = JSON.parse(readFileSync(auditFile, 'utf8')); return value && typeof value === 'object' ? value : { version: 1, sessions: {} } } catch { return { version: 1, sessions: {} } }
  }
  function saveAudit(st) {
    if (!auditFile || !st || st.turnSerial < 1) return
    try {
      mkdirSync(dirname(auditFile), { recursive: true })
      const audit = readAudit(); if (!audit.sessions || typeof audit.sessions !== 'object') audit.sessions = {}
      audit.updatedAt = new Date().toISOString()
      audit.sessions[st.sessionId] = { ...gateSummary(st), updatedAt: audit.updatedAt }
      const tmp = auditFile + '.tmp'
      writeFileSync(tmp, JSON.stringify(audit, null, 2) + '\n', 'utf8')
      renameSync(tmp, auditFile)
    } catch (err) { logger?.warn?.('[dsh-lean-workbench] delegation audit write failed: %s', String(err?.message ?? err)) }
  }
  function syncCliWorkers(st) {
    if (!st?.started) { seenWorkerCalls = Math.max(seenWorkerCalls, countDoubaoWorkerCalls(workerLogFile)); return }
    const now = countDoubaoWorkerCalls(workerLogFile)
    const delta = Math.max(0, now - seenWorkerCalls)
    seenWorkerCalls = Math.max(seenWorkerCalls, now)
    for (let i = 0; i < delta; i++) {
      const res = observeGateEvent(st, { type: 'tool/call', data: { name: 'doubao_free_cli' } })
      if (res.remind) st.pendingReminder = gateReminder(st)
    }
    if (delta > 0) {
      // A real free CLI call landed after a pending reminder was queued: do not deliver a stale accusation.
      delete st.pendingReminder
      saveAudit(st)
    }
  }
  function appendFrontdoorJournal(row) {
    try { mkdirSync(dirname(journalFile), { recursive: true }); appendFileSync(journalFile, JSON.stringify(row) + '\n', 'utf8') } catch (err) { logger?.warn?.('[dsh-lean-workbench] frontdoor journal write failed: %s', String(err?.message ?? err)) }
  }
  function onSessionEvent(session, event) {
    try {
      const sid = sessionIdOf(session) || sessionIdOf(event?.data)
      if (!sid || !event || typeof event !== 'object') return
      let st = gates.get(sid); if (!st) { st = createGate(sid); gates.set(sid, st) }
      const type = String(event.type ?? '')
      if (type === 'user/message') {
        if (event.data?.source?.kind !== 'user' || st.started !== true) return
        const raw = userMessageText(event.data)
        if (!raw.trim()) return
        // The pre-step may already have claimed this message directly from payload.messages and completed its call.
        if (st.frontdoor && st.frontdoor.turnSerial === st.turnSerial) return
        st.frontdoor = { turnSerial: st.turnSerial, seq: Number.isFinite(Number(event.seq)) ? Number(event.seq) : 0, state: shouldAutoRoute(raw) ? 'pending' : 'skip-trivial', text: raw, promptChars: raw.length }
        return
      }
      let normalized = null
      if (type === 'tool/call' || type === 'tool/ptc-dispatch-start') {
        const toolName = event.data?.name
        // SDK calls inside run_code emit tool/ptc-dispatch-start for their real names. Count productive free-worker calls there, not nested read/bash helpers.
        if (type === 'tool/ptc-dispatch-start') { if (isFreeWorkerTool(toolName)) normalized = { type: 'tool/call', data: { name: toolName } } }
        else normalized = event
      } else if (type === 'turn/start' || type === 'turn/end') normalized = event
      if (!normalized) return
      if (st.started && normalized.type === 'tool/call') syncCliWorkers(st)
      const result = observeGateEvent(st, normalized)
      if (normalized.type === 'turn/start') { st.frontdoor = null; st.tier = null }
      if (!result.changed && !result.finalize) return
      if (result.remind && st.tier !== 'T3') {
        st.pendingReminder = gateReminder(st)
        logger?.info?.('[dsh-lean-workbench] free-worker-first reminder session=%s turn=%d manual=%d', sid, st.turnSerial, st.manualCalls)
      }
      if (type === 'turn/end' && st.turnSerial > 0) {
        saveAudit(st)
        if (result.finalize && st.freeCalls === 0 && st.manualCalls >= 2) logger?.warn?.('[dsh-lean-workbench] turn ended without observed free Doubao work session=%s turn=%d manual=%d', sid, st.turnSerial, st.manualCalls)
      }
    } catch (err) { logger?.warn?.('[dsh-lean-workbench] delegation observer failed: %s', String(err?.message ?? err)) }
  }
  async function performFrontdoor(st, pending, payload) {
    pending.state = 'running'
    let raw
    const callStarted = Date.now()
    try { raw = await frontdoorCall(pending.text, { timeoutMs: frontdoorTimeoutMs, signal: payload?.signal, sessionId: st.sessionId, turnSerial: st.turnSerial }) } catch (err) { raw = { ok: false, error: String(err?.message ?? err) } }
    if (!raw || typeof raw !== 'object') raw = { ok: false, error: '调用器没有返回结果' }
    const ms = Number.isFinite(Number(raw.ms)) ? Number(raw.ms) : (Date.now() - callStarted)
    const text = typeof raw.text === 'string' ? raw.text.trim() : ''
    if (raw.handledByMain === true && raw.tier === 'T3') {
      const reason = String(raw.reason || '任务需要本地工具或多步工程执行')
      delete st.pendingReminder
      st.tier = 'T3'
      st.frontdoor = { ...pending, state: 'main-direct', tier: 'T3', provider: 'main', ms, reason, route: raw.route || 'T3:main-direct' }
      appendFrontdoorJournal({ at: new Date().toISOString(), sessionId: st.sessionId, turnSerial: st.turnSerial, seq: pending.seq || 0, status: 'main-direct', tier: 'T3', provider: 'main', ms, promptChars: pending.promptChars, responseChars: 0, reason })
      saveAudit(st)
      logger?.info?.('[dsh-lean-workbench] tier T3 direct main session=%s turn=%d', st.sessionId, st.turnSerial)
      return makeNotice(['【模型路由｜T3 主模型直接经办】自动分诊：' + reason + '。本轮不先消耗免费文字额度；请按用户原话直接用工具完成并验证。','（这是零模型分类结果；若实际只是普通文字问答，请修正路由经验，不要扩大手工处理范围。）'].join('\n'), '模型路由 T3：主模型直接经办', 'model-router-t3')
    }
    if (raw.ok === true && text) {
      const provider = raw.provider === 'deepseek-web' ? 'deepseek-web' : (raw.provider === 'doubao-desktop' ? 'doubao-desktop' : 'doubao')
      const tier = raw.tier || (provider === 'deepseek-web' ? 'T1' : (provider === 'doubao-desktop' ? 'T2D' : 'T2'))
      const modelName = String(raw.model || (provider === 'deepseek-web' ? 'deepseek-web' : (provider === 'doubao-desktop' ? 'doubao-desktop-work' : 'doubao-auto')))
      const toolName = provider === 'deepseek-web' ? 'deepseek_web_frontdoor' : (provider === 'doubao-desktop' ? 'doubao_desktop_frontdoor' : 'doubao_frontdoor')
      const who = provider === 'deepseek-web' ? 'DeepSeek网页版' : (provider === 'doubao-desktop' ? '桌面豆包本地代理' : '豆包')
      const href = String(raw.href || raw.url || '')
      let artifact = ''
      try {
        mkdirSync(frontdoorDirectory, { recursive: true })
        artifact = join(frontdoorDirectory, st.sessionId.replace(/[^a-zA-Z0-9_-]/g, '_') + '-t' + st.turnSerial + '-s' + (pending.seq || 0) + '.md')
        writeFileSync(artifact, ['# ' + who + '先行承办原文', '', '- 时间: ' + new Date().toISOString(), '- 会话: ' + st.sessionId, '- 轮次: ' + st.turnSerial, '- 路由: ' + String(raw.route || tier + ':' + provider), '- 模型: ' + modelName, '- 耗时ms: ' + ms, ...(raw.conversationId ? ['- 网页对话: ' + raw.conversationId, '- 网页对话续接: ' + (raw.reused === true ? '复用已有对话' : '新建对话')] : []), ...(raw.recovered ? ['- 网页对话恢复: 原已存对话失效，已新建并更新映射'] : []), ...(raw.fallbackReason ? ['- 前一通道失败原因: ' + raw.fallbackReason] : []), '', text, ''].join('\n'), 'utf8')
      } catch (err) { logger?.warn?.('[dsh-lean-workbench] frontdoor artifact write failed: %s', String(err?.message ?? err)) }
      observeGateEvent(st, { type: 'tool/call', data: { name: toolName } })
      delete st.pendingReminder
      st.tier = tier
      st.frontdoor = { ...pending, state: 'done', ms, chars: text.length, out: artifact, model: modelName, provider, tier, route: raw.route || tier + ':' + provider, ...(href ? { href } : {}), ...(raw.timer ? { timer: raw.timer } : {}), ...(raw.conversationId ? { conversationId: raw.conversationId, reused: raw.reused === true } : {}), ...(raw.recovered ? { recovered: true } : {}) }
      appendFrontdoorJournal({ at: new Date().toISOString(), sessionId: st.sessionId, turnSerial: st.turnSerial, seq: pending.seq || 0, status: 'ok', tier, provider, route: raw.route || tier + ':' + provider, ms, promptChars: pending.promptChars, responseChars: text.length, out: artifact, model: modelName, ...(href ? { href } : {}), ...(raw.timer ? { timer: raw.timer } : {}), ...(raw.escalatedFrom ? { escalatedFrom: raw.escalatedFrom, fallbackReason: raw.fallbackReason } : {}), ...(provider === 'deepseek-web' && raw.conversationId ? { conversationId: raw.conversationId, reused: raw.reused === true } : {}), ...(provider === 'deepseek-web' && raw.recovered ? { recovered: true } : {}) })
      saveAudit(st)
      logger?.info?.('[dsh-lean-workbench] auto frontdoor %s %s ok session=%s turn=%d ms=%d chars=%d route=%s', tier, provider, st.sessionId, st.turnSerial, ms, text.length, raw.route || '')
      return makeNotice(packFrontdoorResult({ ok: true, text, ms, artifact: artifact || '(原文暂存失败，见本次注入正文)', provider, tier, fallbackNeedsLogin: raw.fallbackNeedsLogin === true }), (provider === 'deepseek-web' ? 'DeepSeek网页版 T1 文字层结果（自动路由，待主模型验收）' : (provider === 'doubao-desktop' ? '桌面豆包 T2D 本机承办回传（主模型须核验实际改动和测试）' : '免费豆包先行承办结果（自动路由，待主模型验收）')), provider === 'deepseek-web' ? 'deepseek-web-frontdoor' : (provider === 'doubao-desktop' ? 'doubao-desktop-frontdoor' : 'doubao-frontdoor'))
    }
    const provider = raw.provider === 'deepseek-web' ? 'deepseek-web' : (raw.provider === 'doubao-desktop' ? 'doubao-desktop' : 'doubao')
    const tier = raw.tier || (provider === 'deepseek-web' ? 'T1' : (provider === 'doubao-desktop' ? 'T2D' : 'T2'))
    let error = String(raw.error || '免费模型返回空内容')
    const needsLogin = raw.needsLogin === true || looksLikeLoginFailure(error)
    if (provider === 'doubao-desktop') { if (raw.busy) error += '（桌面正忙）'; if (raw.needsHuman) error += '（等待用户授权/确认，桌面任务可能仍在运行）'; if (raw.stillRunning) error += '（桌面任务可能仍在运行，不要并发改同一文件）' }
    error = error.slice(0, 600); const unsafeRunning = provider === 'doubao-desktop' && !!(raw.needsHuman || raw.stillRunning || raw.busy)
    if (unsafeRunning) st.tier = 'T3'
    st.frontdoor = { ...pending, state: 'error', ms, error, provider, tier, route: raw.route || tier + ':failed', stillRunning: unsafeRunning }
    appendFrontdoorJournal({ at: new Date().toISOString(), sessionId: st.sessionId, turnSerial: st.turnSerial, seq: pending.seq || 0, status: 'error', tier, provider, route: raw.route || '', ms, promptChars: pending.promptChars, responseChars: 0, error })
    logger?.warn?.('[dsh-lean-workbench] auto frontdoor failed session=%s turn=%d tier=%s reason=%s', st.sessionId, st.turnSerial, tier, error)
    if (needsLogin) logger?.info?.('[dsh-lean-workbench] frontdoor needs user login provider=%s session=%s', provider, st.sessionId)
    return makeNotice(packFrontdoorResult({ ok: false, error, ms, provider, tier, needsLogin }), needsLogin ? '需要用户本人登录：自动启动/连接已完成，等待登录后重试' : '免费模型先行失败：效果不佳信号，请主模型按升级规则处理', provider === 'deepseek-web' ? 'deepseek-web-frontdoor-failed' : (provider === 'doubao-desktop' ? 'doubao-desktop-frontdoor-failed' : 'doubao-frontdoor-failed'))
  }
  async function onPreStep(payload, next) {
    // IMPORTANT: on the first claimed step, the user message may not yet have reached the session/event observer. Read the claimed payload directly.
    let st; let sid = ''; const outgoing = []
    try {
      if (!payload?.signal?.aborted) {
        sid = sessionIdOf(payload?.agent?.session) || (typeof payload?.agent?.id === 'string' ? payload.agent.id : '')
        st = gates.get(sid)
        if (st?.started) {
          const claimedText = rawUserTextFromPayload(payload?.messages)
          if (claimedText && (!st.frontdoor || st.frontdoor.turnSerial !== st.turnSerial)) st.frontdoor = { turnSerial: st.turnSerial, seq: 0, state: shouldAutoRoute(claimedText) ? 'pending' : 'skip-trivial', text: claimedText, promptChars: claimedText.length }
          syncCliWorkers(st)
          const pending = st.frontdoor
          if (pending && pending.state === 'pending' && pending.turnSerial === st.turnSerial) {
            const notice = await performFrontdoor(st, pending, payload)
            if (notice) outgoing.push(notice)
          }
        }
      }
    } catch (err) { logger?.warn?.('[dsh-lean-workbench] pre-next frontdoor failed: %s', String(err?.message ?? err)) }
    // Only AFTER the free result (or explicit failure envelope) is ready do we let the paid model enter its first inference.
    const decision = await next()
    try {
      if (!decision || decision.kind !== 'enter' || payload?.signal?.aborted) return decision
      if (!st) { sid = sid || sessionIdOf(payload?.agent?.session) || (typeof payload?.agent?.id === 'string' ? payload.agent.id : ''); st = gates.get(sid) }
      if (st?.started) {
        syncCliWorkers(st)
        if (typeof st.pendingReminder === 'string') {
          outgoing.push(makeNotice(st.pendingReminder, '免费豆包分工提醒（本地守卫，仅在无免费产出时触发）', 'free-worker-gate'))
          delete st.pendingReminder
          logger?.info?.('[dsh-lean-workbench] injected reminder session=%s turn=%d manual=%d', sid, st.turnSerial, st.manualCalls)
        }
      }
      if (!outgoing.length) return decision
      return { ...decision, messages: [...(Array.isArray(decision.messages) ? decision.messages : []), ...outgoing] }
    } catch (err) { logger?.warn?.('[dsh-lean-workbench] post-next injection hook failed: %s', String(err?.message ?? err)); return decision }
  }
  return { gates, onSessionEvent, onPreStep, syncCliWorkers, saveAudit, _readAudit: readAudit, get seenWorkerCalls() { return seenWorkerCalls } }
}
function makeNotice(text, summary, prefix = 'free-worker-gate') {
  return { id: prefix + '-' + randomUUID(), role: 'user', content: [{ type: 'text', text }], source: { kind: 'dsh-lean-workbench', form: 'notice', summary } }
}
function rawUserTextFromPayload(messages) {
  if (!Array.isArray(messages)) return ''
  for (const m of messages) { if (m && m.source?.kind === 'user') { const t = userMessageText(m); if (t.trim()) return t } }
  return ''
}
function userMessageText(data) {
  const content = data?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter((part) => part && typeof part === 'object' && (part.type === 'text' || part.type === 'input_text') && typeof part.text === 'string').map((part) => part.text).join('\n')
}
/** Spawn the standalone logged-in DeepSeek web CDP worker. No cookie is read by this host process. */
export function callDeepseekWebCli(text, { nodePath, scriptPath, timeoutMs = 150000, signal, conversationKey = '' } = {}) {
  return new Promise((resolve) => {
    const started = Date.now()
    if (!nodePath || !existsSync(nodePath)) { resolve({ ok: false, error: '找不到可用于 DeepSeek 网页工作线程的 Node', ms: 0, provider: 'deepseek-web', tier: 'T1' }); return }
    if (!scriptPath || !existsSync(scriptPath)) { resolve({ ok: false, error: '找不到 workbench/tools/deepseek_web.mjs', ms: 0, provider: 'deepseek-web', tier: 'T1' }); return }
    let out = ''; let err = ''; let settled = false
    // The stable host conversation id travels only in this child's environment, never on a shell command line or in prompts.
    const env = { ...process.env, PYTHONIOENCODING: 'utf-8' }
    if (conversationKey) env.DS_WEB_CONVERSATION_KEY = String(conversationKey); else delete env.DS_WEB_CONVERSATION_KEY
    const child = spawn(nodePath, [scriptPath, '--timeout-ms', String(Math.max(1000, Number(timeoutMs) || 150000))], { cwd: dirname(dirname(scriptPath)), env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    const finish = (r) => { if (settled) return; settled = true; clearTimeout(timer); try { signal?.removeEventListener?.('abort', onAbort) } catch {} resolve({ provider: 'deepseek-web', tier: 'T1', ms: Date.now() - started, ...r }) }
    const onAbort = () => { try { child.kill() } catch {} ; finish({ ok: false, error: '主流程已中止' }) }
    // Cold-starting the dedicated Edge window is infrastructure time, separate from the answer budget.
    const timer = setTimeout(() => { try { child.kill() } catch {} ; finish({ ok: false, error: 'DeepSeek 网页工作线程超时' }) }, Math.max(1000, Number(timeoutMs) || 150000) + 40000)
    if (signal?.aborted) { onAbort(); return } try { signal?.addEventListener?.('abort', onAbort, { once: true }) } catch {}
    child.on('error', (e) => finish({ ok: false, error: '无法启动 DeepSeek 网页工作线程: ' + String(e?.message || e) }))
    child.stdout.on('data', (chunk) => { out += chunk.toString('utf8'); if (out.length > 4000000) { try { child.kill() } catch {}; finish({ ok: false, error: 'DeepSeek 网页返回超出范围' }) } })
    child.stderr.on('data', (chunk) => { err += chunk.toString('utf8'); if (err.length > 100000) err = err.slice(-50000) })
    child.on('close', (code) => { try { const lines = out.trim().split(/\r?\n/).filter(Boolean); const data = JSON.parse(lines[lines.length - 1] || '{}'); const login = { needsLogin: data.needsLogin === true, autoStarted: data.autoStarted === true }; const context = { ...(data.conversationId ? { conversationId: data.conversationId } : {}), ...(typeof data.reused === 'boolean' ? { reused: data.reused } : {}), ...(data.recovered ? { recovered: true } : {}), ...(data.href || data.url ? { href: data.href || data.url, url: data.url || data.href } : {}) }; if (data.ok === true && typeof data.text === 'string' && data.text.trim()) finish({ ...login, ...context, ok: true, text: data.text.trim(), ms: Number(data.ms) || Date.now() - started, model: 'deepseek-web', answerBlocks: data.answerBlocks, exitCode: code }); else finish({ ...login, ...context, ok: false, error: String(data.error || ('DeepSeek 网页工作线程异常退出 code=' + code + ' ' + err.slice(-180))).slice(0, 600), exitCode: code }) } catch (e) { finish({ ok: false, error: 'DeepSeek 网页工作线程无 JSON 结果: ' + String(e?.message || e).slice(0, 180) + ' ' + err.slice(-180), exitCode: code }) } })
    try { child.stdin.end(String(text || '')) } catch (e) { finish({ ok: false, error: String(e?.message || e) }) }
  })
}
/** Spawn the authorized bridge to the Doubao Work desktop app (auto-starting it on demand). It never reads credentials or approves prompts. */
export function callDoubaoDesktopCli(text, { nodePath, scriptPath, timeoutMs = 300000, signal, exePath = '', autoStart = true, restartExisting, startTimeoutMs } = {}) {
  return new Promise((resolve) => {
    const started = Date.now()
    if (!nodePath || !existsSync(nodePath)) { resolve({ ok: false, error: '找不到可用于豆包桌面工作线程的 Node', ms: 0, provider: 'doubao-desktop', tier: 'T2D' }); return }
    if (!scriptPath || !existsSync(scriptPath)) { resolve({ ok: false, error: '找不到 workbench/tools/doubao_desktop.mjs', ms: 0, provider: 'doubao-desktop', tier: 'T2D' }); return }
    let out = ''; let err = ''; let settled = false
    const env = { ...process.env, PYTHONIOENCODING: 'utf-8' }; if (exePath) env.DOUBAO_EXE = String(exePath); if (autoStart === false) env.DOUBAO_AUTO_START = '0'; if (restartExisting === true) env.DOUBAO_RESTART_EXISTING = '1'; else if (restartExisting === false) delete env.DOUBAO_RESTART_EXISTING; if (startTimeoutMs) env.DOUBAO_START_TIMEOUT_MS = String(startTimeoutMs)
    const child = spawn(nodePath, [scriptPath, '--timeout-ms', String(Math.max(15000, Number(timeoutMs) || 300000))], { cwd: dirname(dirname(scriptPath)), env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    const finish = (r) => { if (settled) return; settled = true; clearTimeout(timer); try { signal?.removeEventListener?.('abort', onAbort) } catch {} resolve({ provider: 'doubao-desktop', tier: 'T2D', ms: Date.now() - started, ...r }) }
    const onAbort = () => { try { child.kill() } catch {} ; finish({ ok: false, error: '主流程已中止；桌面任务可能仍在运行，不要并发修改', stillRunning: true }) }
    // DOUBAO_START_TIMEOUT_MS (45s default) plus CDP page hydration is before the task clock; never kill the bridge during a cold launch.
    const timer = setTimeout(() => { try { child.kill() } catch {} ; finish({ ok: false, error: '等待桌面豆包桥超时；桌面任务可能仍在运行，不要并发修改同一文件', stillRunning: true }) }, Math.max(15000, Number(timeoutMs) || 300000) + 80000)
    if (signal?.aborted) { onAbort(); return } try { signal?.addEventListener?.('abort', onAbort, { once: true }) } catch {}
    child.on('error', (e) => finish({ ok: false, error: '无法启动桌面豆包桥: ' + String(e?.message || e) }))
    child.stdout.on('data', (chunk) => { out += chunk.toString('utf8'); if (out.length > 4000000) { try { child.kill() } catch {}; finish({ ok: false, error: '桌面豆包回传超出范围', stillRunning: true }) } })
    child.stderr.on('data', (chunk) => { err += chunk.toString('utf8'); if (err.length > 100000) err = err.slice(-50000) })
    child.on('close', (code) => { try { const lines = out.trim().split(/\r?\n/).filter(Boolean); const data = JSON.parse(lines[lines.length - 1] || '{}'); if (data.ok === true && typeof data.text === 'string' && data.text.trim()) finish({ ...data, ok: true, text: data.text.trim(), ms: Number(data.ms) || Date.now() - started, model: data.model || 'doubao-desktop-work' }); else finish({ ...data, ok: false, error: String(data.error || ('桌面豆包桥异常退出 code=' + code + ' ' + err.slice(-180))).slice(0, 500), exitCode: code }) } catch (e) { finish({ ok: false, error: '桌面豆包桥无 JSON 结果: ' + String(e?.message || e).slice(0, 160) + ' ' + err.slice(-180), exitCode: code }) } })
    try { child.stdin.end(String(text || '')) } catch (e) { finish({ ok: false, error: String(e?.message || e), stillRunning: true }) }
  })
}
export function nodeExecutableCandidates({ config = {}, dshData, execPath = process.execPath, platform = process.platform } = {}) {
  const explicit = config.nodePath || process.env.WB_NODE_PATH
  const candidates = []
  if (explicit) candidates.push(explicit)
  const nodeBin = join('bin', platform === 'win32' ? 'node.exe' : 'node')
  for (const base of [dshData, config.dshHome, process.env.DSH_HOME, process.env.WB_DSH_DATA_DIR, join(homedir(), '.dsh', 'data')].filter(Boolean)) {
    try { for (const id of readdirSync(join(base, 'dsh-runtimes'))) candidates.push(join(base, 'dsh-runtimes', id, 'dependencies', 'node', nodeBin)) } catch {}
  }
  // DSH Desktop bundles its own Node runtime beside the app exe. This path does
  // not depend on DSH_HOME being inherited from the root launcher.
  if (execPath) candidates.push(join(dirname(execPath), 'resources', 'runtime', 'primary-runtime', 'dependencies', 'node', nodeBin))
  if (/node/i.test(execPath || '')) candidates.push(execPath)
  return [...new Set(candidates)]
}
/** Resolve the bundled Node used by T1/T2D workers, falling back to Desktop's own runtime. */
export function findNodeExecutable(config, dshData) {
  return nodeExecutableCandidates({ config, dshData }).find((x) => existsSync(x)) || ''
}
function countDoubaoWorkerCalls(path) {
  if (!path) return 0
  try { let n = 0; for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) { if (!line.trim()) continue; try { const row = JSON.parse(line); if ((row.provider === 'doubao-free' || row.provider === 'deepseek-web' || row.provider === 'doubao-desktop') && row.status === 'ok' && !row.error) n++ } catch {} } return n } catch { return 0 }
}

export function apply(ctx, rawConfig = {}) {
  const config = rawConfig && typeof rawConfig === 'object' ? rawConfig : {}
  const port = Number(config.port || process.env.WB_CONTROL_PORT || 8788)
  const home = config.home || process.env.LEAN_WORKBENCH_HOME || join(homedir(), '.dsh-lean-workbench')
  const dshData = config.dshHome || process.env.DSH_HOME || process.env.WB_DSH_DATA_DIR || join(homedir(), '.dsh', 'data')
  // The host process cwd is not necessarily the user's workspace; production profile supplies workspaceRoot.
  const workspaceRoot = config.workspaceRoot || process.env.WB_WORKSPACE_ROOT || ''
  const workbenchRoot = workspaceRoot || process.cwd()
  let disposed = false
  let controlCenter = null
  async function boot() {
    if (disposed || await healthy(port)) return
    const candidates = [config.runtimeDir, process.env.WB_RUNTIME_DIR, join(home, 'app', 'runtime'), join(PLUGIN_ROOT, 'runtime')].filter(Boolean)
    const runtimeDir = candidates.find((dir) => existsSync(join(dir, 'control_center.py')))
    if (!runtimeDir) return
    const python = pickPython(config, home, dshData)
    const env = controlCenterEnvironment({ baseEnv: process.env, dshData, python, workspaceRoot })
    controlCenter = createControlCenterService({ runtimeDir, python, port, env, home, logger: ctx?.logger ?? console })
    await controlCenter.start()
  }
  const stopWatching = () => { disposed = true; controlCenter?.stop(); controlCenter = null }
  if (typeof ctx?.effect === 'function') ctx.effect(() => { void boot(); return stopWatching }, 'dsh-lean-workbench: local server')
  else void boot()
  const runtimeDir = join(workbenchRoot, 'workbench', 'data', 'runtime')
  const defaultAudit = existsSync(join(workbenchRoot, 'workbench', 'data')) ? join(runtimeDir, 'delegation_audit.json') : join(home, 'delegation_audit.json')
  const auditFile = config.delegationAuditFile || process.env.WB_DELEGATION_AUDIT || defaultAudit
  const workerLogFile = config.workerLogFile || process.env.WB_WORKER_CALLS_LOG || join(runtimeDir, 'worker_calls.jsonl')
  const frontdoorTimeoutMs = Number(config.frontdoorTimeoutMs) || 150000
  const desktopTimeoutMs = Math.max(15000, Number(config.desktopTimeoutMs) || 300000)
  const nodeForWeb = findNodeExecutable(config, dshData)
  const deepseekScript = config.deepseekWebScript || join(workbenchRoot, 'workbench', 'tools', 'deepseek_web.mjs')
  const doubaoDesktopScript = config.doubaoDesktopScript || join(workbenchRoot, 'workbench', 'tools', 'doubao_desktop.mjs')
  // Restarting an ordinary running Doubao is destructive to open drafts. Only an explicit per-installation opt-in enables it; omitted leaves env DOUBAO_RESTART_EXISTING for advanced users.
  const desktopCall = config.desktopWorker === false ? undefined : (t, o) => callDoubaoDesktopCli(t, { nodePath: nodeForWeb, scriptPath: doubaoDesktopScript, timeoutMs: o?.timeoutMs ?? desktopTimeoutMs, signal: o?.signal, exePath: config.doubaoExePath || config.doubaoDesktopExe || '', autoStart: config.doubaoAutoStart !== false, restartExisting: config.doubaoRestartExisting, startTimeoutMs: config.doubaoStartTimeoutMs })
  const tieredFrontdoor = config.frontdoorCall || ((text, options = {}) => routeFreeWork(text, { doubaoCall: callDoubaoFrontdoor, deepseekCall: (t, o) => callDeepseekWebCli(t, { nodePath: nodeForWeb, scriptPath: deepseekScript, timeoutMs: o?.timeoutMs ?? frontdoorTimeoutMs, signal: o?.signal, conversationKey: o?.sessionId || '' }), desktopCall, workspaceRoot, desktopTimeoutMs, timeoutMs: options.timeoutMs ?? frontdoorTimeoutMs, signal: options.signal, sessionId: options.sessionId || '', logger: ctx?.logger ?? console }))
  const observer = createDelegationObserver({ ctx, auditFile, workerLogFile, logger: ctx?.logger ?? console, frontdoorCall: tieredFrontdoor, frontdoorTimeoutMs })
  try { mkdirSync(dirname(auditFile), { recursive: true }); appendFileSync(join(dirname(auditFile), 'delegation_gate_activations.jsonl'), JSON.stringify({ at: new Date().toISOString(), version: '0.7.5', pid: process.pid, autoFrontdoor: true, tiers: ['T1:deepseek-web', 'T2:doubao', 'T2D:doubao-desktop', 'T3:main'], codeDrafts: 'T2-doubao', desktopAgentAutoRouted: config.desktopWorker !== false, desktopAutoStart: config.doubaoAutoStart !== false, desktopTimeoutMs }) + '\n', 'utf8') } catch {}
  if (typeof ctx?.on === 'function' && typeof ctx?.effect === 'function') {
    ctx.effect(() => ctx.on('session/event', observer.onSessionEvent), 'dsh-lean-workbench: free-Doubao-first telemetry')
    ctx.effect(() => ctx.on('agent/pre-step', observer.onPreStep), 'dsh-lean-workbench: free-Doubao-first reminder')
    ctx.logger?.info?.('[dsh-lean-workbench] free-Doubao-first gate active audit=%s workerLog=%s', auditFile, workerLogFile)
  }
  return observer
}
