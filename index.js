/** Host half: make sure the local-only Lean Workbench control center is running. */
import { existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import http from 'node:http'

export const name = 'dsh-lean-workbench'
const PLUGIN_ROOT = dirname(fileURLToPath(import.meta.url))
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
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
  if (typeof ctx?.effect === 'function') ctx.effect(() => { void boot(); return stopWatching }, 'dsh-lean-workbench: local server' )
  else void boot()
}
