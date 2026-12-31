/** Automatic free-Doubao front door. No main-model reasoning is needed to form the brief: raw user text + a fixed host template. */
export const FRONTDOOR_URL = 'http://127.0.0.1:8793/v1/chat/completions'
export const FRONTDOOR_MODEL = 'doubao-auto'
export const DEFAULT_TIMEOUT_MS = 90000

/** Only empty and purely social pings are exempt; anything that can be a task goes to Doubao first. */
export function shouldAutoRoute(text) {
  if (typeof text !== 'string') return false
  const compact = text.replace(/[\s\p{P}\p{S}]/gu, '')
  if (!compact) return false
  return !/^(?:你好|您好|嗨|哈喽|在吗|在不在|谢谢|感谢|好的|好滴|好|嗯|收到|继续|测试|test|hi|hello|hey|ok|okay)[啊呀呢哦吧啦了你您]*$/iu.test(compact)
}

export const FRONTDOOR_SYSTEM = [
  '你是这个对话的免费先行承办模型（豆包）。请自己独立思考和拆解，不要把规划工作返还给付费主模型。',
  '直接针对用户原始需求产出你能给出的最佳实质结果：方案、分析、报告初稿或可运行代码/补丁。能直接回答就回答，不要反问；只有确实缺少关键信息才提出最少必要问题。',
  '你不能调用本地工具或写文件，绝不谎称已运行、已测试、已保存或已修改；把需要主模型落地执行的步骤写清楚。',
  '第一行必须严格输出机器可读交接标签：[豆包交接] status=DONE 或 NEED_CAPABILITY 或 BLOCKED; tool_calls=0; need=无 或 缺少的能力/信息。不能调用工具就如实标 NEED_CAPABILITY，不得把建议写成已执行。',
  '不要堆砌客套或复述提示。标签后先给成果，最后用“验收要点”列出最多5条可检查标准。',
].join('\n')

/** Recognize authentication failures from local relays without turning arbitrary errors into login prompts. */
export function looksLikeLoginFailure(error) {
  return /需要登录|请先登录|未登录|尚未登录|登录已过期|登录已失效|登录失效|重新登录|重新扫码|扫码登录|验证码登录|not\s+logged\s+in|login\s+required|unauthorized/i.test(String(error || ''))
}
/** Build the entire main-model handoff. The main model only accepts/corrects; it is not asked to redo the plan. */
export function packFrontdoorResult({ ok, text, ms, artifact, error, provider = 'doubao', tier = 'T2', needsLogin = false, fallbackNeedsLogin = false }) {
  if (!ok) {
    const why = String(error || '未知错误').slice(0, 300)
    const who = provider === 'deepseek-web' ? 'DeepSeek网页版' : '豆包'
    if (needsLogin) {
      const label = provider === 'doubao-desktop' ? '豆包桌面客户端' : (provider === 'deepseek-web' ? 'DeepSeek 网页版' : '豆包')
      return ['【需要用户本人登录｜' + label + '｜自动前台已暂停】',label + '已自动启动或已尝试连接，但当前未登录/登录已失效：' + why + '（' + ms + 'ms）。','请现在明确告诉用户：请在弹出的' + (provider === 'deepseek-web' ? '专用 Edge 窗口' : (provider === 'doubao-desktop' ? '豆包桌面窗口' : '豆包登录窗口/客户端')) + '由本人完成扫码、验证码或账号登录；登录后回复“已登录，继续”即可重试。','主模型边界：不要读取、索要、代填密码/验证码/Cookie，不要绕过登录，不要反复重启或重试轰炸，不要声称已经调用成功。完成用户当前其他可独立完成的工作即可；需要等登录的模型调用留待用户确认已登录。'].join('\n')
    }
    if (provider === 'doubao') return '[免费豆包先行失败] 自动前台未取得可用结果（' + why + '，' + ms + 'ms）。这是效果不佳时的降级信号：请先判断能否用一次简短返工或零成本工具补救；不要声称已调用成功。'
    if (provider === 'doubao-desktop') return ['【免费桌面豆包先行失败｜自动前台｜T2D 本地电脑代理】','桌面豆包没有回传可用于验收的最终结果（' + why + '，' + ms + 'ms）。','处理规则：先依据错误判断桌面任务是否正忙、等待用户授权或仍在后台运行。若 may still be running / 等待授权，不要并发修改同一工作区，也不要自行点击授权；需要时简短告知用户。若明确未启动或失败，可由主模型接手未完成部分并如实说明。未交付前不得记为免费成功或宣称任务已完成。'].join('\n')
    return '[免费' + who + '先行失败] 自动前台未取得可用结果（' + why + '，' + ms + 'ms）。这是效果不佳时的降级信号：请按路由规则升级或诊断；不要声称已调用成功。'
  }
  if (provider === 'deepseek-web') return ['【DeepSeek网页版先行结果｜自动前台｜T1 文字层】','主模型无需重新拆解：以下由已登录的 DeepSeek 网页版免费通道在付费主模型首次推理前产出，原文已留存：' + artifact,'只做验收：①满足用户诉求→直接采用、做必要格式/事实小修并交付，不重写拆解；②具体不合格→只诊断缺口，先按相同任务回派或升级豆包一次，仍不合格才自行处理；③DeepSeek网页版是纯文本问答、不能操作你的本地文件，其“已测试/已保存”式自述不算事实。','--- DeepSeek网页版原文开始 ---',text.trim(),'--- DeepSeek网页版原文结束 ---'].join('\n')
  if (provider === 'doubao-desktop') return ['【免费桌面豆包承办结果｜自动前台｜T2D 本地电脑代理】','以下由已登录的豆包工作桌面版在付费主模型首次推理前，通过其“本地电脑”工具实际承办并回传；主模型尚未验收。原始回传已留存：' + artifact,'只做验收，不重新拆解：①逐项对照用户原话，并用本地 T0 工具核对它声称的改动文件/diff、实际命令与测试结果；桌面豆包的自述不是事实，尤其不能只看到“已测试/退出码0”就交付。②若输出完整且实测通过，只做必要小修并交付。③具体缺陷就指出最小修正并回派一次；失败、权限不足、改坏或仍不合格才由主模型修复/接手并留痕。④桌面任务若可能仍在运行，不并发改同一文件；等待或向用户说明。','--- 桌面豆包回传开始 ---',text.trim(),'--- 桌面豆包回传结束 ---'].join('\n')
  return ['【免费豆包先行承办结果｜自动前台】','主模型无需重新拆解：以下由免费豆包在付费主模型首次推理前自主分析并产出，原文已留存：' + artifact,'只做验收：①满足用户诉求→直接机械落地必要格式/本地执行并验收交付，不重写拆解；②具体不合格→只诊断缺口并回派豆包，仍不合格才自行处理；③豆包是纯文本模型，其“已测试/已保存”式自述不算事实。','--- 豆包原文开始 ---',text.trim(),'--- 豆包原文结束 ---'].concat(fallbackNeedsLogin ? ['【附注｜DeepSeek 网页需用户登录】T1 通道当前登录失效或未登录，本轮已由豆包接管；请在方便时告诉用户打开专用 Edge 窗口自行登录，不必打断当前已完成的交付。'] : []).join('\n')
}

