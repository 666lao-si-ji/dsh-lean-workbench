(() => {
  'use strict';
  const TOKEN = document.querySelector('meta[name="wb-token"]').content;
  const viewEl = document.getElementById('view');
  const modalRoot = document.getElementById('modalRoot');
  const toastEl = document.getElementById('toast');
  const state = { data: null, view: 'overview', discovered: null, lastRefresh: null, vault: { query: '', mode: 'hybrid', role: 'user', results: null, meta: null, loading: false, syncing: false, error: '' } };
  const META = {
    overview: ['OVERVIEW', '指挥中心'],
    models: ['MODELS', '模型军团'],
    tools: ['TOOLS', '工具库'],
    vault: ['CONTEXT VAULT', '上下文保险库'],
    memory: ['MEMORY', '场景与经验'],
    system: ['SYSTEM', '运行与暂停']
  };
  const STATUS = {
    verified: ['已验证', 'verified'], ready: ['就绪', 'ready'], active: ['当前', 'active'],
    untested: ['待测试', 'untested'], needs_login: ['待登录', 'needs_login'], disabled: ['已停用', 'disabled'],
    missing: ['不可用', 'missing'], error: ['上次失败', 'error'], degraded: ['降级', 'warn']
  };
  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  }
  function badge(code, label) {
    const pair = STATUS[code] || [code || '未知', 'muted'];
    return '<span class="status ' + pair[1] + '">' + esc(label || pair[0]) + '</span>';
  }
  function fmtTime(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (isNaN(d.getTime())) return String(iso);
    return d.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
  }
  let toastTimer = null;
  function toast(message, isError) {
    toastEl.textContent = message;
    toastEl.className = 'toast show' + (isError ? ' err' : '');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toastEl.className = 'toast'; }, isError ? 7000 : 3200);
  }
  async function api(path, body) {
    const options = { method: body === undefined ? 'GET' : 'POST', headers: { 'X-WB-Token': TOKEN } };
    if (body !== undefined) { options.headers['Content-Type'] = 'application/json'; options.body = JSON.stringify(body); }
    let response;
    try { response = await fetch('/api/' + path, options); } catch (err) { throw new Error('无法连接本机指挥中心，请确认服务仍在运行。'); }
    let data;
    try { data = await response.json(); } catch (err) { throw new Error('服务返回无法解析的响应（HTTP ' + response.status + '）。'); }
    if (!response.ok || !data.ok) throw new Error(data.error || ('请求失败（HTTP ' + response.status + '）'));
    return data;
  }
  function updateChrome() {
    const d = state.data;
    if (!d) return;
    document.querySelectorAll('.nav-item').forEach(btn => btn.classList.toggle('active', btn.dataset.view === state.view));
    document.getElementById('viewEyebrow').textContent = META[state.view][0];
    document.getElementById('viewTitle').textContent = META[state.view][1];
    document.getElementById('navModels').textContent = d.models.length;
    document.getElementById('navTools').textContent = d.tools.length;
    document.getElementById('navVault').textContent = d.vault ? d.vault.docs : '–';
    document.getElementById('lastSync').textContent = '同步于 ' + (state.lastRefresh || new Date()).toLocaleTimeString('zh-CN', { hour12: false });
    const pill = document.getElementById('tokenPill');
    if (pill) { const vault = state.view === 'vault'; pill.textContent = vault ? '本地嵌入推理 · 0 云端 token' : '0 云端模型调用 · 本地只读状态'; pill.title = vault ? '检索由本机 BGE 嵌入模型与 BM25 完成，不请求 DeepSeek、豆包或其他云服务' : '状态只在本机生成，这个页面不会调用云端模型'; }
    document.title = META[state.view][1] + ' · 省钱工作台';
  }
  async function refresh(showError) {
    const btn = document.getElementById('refreshBtn');
    if (btn) { btn.disabled = true; btn.querySelector('.refresh-glyph').classList.add('spin'); }
    try {
      const res = await api('state');
      state.data = res.state; state.lastRefresh = new Date(); updateChrome(); render();
    } catch (err) {
      if (!state.data) viewEl.innerHTML = '<div class="empty"><strong>读取失败</strong><p>' + esc(err.message) + '</p><p>可在工作区重新运行：python workbench/control_center.py --open</p></div>';
      toast(err.message, true);
    } finally { if (btn && document.body.contains(btn)) { btn.disabled = false; btn.querySelector('.refresh-glyph').classList.remove('spin'); } }
  }
  function render() {
    if (!state.data) return;
    const map = { overview: renderOverview, models: renderModels, tools: renderTools, vault: renderVault, memory: renderMemory, system: renderSystem };
    viewEl.innerHTML = (map[state.view] || renderOverview)(state.data);
  }
  function goto(view) { if (!META[view]) return; state.view = view; updateChrome(); render(); window.scrollTo({ top: 0, behavior: 'smooth' }); }

  function miniIcon(kind) {
    if (kind === 'main') return ['◈', 'blue']; if (kind === 'plugin') return ['✦', 'violet']; if (kind === 'local') return ['⬡', '']; if (kind === 'user') return ['＋', 'amber']; if (kind === 'disabled') return ['○', 'gray']; return ['⌘', 'amber'];
  }
  function activityHtml(list) {
    if (!list.length) return '<div class="empty">还没有调用记录。模型草稿和你的工具修改会出现在这里。</div>';
    return '<div class="activity">' + list.map(a => '<div class="act-row"><span class="act-dot ' + (a.ok ? '' : 'bad') + '"></span><div class="act-body"><div class="act-title"><span>' + esc(a.title) + '</span><span>' + esc(fmtTime(a.at)) + '</span></div><div class="act-detail">' + esc(a.detail) + '</div></div></div>').join('') + '</div>';
  }
  function renderOverview(d) {
    const s = d.stats;
    const active = d.scenes.find(x => x.active) || d.scenes[0] || null;
    const userTools = d.tools.filter(t => t.kind !== 'builtin');
    const builtins = d.tools.filter(t => t.kind === 'builtin');
    const models = d.models.slice().sort((a, b) => ({ main: 0, plugin: 1, local: 3, user: 2, remote: 4 }[a.kind] - { main: 0, plugin: 1, local: 3, user: 2, remote: 4 }[b.kind]) || (a.kind === 'local' && a.id.indexOf('sense') >= 0 ? 1 : 0) - (b.kind === 'local' && b.id.indexOf('sense') >= 0 ? 1 : 0)).slice(0, 5);
    const modelRows = models.map(m => {
      const icon = m.kind === 'plugin' ? ['✦', 'violet'] : m.kind === 'main' ? ['◈', 'blue'] : m.kind === 'local' ? ['⬡', ''] : m.kind === 'user' ? ['＋', 'amber'] : ['○', 'gray'];
      const label = m.status === 'verified' && m.kind === 'main' ? '主代理' : (STATUS[m.status] || [m.status])[0];
      return '<div class="mini-row"><div class="mini-icon ' + icon[1] + '">' + icon[0] + '</div><div class="mini-text"><strong>' + esc(m.name) + '</strong><small>' + esc(m.role) + '</small></div>' + badge(m.status, label) + '</div>';
    }).join('');
    const toolList = userTools.concat(builtins.slice(0, 3));
    const toolRows = toolList.slice(0, 5).map(t => {
      const user = t.kind !== 'builtin';
      return '<div class="mini-row"><div class="mini-icon ' + (user ? 'amber' : '') + '">' + (user ? '◈' : '⌘') + '</div><div class="mini-text"><strong>' + esc(t.name) + '</strong><small>' + esc(t.category || '工具') + ' · ' + (user ? '你添加的本机软件' : '内置') + '</small></div>' + badge(t.status) + '</div>';
    }).join('');
    let sceneHtml = '';
    if (active) {
      const memPct = Math.min(100, active.memory_bytes * 100 / 25600);
      const handPct = Math.min(100, active.handoff_bytes * 100 / 4096);
      let preview = active.handoff; if (preview.length > 460) preview = preview.slice(0, 460) + '…';
      sceneHtml = '<div class="panel scene-panel"><div class="scene-top"><div><h3>' + esc(active.title) + '</h3><div class="scene-id">' + esc(active.id) + ' · 当前认领场景</div></div>' + badge('active', '下次从这里接上') + '</div>'
        + '<div class="meter"><div class="meter-head"><span>主记忆</span><span>' + active.memory_bytes + ' / 25,600 字节</span></div><div class="track"><div class="fill" style="width:' + memPct.toFixed(1) + '%"></div></div></div>'
        + '<div class="meter"><div class="meter-head"><span>当前交接</span><span>' + active.handoff_bytes + ' / 4,096 字节</span></div><div class="track"><div class="fill" style="width:' + handPct.toFixed(1) + '%"></div></div></div>'
        + '<div class="handoff-box"><div class="handoff-cap">CURRENT HANDOFF · 只读交接，不重读全文</div><pre>' + esc(preview) + '</pre></div></div>';
    }
    return '<section class="hero-panel"><div class="hero-kicker">LOCAL-FIRST · TOKEN-LEAN · HUMAN IN CONTROL</div><h2>让便宜的活先跑，<br><em>你只为最后的品质买单。</em></h2><p>这里是你的 AI 劳动力总控台。工具、模型、场景、经验全部来自本地落盘文件；页面自身不调用任何模型。给免费工人派草稿，主代理只做验收与最后一公里。</p><div class="hero-tags"><span class="hero-tag">◉ 体检 ' + d.health.passed + ' / ' + d.health.total + ' 通过</span><span class="hero-tag">✦ ' + s.models_verified + ' 个模型/通道可用</span><span class="hero-tag">⌘ ' + s.tools_enabled + ' 个工具就绪</span><span class="hero-tag">▤ ' + s.experiences + ' 条验证经验</span></div></section>'
      + '<div class="stats-grid"><div class="stat-card teal"><div class="stat-label">可用模型与通道</div><div class="stat-value">' + s.models_verified + '<small> / ' + s.models + ' 启用</small></div><div class="stat-hint">主代理、免费本地模型与插件工人</div></div>'
      + '<div class="stat-card blue"><div class="stat-label">工具库 · 可被主代理调用</div><div class="stat-value">' + s.tools_enabled + '<small> 个就绪</small></div><div class="stat-hint">' + s.tools_builtin + ' 内置能力 · ' + s.tools_user + ' 个本机软件</div></div>'
      + '<div class="stat-card violet"><div class="stat-label">已验证经验账本</div><div class="stat-value">' + s.experiences + '<small> 条规则</small></div><div class="stat-hint">只沉淀会再次踩到的坑与复用方法</div></div>'
      + '<div class="stat-card amber"><div class="stat-label">经验被检索复用</div><div class="stat-value">' + s.reuse_hits + '<small> 次命中</small></div><div class="stat-hint">下次开工先取相关规则，不整读账本</div></div></div>'
      + '<div class="two-col"><div><div class="section-head"><h2>模型军团</h2><button class="btn btn-ghost btn-small" data-action="goto" data-view="models">管理全部模型 →</button></div><div class="panel list-panel">' + modelRows + '</div></div>'
      + '<div><div class="section-head"><h2>工具在岗</h2><button class="btn btn-ghost btn-small" data-action="goto" data-view="tools">打开工具库 →</button></div><div class="panel list-panel">' + toolRows + '</div></div></div>'
      + '<div class="section"><div class="section-head"><h2>正在接力的场景</h2><p>每换一次会话，只读身份和当前交接</p></div>' + (sceneHtml || '<div class="empty">还没有场景。</div>') + '</div>'
      + '<div class="section two-col"><div><div class="section-head"><h2>额度之外的省钱办法</h2></div><div class="pause-teaser"><div class="pause-icon">⏸</div><div><h3>' + esc(d.pause.title) + '</h3><p>' + esc(d.pause.summary) + '</p><div style="margin-top:11px"><button class="btn btn-blue btn-small" data-action="goto" data-view="system">看暂停机制与真相 →</button></div></div></div></div>'
      + '<div><div class="section-head"><h2>最近活动</h2></div><div class="panel">' + activityHtml(d.activity.slice(0, 4)) + '</div></div></div></section>';
  }
  function modelCard(m) {
    const glyph = m.kind === 'main' ? '◈' : m.kind === 'plugin' ? '✦' : m.kind === 'local' ? '⬡' : m.kind === 'user' ? '＋' : m.kind === 'remote' ? '☁' : '◎';
    const statusLabel = m.kind === 'main' ? '当前主代理' : m.kind === 'plugin' && m.status === 'verified' ? '文字已实测' : (STATUS[m.status] || [m.status])[0];
    let actions = '';
    if (m.editable) {
      actions = '<div class="card-actions"><button class="btn btn-small btn-primary" data-action="test-model" data-id="' + esc(m.id) + '">⚡ 测试调用</button><button class="btn btn-small btn-ghost" data-action="edit-model" data-id="' + esc(m.id) + '">编辑</button><button class="btn btn-small btn-ghost" data-action="toggle-model" data-id="' + esc(m.id) + '">' + (m.enabled ? '停用' : '启用') + '</button><button class="btn btn-small btn-danger" data-action="delete-model" data-id="' + esc(m.id) + '">移除</button></div>';
    } else if (m.kind === 'plugin') {
      actions = '<div class="card-actions"><a class="btn btn-small btn-blue" href="http://127.0.0.1:8793/ui" target="_blank" rel="noreferrer">打开豆包控制台 ↗</a><button class="btn btn-small btn-ghost" data-action="run-tool" data-id="doubao-desktop">启动桌面版</button></div>';
    }
    const error = m.last_error && m.status === 'error' ? '<div class="info-strip warn" style="margin:0 0 11px;padding:9px 11px">上次失败：' + esc(String(m.last_error).slice(0, 180)) + '</div>' : '';
    const metrics = m.editable ? '<div class="model-foot"><span class="meta-small">' + (m.has_key ? '密钥已用 DPAPI 加密保存，不回显' : '未设置密钥（仅适合本机免密端点）') + '</span><span class="meta-small">今日 ' + m.day_calls + ' / ' + m.daily_limit + ' 次</span></div>' : '';
    const goodCost = m.kind === 'local' || m.kind === 'plugin';
    return '<article class="model-card ' + m.kind + (m.enabled ? '' : ' disabled') + '"><div class="model-head"><div class="model-glyph ' + m.kind + '">' + glyph + '</div><div class="model-title"><h3>' + esc(m.name) + '</h3><div class="model-role">' + esc(m.role) + '</div></div>' + badge(m.status, statusLabel) + '</div>'
      + '<div class="model-model">' + esc(m.provider) + ' / ' + esc(m.model) + '</div><p class="model-detail">' + esc(m.detail) + '</p>' + error
      + '<div class="chips">' + (m.capabilities || []).map(c => '<span class="chip">' + esc(c) + '</span>').join('') + '</div>'
      + '<div class="cost-row ' + (goodCost ? 'good' : '') + '"><b>成本</b><span>' + esc(m.cost) + '</span></div>' + metrics
      + (actions ? '<div class="model-foot">' + actions + '</div>' : '') + '</article>';
  }
  function renderModels(d) {
    const rank = { main: 0, plugin: 1, user: 2, local: 3, remote: 5 };
    const rows = d.models.slice().sort((a, b) => {
      const base = rank[a.kind] - rank[b.kind];
      if (a.kind === 'local' && b.kind === 'local') return (a.id === 'sensevoice-local' ? 1 : 0) - (b.id === 'sensevoice-local' ? 1 : 0);
      return base;
    });
    const db = d.models.find(m => m.kind === 'plugin');
    const notice = db ? (db.verified && db.verified.vision ? '<div class="info-strip"><span>✦</span><div><b>豆包已登录并实测多模态：</b>官方账号「' + esc(d.accounts && d.accounts[0] ? d.accounts[0].label : '省钱工作台') + '」扫码接入；<code>doubao_chat</code> 实返“豆包可用”，<code>doubao_vision</code> 真实识图成功，免费活动额度剩余 400。图片/视频生成已解锁但未实际生成验收。状态来自本轮真实调用。</div></div>' : '<div class="info-strip warn"><span>✦</span><div><b>豆包红点原因：</b>插件官方登录凭据过期；请用抖音扫码登录后解锁识图与额度。</div></div>') : '';
    return '<div class="view-intro"><p>你的 AI 劳动力分层：<b>主代理</b>负责最后验收；<b>本地免费模型</b>负责长转写和低风险草稿；<b>你接入的模型</b>会立刻成为可被 <code>wb.py worker ask --provider &lt;id&gt;</code> 调用的 T1 工人。接入密钥只在本机用 Windows DPAPI 加密，不回显、不进日志。</p><div class="view-actions"><button class="btn btn-primary" data-action="open-add-model">＋ 接入其他模型</button></div></div>'
      + '<div class="info-strip"><span>🛡</span><div><b>验收闸门不会因为接入新模型而放松：</b>外部端点必须先点“测试调用”实际返回正文才算验证通过；草稿只落 outbox，主代理核对后才可以进入最终结果与经验账本。免费或付费、数据会不会被用于训练，由你和端点服务商决定。</div></div>' + notice + '<div class="models-grid">' + rows.map(modelCard).join('') + '</div>';
  }
  function toolCard(t) {
    const user = t.kind !== 'builtin';
    let actions = '';
    if (user) actions = '<div class="card-actions"><button class="btn btn-small btn-primary" data-action="run-tool" data-id="' + esc(t.id) + '">▶ 运行</button><button class="btn btn-small btn-ghost" data-action="edit-tool" data-id="' + esc(t.id) + '">编辑</button><button class="btn btn-small btn-danger" data-action="delete-tool" data-id="' + esc(t.id) + '">移除</button></div>';
    else actions = '<span class="meta-small">受保护的内置能力</span>';
    const path = t.path ? '<div class="tool-path">' + esc(t.path) + '</div>' : '';
    const mode = user ? (t.mode === 'cli' ? '命令行 · 捕获输出' : '打开窗口 · 后台启动') : '';
    return '<article class="tool-card ' + (user ? 'user' : '') + (t.enabled ? '' : ' disabled') + '"><div class="tool-head"><div class="tool-glyph">' + (user ? '◈' : '⌘') + '</div><div><h3>' + esc(t.name) + '</h3><div class="tool-cat">' + esc(t.category || '工具') + (mode ? ' · ' + esc(mode) : '') + '</div></div></div><p class="tool-desc">' + esc(t.description || '尚未填写说明。') + '</p>' + path + '<div class="tool-foot">' + badge(t.status, t.enabled ? undefined : '已停用') + actions + '</div></article>';
  }
  function renderTools(d) {
    const users = d.tools.filter(t => t.kind !== 'builtin');
    const builtins = d.tools.filter(t => t.kind === 'builtin');
    return '<div class="view-intro"><p>这里就是主代理的“手和脚”。内置的 Python / DSH / 本地模型能力始终在岗；你也可以把电脑上任意 <code>.exe</code> 加入工具库。<b>添加后我就能用 <code>python workbench/wb.py tool run &lt;id&gt;</code> 调用它</b>；GUI 软件在后台启动，命令行工具可回传退出码与输出。</p><div class="view-actions"><button class="btn btn-ghost" data-action="scan-apps">◎ 扫描已装软件</button><button class="btn btn-primary" data-action="open-add-tool">＋ 添加本机软件</button></div></div>'
      + '<div class="info-strip"><span>🔐</span><div>工具库只接受你明确添加的 Windows <code>.exe</code> 白名单；不是任意 shell 执行器，也不允许覆盖内置工具。每次添加、修改、运行都会写入本机活动记录。</div></div>'
      + '<div class="section tools-section"><div class="section-head"><h2>你添加的本机软件 <span class="num">' + users.length + '</span></h2><span>随工作区保存 · 主代理可调用</span></div>' + (users.length ? '<div class="tools-grid">' + users.map(toolCard).join('') + '</div>' : '<div class="empty">还没有添加软件。点右上角“＋ 添加本机软件”，或扫描开始菜单。</div>') + '</div>'
      + '<div class="section tools-section"><div class="section-head"><h2>内置能力 <span class="num">' + builtins.length + '</span></h2><span>确定性工具优先，不为重复劳动付模型费</span></div><div class="tools-grid">' + builtins.map(toolCard).join('') + '</div></div>';
  }
  function renderMemory(d) {
    const scenes = d.scenes.map(s => {
      const mem = Math.min(100, s.memory_bytes * 100 / 25600), hand = Math.min(100, s.handoff_bytes * 100 / 4096);
      return '<article class="panel scene-panel"><div class="scene-top"><div><h3>' + esc(s.title) + '</h3><div class="scene-id">' + esc(s.id) + '</div></div>' + (s.active ? badge('active', '当前活动场景') : badge('disabled', '待命')) + '</div>'
        + '<div class="meter"><div class="meter-head"><span>主记忆</span><span>' + s.memory_bytes + ' / 25,600 字节</span></div><div class="track"><div class="fill" style="width:' + mem.toFixed(1) + '%"></div></div></div><div class="meter"><div class="meter-head"><span>当前交接</span><span>' + s.handoff_bytes + ' / 4,096 字节</span></div><div class="track"><div class="fill" style="width:' + hand.toFixed(1) + '%"></div></div></div>'
        + '<div class="handoff-box"><div class="handoff-cap">HANDOFF · 新会话只读这段即可接力</div><pre>' + esc(s.handoff) + '</pre></div></article>';
    }).join('');
    const exps = d.experiences.map(e => '<article class="exp-card"><div class="exp-top"><span class="exp-scope">' + esc(e.id) + ' · ' + esc(e.scope) + '</span><span class="exp-hits">复用 ' + e.hits + ' 次</span></div><h3>' + esc(e.title) + '</h3><p class="exp-rule">' + esc(e.lesson) + '</p>' + (e.when ? '<div class="exp-meta"><b>触发词：</b>' + esc(e.when) + '</div>' : '') + (e.evidence ? '<div class="exp-meta"><b>实测证据：</b>' + esc(e.evidence) + '</div>' : '') + '</article>').join('');
    return '<div class="view-intro"><p>这部分回答“工作台为什么越用越懂你”：<b>场景</b>保存长期项目的身份与交接，<b>经验账本</b>只收经过主代理验收的可复用规则。每次开工先搜经验，完工只把真正省过坑的教训留下来。</p></div><div class="section-head"><h2>项目场景 <span class="num">' + d.scenes.length + '</span></h2><span>主记忆 ≤ 25KB · 当前交接 ≤ 4KB · 超限先归档</span></div><div class="scene-list">' + scenes + '</div>'
      + '<div class="section-head" style="margin-top:29px"><h2>已验证经验 <span class="num">' + d.experiences.length + '</span></h2><span>只收“会再次遇到 + 不看会再踩 + 已验证”</span></div><div class="exp-grid">' + (exps || '<div class="empty">还没有经验。</div>') + '</div>';
  }
  function renderVault(d) {
    const v = d.vault || {};
    const vs = state.vault;
    const modeName = { hybrid: '语义 + 关键词混合', semantic: '只用语义向量', keyword: '只用关键词 BM25' };
    const roleName = { all: '我的原话 + 助手答复', user: '只看我的原话', assistant: '只看助手答复' };
    const samples = ['压缩后怎么找回之前的明确要求', '控制台入口，让我可以直接进入', '豆包免费多模态接入', '对话焚毁插件'];
    const syncLabel = vs.syncing ? '<span class="spin">◌</span> 本地模型编码中…' : '↻ 同步最新日志';
    const freshness = v.needs_sync ? badge('warn', '有新日志待同步') : (v.ready ? badge('ready', '索引已同步') : badge('untested', '等待首次同步'));
    let resultHtml = '';
    if (vs.error) resultHtml += '<div class="info-strip warn vault-error"><span>!</span><div>' + esc(vs.error) + '</div></div>';
    if (vs.loading) {
      resultHtml = '<div class="vault-wait"><div class="loader"></div><div><strong>本地 BGE 正在理解你的问题…</strong><small>只在 127.0.0.1 的 CPU 上计算向量并比对原文；没有请求 DeepSeek、豆包或任何云服务。</small></div></div>';
    } else if (vs.results !== null) {
      const meta = vs.meta || {};
      if (!vs.results.length) {
        resultHtml = '<div class="empty vault-empty"><strong>这次没有找到原文</strong><p>先点右上角“同步最新日志”，或改用“语义 + 关键词混合”、把范围切到“我的原话 + 助手答复”，换几个更具体的词再试。</p></div>';
      } else {
        const cards = vs.results.map(r => {
          const sem = r.semantic == null ? '' : '<span class="evidence-metric">语义相似度 <b>' + Number(r.semantic).toFixed(3) + '</b></span>';
          const kw = r.keyword == null ? '' : '<span class="evidence-metric ' + (r.keyword_hit ? 'hit' : '') + '">关键词匹配 <b>' + Number(r.keyword).toFixed(2) + '</b></span>';
          const more = r.full_text && r.full_text !== r.text ? '<details class="vault-original"><summary>展开这条消息的完整原文（' + r.doc_chars + ' 字符）</summary><pre>' + esc(r.full_text) + '</pre></details>' : '';
          const fragment = r.doc_chars > r.text.length && r.full_text !== r.text ? '<div class="evidence-note">上面是命中最相关的片段；完整原文见下方折叠。</div>' : '';
          return '<article class="evidence-card ' + esc(r.role) + '"><div class="evidence-head"><span class="evidence-role ' + esc(r.role) + '">' + (r.role === 'user' ? '◉ ' : '✦ ') + esc(r.role_label) + '</span><span class="evidence-time">' + esc(fmtTime(r.time_label)) + ' · 原始事件 #' + esc(r.seq) + '</span></div>'
            + '<div class="evidence-meta"><span>▤ ' + esc(r.session_title || r.session_id) + '</span><span>⌂ ' + esc(r.project || '—') + '</span>' + sem + kw + '</div>'
            + '<blockquote class="evidence-quote">' + esc(r.full_text === r.text ? r.full_text : r.text) + '</blockquote>' + fragment + more + '</article>';
        }).join('');
        resultHtml = '<div class="vault-result-head"><div><span class="kicker">RETRIEVED ORIGINALS</span><h3>找到 ' + vs.results.length + ' 条相关原文</h3></div><div class="vault-run-meta"><span>' + esc(modeName[meta.mode] || meta.mode) + '</span><span>' + esc(roleName[meta.role] || meta.role) + '</span><span>本地推理 ' + esc(meta.elapsed_ms) + ' ms</span><span>0 次云端模型调用</span></div></div><div class="evidence-list">' + cards + '</div>';
      }
    } else {
      resultHtml = '<div class="vault-idle"><div class="vault-idle-icon">⌕</div><div><strong>搜一句你记得的话，拿回当时完整的要求。</strong><p>可以直接输入自然语言，比如“压缩后怎么找回之前的明确要求”。先看原文证据，再决定要不要让主代理处理；搜索这个动作本身完全不经过它。</p><div class="vault-samples">' + samples.map(s => '<button type="button" class="vault-sample" data-action="vault-suggest" data-query="' + esc(s) + '">' + esc(s) + ' →</button>').join('') + '</div></div></div>';
    }
    return '<section class="vault-hero"><div class="hero-kicker">LOCAL CONTEXT VAULT · ORIGINALS, NOT GUESSES</div><h2>上下文被压缩，<em>原话不会消失。</em></h2><p>DSH 的原生日志本身是只追加的无损事件流水；压缩改变的是模型当下看到的投影，不会删掉磁盘上的历史。保险库存量读取它，用 <b>本机中文嵌入模型 + BM25</b> 找回你当时的要求和助手当时给出的最终答复。<b>检索不经过主代理，不调用豆包，不花 API token。</b></p>'
      + '<div class="vault-facts"><div><b>' + (v.user_docs || 0) + '</b><small>你的真实要求</small></div><div><b>' + (v.assistant_docs || 0) + '</b><small>助手最终答复</small></div><div><b>' + (v.chunks || 0) + '</b><small>本地向量片段</small></div><div><b>' + (v.sessions || 0) + '</b><small>已覆盖会话</small></div><div class="wide"><b>' + esc(v.model || 'BAAI/bge-small-zh-v1.5') + '</b><small>' + esc(v.dim || 512) + ' 维 · ONNX CPU 本地推理 · ' + esc(v.engine || '') + '</small></div></div></section>'
      + '<div class="info-strip"><span>🛡</span><div><b>不是“让另一个聊天模型凭印象回答”：</b>嵌入模型只负责语义定位，结果逐字来自 DSH 已落盘的原始消息。只索引真正由你输入的原话（source.kind=user）和助手最终答复；系统提醒、压缩摘要、思考过程和工具输出不会混进“你的要求”。完整事件流水始终由 DSH 原日志保存，本工具不改写压缩、不新增每轮系统提示。</div></div>'
      + '<section class="vault-console"><form id="vaultForm" class="vault-form"><div class="vault-query-row"><div class="vault-query-box"><span class="vault-search-glyph">⌕</span><input id="vaultQuery" class="vault-query" autocomplete="off" maxlength="1000" placeholder="我记得之前说过…例如：压缩上下文后怎么找回明确要求？" value="' + esc(vs.query) + '"></div><button type="submit" class="btn btn-primary vault-go" ' + (vs.loading ? 'disabled' : '') + '>' + (vs.loading ? '<span class="spin">◌</span> 本地检索中…' : '⌕ 本地检索原文') + '</button></div><div class="vault-controls"><label>检索方式 <select id="vaultMode"><option value="hybrid" ' + (vs.mode === 'hybrid' ? 'selected' : '') + '>语义 + 关键词混合（推荐）</option><option value="semantic" ' + (vs.mode === 'semantic' ? 'selected' : '') + '>只用语义向量（换种说法也找）</option><option value="keyword" ' + (vs.mode === 'keyword' ? 'selected' : '') + '>只用关键词 BM25（最快、精确词）</option></select></label><label>消息范围 <select id="vaultRole"><option value="user" ' + (vs.role === 'user' ? 'selected' : '') + '>只看我的原话（找明确要求）</option><option value="all" ' + (vs.role === 'all' ? 'selected' : '') + '>我的原话 + 助手答复</option><option value="assistant" ' + (vs.role === 'assistant' ? 'selected' : '') + '>只看助手当时答复</option></select></label><span class="vault-sync-state">' + freshness + '<span class="meta-small">上次同步 ' + esc(fmtTime(v.last_indexed_at) || '尚未') + '</span><button type="button" class="btn btn-ghost btn-small" data-action="vault-sync" ' + (vs.syncing ? 'disabled' : '') + '>' + syncLabel + '</button></span></div></form></section>'
      + '<section class="vault-results">' + resultHtml + '</section>'
      + '<div class="vault-privacy"><span>◉ 100% 本机推理</span><span>▤ 原话逐字回显，不改写</span><span>◈ 不接管压缩、不改 DSH 内部状态</span><span>⚠ 主代理若要读命中来答复你，回复本身仍会消耗当前会话 token</span></div>';
  }
  function renderSystem(d) {
    const p = d.pause;
    const points = p.points.map((x, i) => '<div class="pause-point"><span class="n">' + String(i + 1).padStart(2, '0') + '</span><span>' + esc(x) + '</span></div>').join('');
    const health = d.health.checks.map(c => '<div class="health-item ' + (c.ok ? 'ok' : 'fail') + '"><div class="mark">' + (c.ok ? '✓' : '!') + '</div><div><strong>' + esc(c.name) + '</strong><small>' + esc(c.detail) + '</small></div></div>').join('');
    const plugins = d.plugins.map(x => '<div class="plugin-row ' + (x.name === 'dsh-doubao-signin' ? 'highlight' : '') + '"><div class="plugin-icon">' + (x.name === 'dsh-doubao-signin' ? '✦' : '◈') + '</div><div class="plugin-text"><strong>' + esc(x.title) + '</strong><small>' + esc(x.description) + '</small></div><span class="plugin-ver">v' + esc(x.version) + '</span>' + badge(x.enabled ? 'ready' : 'disabled', x.enabled ? '已启用' : '未启用') + '</div>').join('');
    return '<div class="pause-card"><div class="kicker">SELF-PAUSE · NATIVE DSH · NO DUPLICATE LAYER</div><h2>' + esc(p.title) + '</h2><p>' + esc(p.summary) + '</p><div class="pause-points">' + points + '</div><div class="pause-use"><b>正确用法：</b>' + esc(p.usage) + '</div></div>'
      + '<div class="section"><div class="section-head"><h2>工作台体检 <span class="num">' + d.health.passed + ' / ' + d.health.total + '</span></h2><p>固定检查 · 不调用模型 · 不花 token</p></div><div class="health-grid">' + health + '</div></div>'
      + '<div class="section"><div class="section-head"><h2>DSH 已装社区插件 <span class="num">' + d.plugins.length + '</span></h2><p>来自 desktop profile · 本次新增豆包插件已热加载</p></div><div class="panel plugins-panel">' + plugins + '</div></div>'
      + '<div class="section"><div class="section-head"><h2>最近活动</h2><p>只记调用元数据与你的操作，不存密钥、不存草稿正文</p></div><div class="panel">' + activityHtml(d.activity) + '</div></div>';
  }

  function openModal(title, subtitle, body, wide) {
    modalRoot.innerHTML = '<div class="modal-backdrop"><div class="modal ' + (wide ? 'wide' : '') + '" role="dialog" aria-modal="true"><div class="modal-top"><div><h2>' + esc(title) + '</h2><p>' + esc(subtitle || '') + '</p></div><button type="button" class="close-x" data-action="close-modal" aria-label="关闭">×</button></div>' + body + '</div></div>';
    setTimeout(() => { const first = modalRoot.querySelector('.modal input:not([type=checkbox]),.modal select,.modal textarea'); if (first) first.focus(); }, 30);
  }
  function closeModal() { modalRoot.innerHTML = ''; }
  function showOutput(title, text) {
    openModal(title, '命令已执行；以下是本机返回的输出（最多保留必要尾部）。', '<div class="output-box"><pre>' + esc(text || '（无输出）') + '</pre></div><div class="modal-foot"><button type="button" class="btn btn-primary" data-action="close-modal">知道了</button></div>', true);
  }
  function showModelModal(id) {
    const m = id && state.data ? state.data.models.find(x => x.id === id) : null;
    const edit = !!m;
    const body = '<form id="modelForm" data-mode="' + (edit ? 'edit' : 'add') + '" data-id="' + esc(edit ? m.id : '') + '">'
      + '<div class="field"><label for="mName">显示名称</label><input class="input" id="mName" name="name" maxlength="60" required placeholder="例如：OpenRouter 免费 Qwen / 本机 Ollama" value="' + esc(edit ? m.name : '') + '"></div>'
      + '<div class="field"><label for="mBase">OpenAI 兼容接口地址</label><input class="input" id="mBase" name="base_url" type="url" required placeholder="https://api.example.com/v1 或完整 .../chat/completions 地址" value="' + esc(edit ? m.base_url : '') + '"><small>填到 /v1 也可以，工作台会补全 /chat/completions。需要端点支持 OpenAI Chat Completions 协议。</small></div>'
      + '<div class="form-grid-2"><div class="field"><label for="mModel">模型 ID</label><input class="input" id="mModel" name="model" required placeholder="服务商控制台里的模型标识" value="' + esc(edit ? m.model : '') + '"></div><div class="field"><label for="mTokens">单次输出上限 tokens</label><input class="input" id="mTokens" name="max_tokens" type="number" min="16" max="4000" value="' + esc(edit ? m.max_tokens : 900) + '"></div></div>'
      + '<div class="field"><label for="mKey">API Key ' + (edit ? '（留空表示不改已保存的密钥）' : '（可选）') + '</label><input class="input" id="mKey" name="api_key" type="password" autocomplete="new-password" placeholder="' + (edit && m.has_key ? '已加密保存；输入新值可替换' : '仅本机保存；若端点免密可留空') + '"><small>用 Windows 当前用户 DPAPI 加密存到 credentials.json，页面和 API 永不回显明文。不要使用他人的密钥，不要填账号密码。</small></div>'
      + (edit ? '<label class="checkbox-line"><input type="checkbox" name="enabled" ' + (m.enabled ? 'checked' : '') + '> 启用这个模型工人</label>' + (m.has_key ? '<label class="checkbox-line"><input type="checkbox" name="clear_key"> 清除已保存的密钥</label>' : '') : '')
      + '<div class="modal-foot"><div class="left-note">接入后先点“测试调用”。只有实际返回正文才标为已验证；最终品质仍由主代理验收。</div><button type="button" class="btn btn-ghost" data-action="close-modal">取消</button><button type="submit" class="btn btn-primary">' + (edit ? '保存修改' : '保存并接入') + '</button></div></form>';
    openModal(edit ? '编辑接入的模型' : '接入其他模型', '支持任意 OpenAI Chat Completions 兼容端点，例如免费层网关、本机 Ollama/vLLM 或付费服务。', body);
  }
  function showToolModal(id) {
    const t = id && state.data ? state.data.tools.find(x => x.id === id && x.kind !== 'builtin') : null;
    const edit = !!t;
    const body = '<form id="toolForm" data-mode="' + (edit ? 'edit' : 'add') + '" data-id="' + esc(edit ? t.id : '') + '">'
      + '<div class="field"><label for="tName">工具名称</label><input class="input" id="tName" name="name" maxlength="60" required placeholder="例如：Blender / 7-Zip / 我常用的截图工具" value="' + esc(edit ? t.name : '') + '"></div>'
      + '<div class="field"><label for="tPath">可执行文件绝对路径（.exe）</label><input class="input" id="tPath" name="path" required placeholder="例如 D:\\Apps\\MyTool\\MyTool.exe" value="' + esc(edit ? t.path : '') + '"><small>只允许已存在的 Windows .exe。更省事的方法：关闭这个窗口后点“扫描已装软件”。</small></div>'
      + '<div class="form-grid-2"><div class="field"><label for="tCategory">分类</label><input class="input" id="tCategory" name="category" maxlength="30" placeholder="我的软件" value="' + esc(edit ? t.category : '创作') + '"></div><div class="field"><label for="tMode">运行方式</label><select id="tMode" name="mode"><option value="launch" ' + (!edit || t.mode === 'launch' ? 'selected' : '') + '>打开窗口（后台启动，不阻塞对话）</option><option value="cli" ' + (edit && t.mode === 'cli' ? 'selected' : '') + '>命令行（等它结束并捕获输出）</option></select></div></div>'
      + '<div class="field"><label for="tArgs">默认参数（可选）</label><input class="input" id="tArgs" name="args" maxlength="500" placeholder="一般留空；需要时写固定命令行参数" value="' + esc(edit ? t.args : '') + '"></div>'
      + '<div class="field"><label for="tDesc">给主代理看的用途说明</label><textarea id="tDesc" name="description" maxlength="240" placeholder="何时该用、能完成什么、有哪些限制…">' + esc(edit ? t.description : '') + '</textarea></div>'
      + (edit ? '<label class="checkbox-line"><input type="checkbox" name="enabled" ' + (t.enabled ? 'checked' : '') + '> 启用这个工具</label>' : '')
      + '<div class="modal-foot"><div class="left-note">添加后主代理可执行 wb.py tool run ' + (edit ? esc(t.id) : '&lt;id&gt;') + '。它不会自动获得屏幕、键盘或账号权限；由具体软件自身决定。</div><button type="button" class="btn btn-ghost" data-action="close-modal">取消</button><button type="submit" class="btn btn-primary">' + (edit ? '保存修改' : '加入工具库') + '</button></div></form>';
    openModal(edit ? '编辑本机软件' : '添加本机软件到工具库', '把已安装的软件登记为主代理可调用的工具。只允许 .exe，不允许任意 shell 字符串。', body);
  }
  function renderDiscovered(filter) {
    const box = document.getElementById('discoverList');
    if (!box || !state.discovered) return;
    const q = String(filter || '').trim().toLowerCase();
    const rows = state.discovered.map((app, i) => ({ app, i })).filter(x => !q || x.app.name.toLowerCase().includes(q) || x.app.path.toLowerCase().includes(q));
    box.innerHTML = rows.length ? rows.map(({ app, i }) => '<div class="discover-row"><div class="mini-icon amber">◈</div><div class="grow"><div class="name">' + esc(app.name) + '</div><div class="path">' + esc(app.path) + '</div></div><button type="button" class="btn btn-small ' + (app.added ? 'btn-ghost' : 'btn-primary') + '" data-action="add-discovered" data-index="' + i + '" ' + (app.added ? 'disabled' : '') + '>' + (app.added ? '已加入 ✓' : '＋ 加入') + '</button></div>').join('') : '<div class="empty">没有匹配的已装软件。</div>';
  }
  function showDiscoverModal() {
    const body = '<div class="field"><label for="discoverSearch">搜索本机开始菜单应用</label><input class="input" id="discoverSearch" placeholder="输入名称或路径筛选…" autocomplete="off"></div><div class="discover-list" id="discoverList"></div><div class="modal-foot"><div class="left-note">找到 ' + state.discovered.length + ' 个；已在工具库或系统组件的会自动省略。加入后可随时编辑或移除。</div><button type="button" class="btn btn-primary" data-action="close-modal">完成</button></div>';
    openModal('扫描已安装软件', '从开始菜单快捷方式解析真实 .exe 路径，点“加入”即可登记为工具。', body, true);
    renderDiscovered('');
  }
  async function scanApps(btn) {
    const old = btn.innerHTML; btn.disabled = true; btn.innerHTML = '<span class="spin">◌</span> 正在扫描开始菜单…';
    try {
      const res = await api('apps/discover', {});
      state.discovered = res.apps || [];
      if (!state.discovered.length) toast('没有发现新的可添加软件。你仍可以手动添加 .exe 路径。');
      else showDiscoverModal();
    } catch (err) { toast(err.message, true); }
    finally { if (document.body.contains(btn)) { btn.disabled = false; btn.innerHTML = old; } }
  }
  async function runTool(id, btn) {
    const old = btn.innerHTML; btn.disabled = true; btn.innerHTML = '<span class="spin">◌</span> 调用中…';
    try {
      const res = await api('tools/run', { id });
      const r = res.result;
      await refresh(true);
      if (r.mode === 'launch') toast('已向 ' + r.argv[0] + ' 发送启动请求（PID ' + r.pid + '）。');
      else showOutput('命令执行结果', 'exit code: ' + r.exit_code + '\n\n' + (r.stdout || '') + (r.stderr ? '\n[stderr]\n' + r.stderr : ''));
    } catch (err) { toast(err.message, true); if (document.body.contains(btn)) { btn.disabled = false; btn.innerHTML = old; } }
  }
  async function testModel(id, btn) {
    const old = btn.innerHTML; btn.disabled = true; btn.innerHTML = '<span class="spin">◌</span> 测试中…';
    try {
      const res = await api('models/test', { id });
      const r = res.result;
      if (r.ok) toast('✓ 模型已真实返回：' + r.text + '\n耗时 ' + r.latency_ms + 'ms · 输出 ' + r.chars + ' 字符');
      else toast('测试未通过：' + r.error, true);
      await refresh(true);
    } catch (err) { toast(err.message, true); if (document.body.contains(btn)) { btn.disabled = false; btn.innerHTML = old; } }
  }
  async function submitModelForm(form) {
    const fd = new FormData(form);
    const payload = { name: fd.get('name'), base_url: fd.get('base_url'), model: fd.get('model'), max_tokens: Number(fd.get('max_tokens') || 900) };
    const key = String(fd.get('api_key') || '').trim();
    if (key) payload.api_key = key; else payload.api_key = '';
    const edit = form.dataset.mode === 'edit';
    if (edit) { payload.id = form.dataset.id; payload.enabled = !!form.querySelector('[name=enabled]:checked'); payload.clear_key = !!form.querySelector('[name=clear_key]:checked'); }
    const btn = form.querySelector('button[type=submit]'); const old = btn.textContent; btn.disabled = true; btn.innerHTML = '<span class="busy-dot"></span> 保存中…';
    try {
      await api(edit ? 'models/update' : 'models/add', payload);
      closeModal(); toast(edit ? '模型配置已保存。' : '模型已接入。先点“测试调用”验证它真的能返回内容。'); await refresh(true);
    } catch (err) { toast(err.message, true); btn.disabled = false; btn.textContent = old; }
  }
  async function submitToolForm(form) {
    const fd = new FormData(form);
    const payload = { name: fd.get('name'), path: fd.get('path'), args: fd.get('args') || '', mode: fd.get('mode') || 'launch', category: fd.get('category') || '我的软件', description: fd.get('description') || '' };
    const edit = form.dataset.mode === 'edit';
    if (edit) { payload.id = form.dataset.id; payload.enabled = !!form.querySelector('[name=enabled]:checked'); }
    const btn = form.querySelector('button[type=submit]'); const old = btn.textContent; btn.disabled = true; btn.innerHTML = '<span class="busy-dot"></span> 保存中…';
    try {
      const res = await api(edit ? 'tools/update' : 'tools/add', payload);
      closeModal(); toast((edit ? '工具已更新：' : '已加入工具库：') + res.tool.name + '（' + res.tool.id + '）'); await refresh(true);
    } catch (err) { toast(err.message, true); btn.disabled = false; btn.textContent = old; }
  }

  async function vaultSearch() {
    const vs = state.vault;
    const qEl = document.getElementById('vaultQuery');
    const modeEl = document.getElementById('vaultMode');
    const roleEl = document.getElementById('vaultRole');
    vs.query = qEl ? qEl.value.trim() : vs.query;
    if (modeEl) vs.mode = modeEl.value;
    if (roleEl) vs.role = roleEl.value;
    if (!vs.query) { toast('先输入你想找回的要求、决定或关键词。', true); return; }
    vs.loading = true; vs.error = ''; vs.results = null; vs.meta = null; render();
    try {
      const res = await api('vault/search', { query: vs.query, mode: vs.mode, role: vs.role, limit: 5 });
      vs.results = res.result.results || []; vs.meta = res.result;
      if (!vs.results.length) toast('这次没找到相关原文；可同步最新日志或换一种说法。');
    } catch (err) { vs.error = err.message; vs.results = null; toast(err.message, true); }
    finally { vs.loading = false; if (state.view === 'vault') render(); }
  }
  async function vaultSync() {
    const vs = state.vault;
    if (vs.syncing) return;
    vs.syncing = true; vs.error = ''; render();
    try {
      const res = await api('vault/sync', {});
      vs.syncing = false;
      await refresh(true);
      const r = res.result || {};
      toast('保险库已同步：新增你的原话 ' + (r.new_user_docs || 0) + ' 条、助手答复 ' + (r.new_assistant_docs || 0) + ' 条；本次嵌入 ' + (r.embedded_chunks || 0) + ' 个片段，用时 ' + (r.elapsed_seconds || 0) + ' 秒。');
    } catch (err) { vs.syncing = false; vs.error = err.message; toast(err.message, true); if (state.view === 'vault') render(); }
  }
  document.addEventListener('click', async ev => {
    const el = ev.target.closest('[data-action]');
    if (!el) return;
    const action = el.dataset.action;
    if (action === 'close-modal') { closeModal(); return; }
    if (action === 'goto') { goto(el.dataset.view); return; }
    if (action === 'refresh') { await refresh(false); return; }
    if (action === 'open-add-model') { showModelModal(); return; }
    if (action === 'vault-sync') { await vaultSync(); return; }
    if (action === 'vault-suggest') { state.vault.query = el.dataset.query || ''; state.vault.results = null; render(); await vaultSearch(); return; }
    if (action === 'edit-model') { showModelModal(el.dataset.id); return; }
    if (action === 'test-model') { await testModel(el.dataset.id, el); return; }
    if (action === 'delete-model') {
      const m = state.data.models.find(x => x.id === el.dataset.id); if (!m) return;
      if (!window.confirm('移除模型“' + m.name + '”？\n\n只会从工作台配置和本机加密保险柜删除，不会影响你在服务商处的账号。')) return;
      try { await api('models/remove', { id: m.id }); toast('已移除模型：' + m.name); await refresh(true); } catch (err) { toast(err.message, true); }
      return;
    }
    if (action === 'toggle-model') {
      const m = state.data.models.find(x => x.id === el.dataset.id); if (!m) return;
      try { await api('models/update', { id: m.id, enabled: !m.enabled }); toast((m.enabled ? '已停用：' : '已启用：') + m.name); await refresh(true); } catch (err) { toast(err.message, true); }
      return;
    }
    if (action === 'open-add-tool') { showToolModal(); return; }
    if (action === 'edit-tool') { showToolModal(el.dataset.id); return; }
    if (action === 'scan-apps') { await scanApps(el); return; }
    if (action === 'run-tool') { await runTool(el.dataset.id, el); return; }
    if (action === 'delete-tool') {
      const t = state.data.tools.find(x => x.id === el.dataset.id); if (!t) return;
      if (!window.confirm('从工具库移除“' + t.name + '”？\n\n只删除登记，不卸载或删除该软件本身。')) return;
      try { await api('tools/remove', { id: t.id }); toast('已移除工具：' + t.name); await refresh(true); } catch (err) { toast(err.message, true); }
      return;
    }
    if (action === 'add-discovered') {
      const app = state.discovered && state.discovered[Number(el.dataset.index)]; if (!app || app.added) return;
      const old = el.textContent; el.disabled = true; el.textContent = '加入中…';
      try {
        const res = await api('tools/add', { name: app.name, path: app.path, args: app.args || '', mode: 'launch', category: '已装软件', description: '从本机开始菜单扫描加入的软件；主代理可通过工具库启动。' });
        app.added = true; toast('已加入：' + app.name + '（' + res.tool.id + '）'); renderDiscovered(document.getElementById('discoverSearch').value); await refresh(true);
      } catch (err) { toast(err.message, true); el.disabled = false; el.textContent = old; }
      return;
    }
  });
  document.addEventListener('submit', async ev => {
    if (ev.target.id === 'vaultForm') { ev.preventDefault(); await vaultSearch(); }
    else if (ev.target.id === 'modelForm') { ev.preventDefault(); await submitModelForm(ev.target); }
    else if (ev.target.id === 'toolForm') { ev.preventDefault(); await submitToolForm(ev.target); }
  });
  document.addEventListener('input', ev => { if (ev.target.id === 'discoverSearch') renderDiscovered(ev.target.value); });
  document.addEventListener('keydown', ev => { if (ev.key === 'Escape' && modalRoot.innerHTML) closeModal(); });
  document.addEventListener('click', ev => { if (ev.target.classList && ev.target.classList.contains('modal-backdrop')) closeModal(); });
  const params = new URLSearchParams(window.location.search);
  const initialView = params.get('view');
  if (initialView && META[initialView]) state.view = initialView;
  const deepQuery = state.view === 'vault' ? String(params.get('q') || '').trim().slice(0, 1000) : '';
  if (deepQuery) {
    state.vault.query = deepQuery;
    const deepMode = params.get('mode'), deepRole = params.get('role');
    if (['hybrid', 'semantic', 'keyword'].indexOf(deepMode) >= 0) state.vault.mode = deepMode;
    if (['user', 'assistant', 'all'].indexOf(deepRole) >= 0) state.vault.role = deepRole;
    refresh(true).then(() => vaultSearch());
  } else refresh(true);
})();
