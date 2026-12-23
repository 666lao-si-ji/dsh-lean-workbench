/** Native better-sidebar tab. No footer actions, overlays or host-specific imports. */
window.__ModuleLoader__.load({
  id: 'dsh-lean-workbench',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const CONSOLE_URL = 'http://127.0.0.1:8788/?native=1&betterSidebar=1'
    function WorkbenchIcon({ size = 18 }) {
      return h('span', { 'aria-hidden': 'true', style: { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: size, height: size, borderRadius: Math.round(size * 0.27), background: 'linear-gradient(135deg,#1d5fa8,#39a7df)', color: '#fff', fontWeight: 800, fontSize: Math.round(size * 0.68), lineHeight: 1 } }, '¥')
    }
    function WorkbenchTab() {
      return h('div', { className: 'lw-surface', style: { width: '100%', height: '100%', minHeight: '70vh', background: '#08111c' } }, h('iframe', { className: 'lw-frame', src: CONSOLE_URL, title: '省钱工作台 · 本地控制台', style: { display: 'block', width: '100%', height: '100%', minHeight: '70vh', border: 0, background: '#08111c' } }))
    }
    return {
      inject: ['betterSidebar'],
      apply(ctx) {
        ctx.effect(() => ctx.betterSidebar.registerTab({ id: 'lean-workbench:workbench', title: () => '省钱工作台', description: () => '模型与工具、场景、经验账本、本地上下文保险库、运行体检', icon: (size) => h(WorkbenchIcon, { size }), order: 20, single: true, component: () => h(WorkbenchTab) }), 'dsh-lean-workbench: better-sidebar tab')
      },
    }
  },
})