/** Deterministic T0 cleanup for the relay's observed repeated-prefix glitch. No extra model thought/token. */
export function normalizeFrontdoorText(raw) {
  let text = String(raw || '').trim()
  const marker = '[豆包交接]'
  if (text.startsWith(marker)) {
    const second = text.indexOf(marker, marker.length)
    if (second > 0) text = text.slice(second).trim()
  }
  return text
}

function extractContent(data) {
  const c = data?.choices?.[0]?.message?.content
  if (typeof c === 'string') return c.trim()
  if (Array.isArray(c)) return c.map((x) => typeof x === 'string' ? x : (x?.text || '')).join('').trim()
  return ''
}

/** Call local already-logged-in Doubao relay directly. Never throws; timeout/errors become explicit failed results. */
export async function callDoubaoFrontdoor(text, { timeoutMs = DEFAULT_TIMEOUT_MS, url = FRONTDOOR_URL, model = FRONTDOOR_MODEL, signal, fetchImpl = globalThis.fetch } = {}) {
  const started = Date.now()
  if (typeof fetchImpl !== 'function') return { ok: false, error: 'Node fetch 不可用', ms: 0 }
  const timeout = AbortSignal.timeout(Math.max(100, Number(timeoutMs) || DEFAULT_TIMEOUT_MS))
  const combined = signal && typeof AbortSignal.any === 'function' ? AbortSignal.any([signal, timeout]) : timeout
  try {
    const response = await fetchImpl(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, signal: combined,
      body: JSON.stringify({ model, stream: false, temperature: 0.25, max_tokens: 2200, messages: [{ role: 'system', content: FRONTDOOR_SYSTEM }, { role: 'user', content: String(text) }] }),
    })
    const raw = await response.text()
    if (!response.ok) { const detail = raw.slice(0, 240); return { ok: false, needsLogin: looksLikeLoginFailure(detail), error: 'HTTP ' + response.status + ': ' + detail, ms: Date.now() - started } }
    let data; try { data = JSON.parse(raw) } catch { return { ok: false, error: '返回不是 JSON', ms: Date.now() - started } }
    const content = normalizeFrontdoorText(extractContent(data))
    if (!content) return { ok: false, error: '豆包返回空内容', ms: Date.now() - started }
    return { ok: true, text: content, ms: Date.now() - started, model: data.model || model }
  } catch (err) {
    const kind = err?.name === 'TimeoutError' ? '超时' : (err?.name === 'AbortError' ? '已中止' : '连接失败')
    return { ok: false, error: kind + ': ' + String(err?.message || err).slice(0, 140), ms: Date.now() - started }
  }
}
