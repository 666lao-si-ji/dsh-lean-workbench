import { desktopDelegationEligibility, buildDesktopBrief } from './desktop_delegation.mjs'
/** Deterministic zero-token triage: plain text → DeepSeek web; plans and code drafts → Doubao; eligible local coding work → signed-in Doubao Work desktop agent; high-risk or unverified local work → paid main. */
export const TIER_WORKERS = Object.freeze({ T1: 'deepseek-web', T2: 'doubao', T2D: 'doubao-desktop', T3: 'main' })
const RULES = [
  { tier: 'T3', worker: 'main', reason: '要接入或改造软硬件/工程系统，唤醒付费主模型', re: /((网页版|插件|接口|模型|软件|工具|机器人|系统|服务|api|工作台).{0,10}(接入|集成|部署|安装|配置|搭建|开发|实现)|(接入|集成|部署|安装|配置|搭建|开发|改造).{0,10}(网页版|插件|接口|模型|软件|工具|机器人|系统|服务|api|工作台))/i },
  { tier: 'T3', worker: 'main', reason: '需要本机文件、软件、执行或工程集成，唤醒付费主模型', re: /(打开|操作|控制|点击|操控).{0,14}(电脑|桌面|软件|浏览器|网页|应用|autocad|cad|excel|word|微信|qq|cad)/i },
  { tier: 'T3', worker: 'main', reason: '需要读取或修改本地文件/可视化材料，唤醒付费主模型', re: /(读取|查看|分析|修改|编辑|生成|创建|转换|提取|处理|扫描|整理|打开|接入).{0,14}(本地|d盘|c盘|磁盘|文件夹|目录|文件|pdf|excel|word|ppt|csv|截图|图片|照片|日志|数据库|网页版|接口|系统)/i },
  { tier: 'T3', worker: 'main', reason: '需要在本机运行、修改或验证真实代码/环境，唤醒付费主模型', re: /(运行|执行|调试|测试|修复|排查|定位|编译|部署|安装|打包|构建|接入|集成|重构|迁移).{0,14}(代码|程序|脚本|项目|插件|软件|系统|接口|模型|网页版|api|错误|bug|环境|数据库|服务|报错|异常)/i },
  { tier: 'T3', worker: 'main', reason: '需要落地当前仓库或完整工程/应用，交付责任超出单段代码草稿，唤醒付费主模型', re: /(在当前|当前|这个|我的|我们的|本地|现有).{0,8}(项目|仓库|工程|代码库|工作台|插件|软件|脚本|程序)|(写|编写|改|修改|实现|开发|重构|做|制作|搭建).{0,14}(项目|网站|网页|app|应用|游戏|小程序|插件|机器人|软件|系统)|(完整|整个|多文件|跨文件|上线|生产级).{0,8}(项目|工程|应用|软件|系统|代码|重构)/i },
  { tier: 'T3', worker: 'main', reason: '涉及本机运行环境、外部抓取或专门工具，需要主模型验收落地', re: /(traceback\s*\(most recent call last\)|异常栈|命令行|终端|powershell|git\b|爬取|自动化|批量处理|ocr|识别图片|看图|截图|文件路径|注册表|进程|环境变量|pip\s+install|npm\s+install)/i },
  { tier: 'T3', worker: 'main', reason: '涉及文档/CAD/表格等专门格式或实时外部信息，需要本机工具，唤醒主模型', re: /(\b(pdf|dwg|dxf|cad|autocad|excel|word|ppt|csv|ocr)\b|(查|查询|搜索|搜一下|查找).{0,8}(天气|新闻|实时|最新|股票|航班|价格|汇率)|联网|上网查|打开网站)/i },
  { tier: 'T3', worker: 'main', reason: '涉及本机配置、源码或文件路径的读取/核对，必须由有本地工具的主模型处理', re: /(读取|查看|核对|检查|审计|列出|修改|编辑|写入|保存|删除|排查|调试|运行).{0,26}(配置|设置|参数|环境|工人|目录|路径|文件|源码|代码|数据库|日志|json|markdown)|(?:[a-z]:[\\/]|(?:^|[\s`])(?:workbench|\.tools|\.dsh|src|tools|plugins|data)[\\/][\w.-]+|\b[\w-]+\.(?:json|jsonl|md|mjs|jsx?|tsx?|py|ya?ml|toml|ini|log|bat|ps1|sh)\b)/i },
  { tier: 'T1', worker: 'deepseek-web', reason: '明确的文字加工/短文生成，交给 DeepSeek 网页版', re: /(翻译|译为|英译|中译|润色|改写|重写|校对|纠错|改得|改为.{0,8}语气|换成.{0,8}说法|概括|摘要|总结|提炼|缩写|扩写|起标题|取标题|祝福|问候|道歉|感谢信|请假条|邮件|朋友圈|标语|短句|接龙|回复.{0,8}(邮件|消息)|分析.{0,10}(语气|情感|修辞|含义|句意)|解释.{0,8}(词|成语|概念|这句话|现象))/i },
  { tier: 'T2', worker: 'doubao', reason: '需要多步推理、方案设计、代码草稿或长文生成，交给豆包', re: /(设计|规划|策划|方案|计划|策略|架构|算法|代码|编程|程序|脚本|函数|接口|数据库|正则|表达式|证明|推理|推导|求解|数学题|物理题|化学题|计算过程|分析报告|数据分析|深度分析|对比分析|报告|论文|综述|研究|头脑风暴|创意|故事|剧本|小说|文章|作文|演讲稿|写一份|写一个|写一篇|制定|如何实现|怎么实现|原理|机制)/i },
  { tier: 'T2', worker: 'doubao', reason: '可由豆包先写、解释或审查代码草稿/单测，主模型再验收和执行', re: /(写|编写|实现|生成|补全|优化|重构|解释|分析|审查|review|给|用).{0,24}(python|javascript|typescript|java|golang|rust|php|sql|html|css|react|vue|bash|powershell|正则|表达式|代码|函数|方法|类|脚本|程序|算法|查询|单元测试|测试用例|爬虫)|(python|javascript|typescript|java|golang|rust|php|sql|pytest|pandas|numpy|react|vue).{0,16}(怎么|如何|为什么|实现|写|报错|错误|区别|用法)/i },
]
/** Pure text rules only, no model calls and no hidden thinking cost. */
export function classifyTaskTier(raw) {
  const text = String(raw || '').trim()
  for (const rule of RULES) if (rule.re.test(text)) return { tier: rule.tier, worker: rule.worker, reason: rule.reason }
  const compact = text.replace(/\s/gu, '')
  if ([...compact].length > 180) return { tier: 'T2', worker: 'doubao', reason: '较长开放式文本，需要较多组织推理，交给豆包' }
  return { tier: 'T1', worker: 'deepseek-web', reason: '普通文字问答/短内容，交给 DeepSeek 网页版' }
}

/** Run the free tier first. Only infrastructure failure at T1 falls through to Doubao; content quality stays a main-model acceptance decision. */
export async function routeFreeWork(text, { doubaoCall, deepseekCall, desktopCall, workspaceRoot = 'D:/Download/DSH Workench', desktopTimeoutMs = 300000, timeoutMs = 150000, signal, sessionId = '', logger } = {}) {
  const desktop = desktopDelegationEligibility(text, { workspaceRoot })
  if (desktop.eligible && typeof desktopCall === 'function') {
    let r
    try { r = await desktopCall(buildDesktopBrief(text, { workspaceRoot }), { timeoutMs: desktopTimeoutMs, signal }) } catch (err) { r = { ok: false, error: String(err?.message || err) } }
    if (r?.ok === true && String(r.text || '').trim()) return { ...r, ok: true, text: String(r.text).trim(), tier: 'T2D', provider: 'doubao-desktop', model: r.model || 'doubao-desktop-work', route: 'T2D:doubao-desktop', reason: desktop.reason }
    return { ok: false, tier: 'T2D', provider: 'doubao-desktop', model: 'doubao-desktop-work', route: 'T2D:FAILED', error: '桌面豆包未交付可用于验收的结果：' + String(r?.error || '返回空内容').slice(0, 420), ms: Number(r?.ms) || 0, busy: !!r?.busy, needsHuman: !!r?.needsHuman, stillRunning: !!r?.stillRunning, needsLogin: !!r?.needsLogin, autoStarted: !!r?.autoStarted, partial: String(r?.partial || '').slice(0, 2000), reason: desktop.reason }
  }
  const decision = classifyTaskTier(text)
  if (decision.tier === 'T3') return { ok: true, handledByMain: true, tier: 'T3', provider: 'main', model: 'paid-main', text: '', ms: 0, route: 'T3:main-direct', reason: decision.reason }
  if (decision.tier === 'T1') {
    let d1
    try { if (typeof deepseekCall !== 'function') throw Error('DeepSeek 网页调用器未配置'); d1 = await deepseekCall(text, { timeoutMs, signal, ...(sessionId ? { sessionId } : {}) }) } catch (err) { d1 = { ok: false, error: String(err?.message || err) } }
    if (d1?.ok === true && String(d1.text || '').trim()) return { ...d1, ok: true, text: String(d1.text).trim(), tier: 'T1', provider: 'deepseek-web', model: d1.model || 'deepseek-web', route: 'T1:deepseek-web', reason: decision.reason }
    const fail1 = String(d1?.error || '返回空内容'); logger?.warn?.('[lean-router] T1 DeepSeek web unavailable, escalating once to Doubao: %s', fail1)
    let d2
    try { if (typeof doubaoCall !== 'function') throw Error('豆包调用器未配置'); d2 = await doubaoCall(text, { timeoutMs, signal }) } catch (err) { d2 = { ok: false, error: String(err?.message || err) } }
    if (d2?.ok === true && String(d2.text || '').trim()) return { ...d2, ok: true, text: String(d2.text).trim(), tier: 'T2', provider: 'doubao', model: d2.model || 'doubao-auto', route: 'T1_FAILED→T2:doubao', escalatedFrom: 'T1', reason: decision.reason, fallbackReason: fail1, fallbackNeedsLogin: !!d1?.needsLogin }
    return { ok: false, tier: 'T2', provider: 'doubao', model: 'doubao-auto', route: 'T1_FAILED→T2_FAILED', error: 'DeepSeek网页版不可用：' + fail1 + '；升级豆包也失败：' + String(d2?.error || '返回空内容'), ms: Number(d1?.ms || 0) + Number(d2?.ms || 0), needsLogin: !!d1?.needsLogin || !!d2?.needsLogin }
  }
  let d
  try { if (typeof doubaoCall !== 'function') throw Error('豆包调用器未配置'); d = await doubaoCall(text, { timeoutMs, signal }) } catch (err) { d = { ok: false, error: String(err?.message || err) } }
  if (d?.ok === true && String(d.text || '').trim()) return { ...d, ok: true, text: String(d.text).trim(), tier: 'T2', provider: 'doubao', model: d.model || 'doubao-auto', route: 'T2:doubao', reason: decision.reason }
  return { ok: false, tier: 'T2', provider: 'doubao', model: 'doubao-auto', route: 'T2_FAILED', error: String(d?.error || '返回空内容'), ms: Number(d?.ms || 0), needsLogin: !!d?.needsLogin }
}
