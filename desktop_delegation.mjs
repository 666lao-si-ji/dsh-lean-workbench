/** Conservative eligibility for automatically handing a coding task to the signed-in Doubao Work desktop agent.
 * Pure text code Q&A stays on the cheaper/faster T2 text relay. Only locally actionable coding work is eligible.
 * Destructive, credential-related, external side-effect and out-of-workspace tasks are never auto-sent by this rule.
 */
const EXTENSIONS = ['.py','.js','.mjs','.cjs','.ts','.tsx','.json','.md','.txt','.yaml','.yml','.toml','.csv','.xlsx','.html','.css','.sql','.sh','.ps1','.go','.rs','.java']
const CODE_HINTS = ['python','pytest','javascript','typescript','node','powershell','pwsh','脚本','程序','代码','函数','单元测试','项目','仓库','命令行','终端', ...EXTENSIONS]
const LOCAL_HINTS = ['目录','文件夹','工作区','workspace','当前项目','当前目录','这个项目','我的项目','我的脚本','我的代码','我的python','本地电脑','本机','写入文件','保存到','输出到','标准输出','退出码','exit code', ...EXTENSIONS]
const ACTION_RE = /(运行|执行|实跑|跑一遍|跑一下|调试|修复|修正|修好|改正|补全|重构|优化|创建|新建|写入|保存|生成|编写|实现|写一?个|写一?段|写代码|修改|改一下|改好|测试)/
const BLOCKED = ['密钥','密码','口令','凭据','cookie','api key','api_key','apikey','access key','private key','.env','浏览器资料','浏览器配置','登录态','身份证','银行卡','支付','付款','转账','下单','发送邮件','发消息','发帖','上传','删除','删掉','格式化','清空','卸载','关机','重启','注册表','防火墙','管理员权限','sudo','git push','发布到','publish','deploy','curl','wget','invoke-webrequest','下载并运行','重命名','移动到','覆盖原','覆盖文件','系统设置','安装驱动']
export function desktopDelegationEligibility(raw, { workspaceRoot = 'D:/Download/DSH Workench' } = {}) {
  const original = String(raw || '').trim(); if (!original) return { eligible: false, reason: '' }
  const lower = original.toLowerCase()
  // Remove the user's negative constraints (e.g. "不要读取密钥，不要删除其他文件") before screening for positive risky intent.
  const screened = original.replace(/(?:不要|不得|禁止|不能|勿|请勿|别)[^。；\n]{0,48}/g, ' ').toLowerCase()
  if (BLOCKED.some((x) => screened.includes(x))) return { eligible: false, reason: '高风险或凭证/外部副作用相关，保留主模型处理' }
  if (original.includes('../') || original.includes('..\\')) return { eligible: false, reason: '包含上级目录跳转，保留主模型处理' }
  const norm = original.split(String.fromCharCode(92)).join('/').toLowerCase()
  const root = String(workspaceRoot).split(String.fromCharCode(92)).join('/').toLowerCase().replace(/[/]+$/, '')
  for (const m of norm.matchAll(/([a-z]):[/]/g)) { const rest = norm.slice(m.index); if (!rest.startsWith(root)) return { eligible: false, reason: '显式目标不在当前工作台目录内，保留主模型处理' } }
  if (!LOCAL_HINTS.some((x) => lower.includes(x)) && !original.includes('/') && !original.includes(String.fromCharCode(92))) return { eligible: false, reason: '没有本地文件/执行/验证目标，属于纯文字代码草稿' }
  if (!CODE_HINTS.some((x) => lower.includes(x))) return { eligible: false, reason: '缺少代码/工程执行线索' }
  if (!ACTION_RE.test(original)) return { eligible: false, reason: '缺少明确的本地行动要求' }
  return { eligible: true, reason: '可在授权工作台内由桌面豆包实际写码/运行/测试，主模型验收结果' }
}
export function buildDesktopBrief(raw, { workspaceRoot = 'D:/Download/DSH Workench' } = {}) {
  return ['你是省钱工作台自动派单的豆包工作桌面代理。请直接承办下面的用户任务，不是只给建议；具备本地电脑工具。','【用户原话】',String(raw || '').trim(),'【自动派单范围与验收要求】','工作根目录：' + workspaceRoot + '。只在该工作台内操作，不改无关文件，不跳到外部目录。先读必要上下文，保留用户已有改动；实际运行相关测试并如实报告工具、命令、退出码、改动文件和未完成项。','不要读取、打印或外传密钥、密码、令牌、Cookie、登录态或其他敏感数据。不要安装系统软件/驱动，不改系统安全设置，不执行发布、推送、对外发送、付费等外部副作用。若遇到需要用户确认的权限或授权，请立即停止并说明需要的具体权限，不要绕过。'].join('\n')
}
