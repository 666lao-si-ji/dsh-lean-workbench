import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import vm from 'node:vm'
test('workbench client is a genuine native better-sidebar tab, not a footer or shell overlay', () => {
  const p = resolve(import.meta.dirname, '..', 'client.js')
  let definition
  vm.runInNewContext(readFileSync(p, 'utf8'), { window: { __ModuleLoader__: { load(d) { definition = d } } } }, { filename: p })
  assert.equal(definition.id, 'dsh-lean-workbench')
  const h = (type, props, ...children) => ({ type, props, children })
  const plugin = definition.factory(() => ({ createElement: h }))
  assert.deepEqual([...plugin.inject], ['betterSidebar'])
  const registered = []
  plugin.apply({ effect(fn) { fn() }, betterSidebar: { registerTab(tab) { registered.push(tab); return () => {} } } })
  assert.equal(registered.length, 1)
  const tab = registered[0]
  assert.equal(tab.id, 'lean-workbench:workbench')
  assert.equal(tab.title(), '省钱工作台')
  assert.equal(tab.single, true)
  const element = tab.component({})
  const tree = element.type(element.props)
  const iframe = tree.children[0]
  assert.equal(iframe.type, 'iframe')
  assert.ok(iframe.props.src.startsWith('http://127.0.0.1:8788/'))
  assert.equal(typeof tab.icon(18), 'object')
  assert.ok(!readFileSync(p, 'utf8').includes('sidebar.footer.action'))
})
