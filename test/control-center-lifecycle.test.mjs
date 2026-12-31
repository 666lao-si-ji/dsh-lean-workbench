import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createControlCenterService } from '../index.js'

function fakeChild(pid = 4242) {
  const child = new EventEmitter()
  child.pid = pid
  child.exitCode = null
  child.unrefCalled = false
  child.killed = false
  child.unref = () => { child.unrefCalled = true }
  child.kill = () => { child.killed = true; child.exitCode = 0; return true }
  return child
}

test('console runs outside the installed package and is stopped on dispose', async () => {
  const home = await mkdtemp(join(tmpdir(), 'lw-console-home-'))
  try {
    const runtimeDir = join(home, 'installed', 'node_modules', 'dsh-lean-workbench', 'runtime')
    const child = fakeChild()
    let launched = null
    const service = createControlCenterService({
      runtimeDir,
      python: 'python.exe',
      port: 18788,
      env: { TEST: '1' },
      home,
      spawnImpl: (...args) => { launched = args; return child },
      checkHealthy: async () => false,
      wait: async () => {},
      attempts: 1,
      logger: { warn() {} },
    })
    await service.start()
    assert.ok(launched, 'spawn should be called when no healthy console exists')
    const [python, args, options] = launched
    assert.equal(python, 'python.exe')
    assert.deepEqual(args, [join(runtimeDir, 'control_center.py'), '--serve', '--port', '18788'])
    assert.equal(options.cwd, join(home, 'run'))
    assert.ok(!options.cwd.startsWith(runtimeDir), 'cwd must be outside the package directory')
    assert.equal(options.detached, false)
    assert.equal(options.env.TEST, '1')
    assert.equal(child.unrefCalled, true)
    assert.equal(service.pid, 4242)
    service.stop()
    assert.equal(child.killed, true)
    assert.equal(service.pid, null)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('a healthy existing console is reused, not duplicated or killed', async () => {
  let spawnCalls = 0
  const service = createControlCenterService({
    runtimeDir: 'unused',
    python: 'python.exe',
    port: 18788,
    env: {},
    home: join(tmpdir(), 'lw-console-not-used'),
    spawnImpl: () => { spawnCalls++; return fakeChild() },
    checkHealthy: async () => true,
    wait: async () => {},
  })
  await service.start()
  assert.equal(spawnCalls, 0)
  service.stop()
  assert.equal(spawnCalls, 0)
})

test('stop during startup prevents later health polling and leaves no live child', async () => {
  const home = await mkdtemp(join(tmpdir(), 'lw-console-stop-'))
  try {
    const child = fakeChild(5151)
    let releaseWait
    let healthyCalls = 0
    const waiting = new Promise((resolve) => { releaseWait = resolve })
    let enteredWait
    const atWait = new Promise((resolve) => { enteredWait = resolve })
    const service = createControlCenterService({
      runtimeDir: '/plugin/runtime',
      python: 'python.exe',
      port: 18788,
      env: {},
      home,
      spawnImpl: () => child,
      checkHealthy: async () => { healthyCalls++; return false },
      wait: async () => { enteredWait(); await waiting },
      logger: { warn() {} },
    })
    const starting = service.start()
    await atWait
    service.stop()
    releaseWait()
    await starting
    assert.equal(healthyCalls, 1, 'only the initial health probe should run before stop')
    assert.equal(child.killed, true)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
