import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { controlCenterEnvironment, nodeExecutableCandidates, version } from '../index.js'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))

test('DSH 0.4 compatibility manifest is internally consistent', () => {
  assert.equal(pkg.name, 'dsh-lean-workbench')
  assert.equal(pkg.version, '0.7.5')
  assert.equal(version, pkg.version)
  assert.equal(pkg.engines.dsh, '>=0.4.0-rc.2 <0.5.0')
  assert.equal(pkg.engines.node, '>=24.22.3')
  assert.equal(pkg.peerDependencies['dsh-better-sidebar'], '>=0.37.0')
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml')
  assert.equal(pkg.dsh.client.platform, 'web')
})

test('bundled Desktop Node is discovered without inherited DSH_HOME', () => {
  const exe = 'D:\\Apps\\DSH\\app\\DeepSeek Harness.exe'
  const candidates = nodeExecutableCandidates({ config: {}, dshData: '', execPath: exe, platform: 'win32' })
  assert.ok(candidates.includes(join(dirname(exe), 'resources', 'runtime', 'primary-runtime', 'dependencies', 'node', 'bin', 'node.exe')))
})

test('explicit nodePath still has priority over discovered runtimes', () => {
  const candidates = nodeExecutableCandidates({ config: { nodePath: 'D:\\custom\\node.exe', dshHome: 'D:\\DSH\\data' }, dshData: 'D:\\DSH\\data', execPath: 'D:\\DSH\\app\\DeepSeek Harness.exe', platform: 'win32' })
  assert.equal(candidates[0], 'D:\\custom\\node.exe')
  assert.ok(candidates.some((p) => p.endsWith(join('dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'node', 'bin', 'node.exe'))))
})

test('installed console is pointed at the real workspace for its data', () => {
  const env = controlCenterEnvironment({ baseEnv: { EXISTING: '1' }, dshData: 'D:\\DSH\\data', python: 'D:\\DSH\\python.exe', workspaceRoot: 'D:\\My Workbench' })
  assert.equal(env.WB_HOME, join('D:\\My Workbench', 'workbench'))
  assert.equal(env.WB_WORKSPACE_ROOT, 'D:\\My Workbench')
  assert.equal(env.DSH_HOME, 'D:\\DSH\\data')
  assert.equal(env.WB_VAULT_PYTHON, 'D:\\DSH\\python.exe')
  // Installed runtime/context_vault.py must not fall back to its node_modules/data/vault or package/.tools.
  assert.equal(env.WB_VAULT_DATA_DIR, join('D:\\My Workbench', 'workbench', 'data', 'vault'))
  assert.equal(env.WB_VAULT_DB, join('D:\\My Workbench', 'workbench', 'data', 'vault', 'context-vault.sqlite3'))
  assert.equal(env.WB_VAULT_DEPS, join('D:\\My Workbench', '.tools', 'vault-deps'))
  assert.equal(env.WB_VAULT_MODELS, join('D:\\My Workbench', '.tools', 'vault-models'))
  assert.equal(env.PYTHONIOENCODING, 'utf-8')
  assert.equal(env.EXISTING, '1')
})
