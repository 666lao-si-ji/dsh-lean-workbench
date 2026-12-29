import test from 'node:test'
import assert from 'node:assert/strict'
import { deepseekBrowserArgs } from '../runtime/tools/deepseek_web.mjs'

test('T1 launches a real non-headless Edge because authenticated headless is CloudFront-blocked', () => {
  const args = deepseekBrowserArgs({ profile: 'D:\\Workbench\\.tools\\deepseek-web-profile', port: 9444 })
  assert.ok(args.includes('--remote-debugging-port=9444'))
  assert.ok(args.includes('--remote-allow-origins=*'))
  assert.ok(args.includes('--user-data-dir=D:\\Workbench\\.tools\\deepseek-web-profile'))
  assert.ok(args.includes('https://chat.deepseek.com/'))
  assert.ok(!args.some((arg) => arg.startsWith('--headless')))
  assert.ok(!args.some((arg) => arg.startsWith('--window-position')))
  assert.ok(!args.includes('--no-startup-window'))
})
