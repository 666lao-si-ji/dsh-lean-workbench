/** Host half: keep the local Lean Workbench running and enforce free-Doubao-first division of labour. */
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import http from 'node:http'
import { createGate, gateReminder, gateSummary, isFreeWorkerTool, observeGateEvent } from './delegation_gate.js'
import { callDoubaoFrontdoor, packFrontdoorResult, shouldAutoRoute } from './frontdoor.js'

export const name = 'dsh-lean-workbench'
export const version = '0.4.2'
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
export function createDelegationObserver({ ctx, auditFile, workerLogFile, logger = ctx?.logger, frontdoorCall = callDoubaoFrontdoor, frontdoorDir, frontdoorJournal, frontdoorTimeoutMs = 90000 } = {}) {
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
      if (normalized.type === 'turn/start') st.frontdoor = null
      if (!result.changed && !result.finalize) return
      if (result.remind) {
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
    try { raw = await frontdoorCall(pending.text, { timeoutMs: frontdoorTimeoutMs, signal: payload?.signal }) } catch (err) { raw = { ok: false, error: String(err?.message ?? err) } }
    if (!raw || typeof raw !== 'object') raw = { ok: false, error: '调用器没有返回结果' }
    const ms = Number.isFinite(Number(raw.ms)) ? Number(raw.ms) : (Date.now() - callStarted)
    const text = typeof raw.text === 'string' ? raw.text.trim() : ''
    if (raw.ok === true && text) {
      let artifact = ''
      try {
        mkdirSync(frontdoorDirectory, { recursive: true })
        artifact = join(frontdoorDirectory, st.sessionId.replace(/[^a-zA-Z0-9_-]/g, '_') + '-t' + st.turnSerial + '-s' + (pending.seq || 0) + '.md')
        writeFileSync(artifact, ['# 免费豆包先行承办原文', '', '- 时间: ' + new Date().toISOString(), '- 会话: ' + st.sessionId, '- 轮次: ' + st.turnSerial, '- 模型: ' + String(raw.model || 'doubao-auto'), '- 耗时ms: ' + ms, '', text, ''].join('\n'), 'utf8')
      } catch (err) { logger?.warn?.('[dsh-lean-workbench] frontdoor artifact write failed: %s', String(err?.message ?? err)) }
      observeGateEvent(st, { type: 'tool/call', data: { name: 'doubao_frontdoor' } })
      delete st.pendingReminder
      st.frontdoor = { ...pending, state: 'done', ms, chars: text.length, out: artifact, model: raw.model || 'doubao-auto' }
      appendFrontdoorJournal({ at: new Date().toISOString(), sessionId: st.sessionId, turnSerial: st.turnSerial, seq: pending.seq || 0, status: 'ok', ms, promptChars: pending.promptChars, responseChars: text.length, out: artifact, model: raw.model || 'doubao-auto' })
      saveAudit(st)
      logger?.info?.('[dsh-lean-workbench] auto frontdoor free Doubao ok session=%s turn=%d ms=%d chars=%d', st.sessionId, st.turnSerial, ms, text.length)
      return makeNotice(packFrontdoorResult({ ok: true, text, ms, artifact: artifact || '(原文暂存失败，见本次注入正文)' }), '免费豆包先行承办结果（自动派单，待主模型验收）', 'doubao-frontdoor')
    }
    const error = String(raw.error || '豆包返回空内容').slice(0, 300)
    st.frontdoor = { ...pending, state: 'error', ms, error }
    appendFrontdoorJournal({ at: new Date().toISOString(), sessionId: st.sessionId, turnSerial: st.turnSerial, seq: pending.seq || 0, status: 'error', ms, promptChars: pending.promptChars, responseChars: 0, error })
    logger?.warn?.('[dsh-lean-workbench] auto frontdoor free Doubao failed session=%s turn=%d reason=%s', st.sessionId, st.turnSerial, error)
    return makeNotice(packFrontdoorResult({ ok: false, error, ms }), '免费豆包先行失败：效果不佳信号，请主模型按降级规则处理', 'doubao-frontdoor-failed')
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
function countDoubaoWorkerCalls(path) {
  if (!path) return 0
  try { let n = 0; for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) { if (!line.trim()) continue; try { const row = JSON.parse(line); if (row.provider === 'doubao-free' && row.status === 'ok' && !row.error) n++ } catch {} } return n } catch { return 0 }
}

export function apply(ctx, rawConfig = {}) {
  const config = rawConfig && typeof rawConfig === 'object' ? rawConfig : {}
  const port = Number(config.port || process.env.WB_CONTROL_PORT || 8788)
  const home = config.home || process.env.LEAN_WORKBENCH_HOME || join(homedir(), '.dsh-lean-workbench')
  const dshData = config.dshHome || process.env.DSH_HOME || process.env.WB_DSH_DATA_DIR || join(homedir(), '.dsh', 'data')
  let disposed = false
  async function boot() {
    if (await healthy(port)) return
    const candidates = [config.runtimeDir, process.env.WB_RUNTIME_DIR, join(home, 'app', 'runtime'), join(PLUGIN_ROOT, 'runtime')].filter(Boolean)
    const runtimeDir = candidates.find((dir) => existsSync(join(dir, 'control_center.py')))
    if (!runtimeDir) return
    const python = pickPython(config, home, dshData)
    const env = { ...process.env, DSH_HOME: dshData, WB_VAULT_PYTHON: python, PYTHONIOENCODING: 'utf-8' }
    const child = spawn(python, [join(runtimeDir, 'control_center.py'), '--serve', '--port', String(port)], { cwd: runtimeDir, env, detached: true, windowsHide: true, stdio: 'ignore' })
    child.on('error', () => {})
    child.unref()
    for (let i = 0; i < 20 && !disposed; i++) { await sleep(250); if (await healthy(port)) return }
  }
  const stopWatching = () => { disposed = true }
  if (typeof ctx?.effect === 'function') ctx.effect(() => { void boot(); return stopWatching }, 'dsh-lean-workbench: local server')
  else void boot()
  // The host process cwd is not necessarily the user's workspace; production profile supplies workspaceRoot.
  const workspaceRoot = config.workspaceRoot || process.env.WB_WORKSPACE_ROOT || ''
  const workbenchRoot = workspaceRoot || process.cwd()
  const runtimeDir = join(workbenchRoot, 'workbench', 'data', 'runtime')
  const defaultAudit = existsSync(join(workbenchRoot, 'workbench', 'data')) ? join(runtimeDir, 'delegation_audit.json') : join(home, 'delegation_audit.json')
  const auditFile = config.delegationAuditFile || process.env.WB_DELEGATION_AUDIT || defaultAudit
  const workerLogFile = config.workerLogFile || process.env.WB_WORKER_CALLS_LOG || join(runtimeDir, 'worker_calls.jsonl')
  const observer = createDelegationObserver({ ctx, auditFile, workerLogFile, logger: ctx?.logger ?? console, frontdoorCall: config.frontdoorCall || callDoubaoFrontdoor, frontdoorTimeoutMs: Number(config.frontdoorTimeoutMs) || 90000 })
  try { mkdirSync(dirname(auditFile), { recursive: true }); appendFileSync(join(dirname(auditFile), 'delegation_gate_activations.jsonl'), JSON.stringify({ at: new Date().toISOString(), version: '0.4.2', pid: process.pid, autoFrontdoor: true }) + '\n', 'utf8') } catch {}
  if (typeof ctx?.on === 'function' && typeof ctx?.effect === 'function') {
    ctx.effect(() => ctx.on('session/event', observer.onSessionEvent), 'dsh-lean-workbench: free-Doubao-first telemetry')
    ctx.effect(() => ctx.on('agent/pre-step', observer.onPreStep), 'dsh-lean-workbench: free-Doubao-first reminder')
    ctx.logger?.info?.('[dsh-lean-workbench] free-Doubao-first gate active audit=%s workerLog=%s', auditFile, workerLogFile)
  }
  return observer
}
