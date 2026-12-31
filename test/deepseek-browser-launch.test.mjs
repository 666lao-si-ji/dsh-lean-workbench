import test from 'node:test'
import assert from 'node:assert/strict'
import { deepseekBrowserArgs, ANSWER_STATE_JS, SEND_CONTROL_JS } from '../runtime/tools/deepseek_web.mjs'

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

test('T1 keeps an occluded dedicated window rendering and never counts chain-of-thought as the answer', () => {
  const args = deepseekBrowserArgs({ profile: 'D:\\Workbench\\.tools\\deepseek-web-profile', port: 9444 })
  for (const flag of ['--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows', '--disable-background-timer-throttling']) {
    assert.ok(args.includes(flag), 'missing ' + flag)
  }
  assert.match(ANSWER_STATE_JS, /\.ds-assistant-message-main-content/)
  assert.match(ANSWER_STATE_JS, /!e\.closest\('\.ds-think-content'\)/)
  assert.doesNotMatch(ANSWER_STATE_JS, /querySelectorAll\('\.ds-markdown'\)\.filter\(vis\)\.map/)
  assert.match(SEND_CONTROL_JS, /bottom-right-control/)
})
