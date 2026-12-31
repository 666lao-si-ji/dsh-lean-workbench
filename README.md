# dsh-lean-workbench v0.7.4

DSH 原生侧栏「省钱工作台」：按任务难度先找免费通道，并保留主模型验收与付费兜底。发布包是框架；账号登录态、个人记忆、运行日志不入库。

> **v0.7.4 · 模型按需自启 + 登录提示 + 安全加固**：T1 在专用 Edge profile 缺失时自动创建并打开登录页；T2D 在豆包未运行时用厂商启动器带 `--remote-debugging-port` 自动启动，复用已有调试实例。未登录时明确返回 `needsLogin` 并请用户本人扫码/验证码登录，不代填、不绕过、不刷重试。为避免打断用户正在使用的豆包，**默认不杀已运行但未开调试端口的客户端**；仅显式配置 `restartExisting:true`（或 `DOUBAO_RESTART_EXISTING=1`）才自动重启，普通新机器可安全带端口冷启动。修复新版豆包工作界面 `停止加载`/`message_loading`/流式正文判定与 Work 入口 hydrate；修复桌面自动派单可被否定句、相似路径前缀、空工作区、UNC/脚本变量、空格混淆、file URI 绕过的安全问题。安装版控制台保险库路径绑定真实工作区；`wb.py` 修复退役经验无法重加、反向 HANDOFF 标记。
>
> **v0.7.3 · 工作区绑定 + 退役 Qwen2.5-0.5B**：插件启动控制台时显式传入 `WB_HOME` / `WB_WORKSPACE_ROOT`，避免从安装包运行的控制台把包目录误当工作区、误报模型缺失。实测本地 Qwen 仅基础算术通过，JSON 约束、待办断句、摘要压缩和代码草稿均出现实质错误，且未接入 v0.7 自动路由；按用户授权移除本地权重与 CPU 运行时（约 593MB），不再默认配置，保留可选的通用本地模型适配代码。
>
> **v0.7.2 · 侧栏恢复与更新修复**：本地控制台改由插件托管并在卸载/重载时终止，工作目录移出插件安装包（`<home>/run`），不再因 Windows 目录占用让 pnpm 重装报 EPERM、丢失入口文件。控制台仍只监听 `127.0.0.1`，健康检查路径不变。
>
> **v0.7.1 · DSH 0.4 适配 + T1 登录态修复**：DeepSeek 登录后的聊天页会对 headless Edge 返回 CloudFront 403；T1 改用同一专用配置的真实非 headless Edge 窗口（已有专用窗口则复用；不要使用 headless Edge 访问已登录聊天页），已验证登录后可在 7.1 秒返回文字。
>
> **v0.7.0 · DSH 0.4 适配**：面向 DeepSeek Harness Desktop `0.4.0-rc.2`（Electron 44.11.5 / 内置 Node 24.22.3）与 `dsh-better-sidebar 0.37.0`；`engines.dsh` 为 `>=0.4.0-rc.2 <0.5.0`。T1/T2D 的 Node 查找新增 DSH Desktop 自带运行时路径，不再依赖必须从根启动器继承 `DSH_HOME`；显式 `nodePath` / `dshHome` 配置继续受支持。

## 路由

| 层级 | 任务 | 先交给谁 | 主模型职责 |
|---|---|---|---|
| T1 | 翻译、润色、改写、摘要、祝福、邮件、普通短答 | 已登录 DeepSeek 网页免费通道 | 验收文字，必要小修 |
| T2 | 策划、设计、方案、长文/故事/推理；函数、独立脚本、SQL、正则、单测草稿、报错解释、审查 | 豆包免费文本中继（纯文本） | 验收/实际运行；失败才回派或接手 |
| **T2D（新）** | 工作台内、明确的本地编码行动，如新建/修改代码并实际运行测试；须命中保守安全规则 | **豆包工作桌面「本地电脑」代理**，真实 Read/Write/PowerShell/Python | **读实际文件/diff、独立跑测试再交付**；失败、待授权、仍在运行则安全兜底 |
| T3 | 删除/覆盖/格式化等破坏性操作、密钥/密码/cookie/凭据、外部发布/上传/付款、工作区外路径、可靠桥接之外的CAD/PDF/Office/实时查询等 | 付费主模型 | 用工具自己完成并验证 |

- 分类是零付费确定性规则（tier_router.mjs + desktop_delegation.mjs），不是再问模型。纯代码问答不含本地落地目标，留T2文本，不会为了写代码就唤醒主模型。
- T1仅基础设施失败自动顺延豆包文本一次。T2D的自动资格只是保守筛选，不是对所有提示注入/副作用的完整安全证明；桥从不自动批准权限；超时不取消任务；提示仍在运行/等待人工确认时要求主模型不要并发改同一工作区。可在插件配置 desktopWorker:false 关闭T2D自动派单。
- 手动工人：wb.py worker list / ask --provider deepseek-web|doubao-free|doubao-desktop；worker_calls.jsonl只记录手动工人。自动宿主另写runtime/frontdoor/原文与frontdoor_calls.jsonl的provider/tier/route/ms/href。

## 桌面豆包桥真实工作方式

本机Windows豆包客户端界面有豆包工作/工作模式/本地电脑/项目/按需确认/技能/插件，资源含agent_infra.dll、terminal_conpty、sbox等。官方帮助与火山引擎Agent Toolkit资料说明它可授权操作本地电脑/文件/软件；它是云端编排+本地工具执行，不是纯聊天。实际可用电脑额度以账户为准，未假定无限免费。

workbench/tools/doubao_desktop.mjs 默认连接本机豆包桌面的远程调试端口（9222，可用 `DOUBAO_DESKTOP_PORT` 配置）；只在真正派单时按需启动。可执行文件优先级：`--exe` / `DOUBAO_EXE` / provider `exePath` → 常见安装目录；显式配置保留厂商 `Doubao.exe` 启动器，不直接用 `app/Doubao.exe --remote-debugging-port`（本机实测后者提前退出 exit 14）。未找到可执行文件明确报错；端口无响应且没有豆包进程时，spawn 可见窗口并传 `--remote-debugging-port`。若普通豆包已在运行但没开端口：默认返回 `restartRequired` 而不杀进程；只有显式启用的安装才 `taskkill /IM Doubao.exe /F` 后重启（会关闭所有同名豆包窗口，未保存草稿风险由用户显式 opt-in）。端口被其他页面服务占用返回 `portConflict`，不误用。

启动后先等待真实工作界面 hydrate，再检测登录墙（登录按钮/文案或登录弹层，即使背后残留可编辑节点）。`needsLogin:true` 经 worker/router/frontdoor 注入明确通知“请用户本人登录豆包桌面窗口”，不记作免费成功。已登录则在“新工作任务”创建任务、填入原文、核对输入、发送并等最终正文。新版界面用 `message_loading`/`停止加载` 等忙碌标记，停止标记可能先于流式 token 消失，因此还要求最后正文 2.2 秒不再变化；不会把用户提示词或中间进度句当最终结果。它不读取Cookie或聊天数据库，不绕过登录，不点击授权确认。安全细节：输入框已有草稿、其他任务运行、待授权或界面异常时拒绝派单/保留 stillRunning；锁文件防并发；超时不取消用户任务；返回needsHuman/stillRunning以便安全降级。桌面豆包会自动生成账号任务历史，不应自动外发敏感信息。

DeepSeek T1 同样按需启动：9333 无响应时启动专用可见 Edge（隔离 profile，首次由浏览器自动建立并打开登录页；已有则复用）。登录路由、密码框、无可用输入框的登录入口返回 `needsLogin`；正常已登录聊天页的可编辑输入框优先，不把正文里普通“登录”字样误判为登录墙。

## v0.7.4 实测（2026-12-31）

- 模型通道：`wb.py worker ask --provider deepseek-web` 冷启动专用 Edge 后返回“省钱工作台网页通道自检通过。”；`--provider doubao-free` 由已加载的第三方本机网关直接返回“豆包文本通道自检通过。”（T2 原本已自动，无需另启客户端）。
- T2D：本机显式 opt-in 重启豆包后，新版 Work UI hydrate 到可编辑空输入框和“新工作任务”入口；实际新建任务发送无工具自检，桥回传 `ok:true, text:"豆包桌面桥接自检通过。"`（13.8秒，runningObserved=true）。更早两次自检分别暴露旧选择器不能识别新版忙碌标记、误报“等待完成而超时”；已修复并重测。未登出真实账号，故真实登录墙仅由纯函数/模拟 DOM 状态覆盖，未在已登录账号上强行登出验证。
- 回归：Node 测试 43/43（含冷启动参数/环境、复用不启动、默认不强杀+显式 opt-in、缺 exe/端口冲突/超时、登录提示路由与注入、desktop delegation 绕过回归、保险库路径）；`wb.py health` 8/8；Python 隔离回归验证退役经验重加与畸形 HANDOFF 报 WBError。真实验证只做自建功能烟测，不把单次结果当节省百分比。

## 真实验收（2026-12-23）

- 授权人工派单：豆包桌面包实际用Write/PowerShell创建check_slug.py，独立运行7条assert、退出码0；自动桥正式自检返回850字符完整最终答复，耗时27.783秒，写的reverse_words_check.py独立运行7条assert通过。此前一次桥误取中间句的缺陷已用处理中计时器判据修复。
- 首次真实自动T2D任务：新会话仅发一条本地Python clamp编码要求。宿主在付费首推前自动T2D:doubao-desktop完成，journal status=ok、37501ms、计时器“共用时32秒”，豆包写bounded.py1747字节。付费主模型只做验收：读取文件、两次运行核对并交付；外部独立重跑输出all asserts passed/samples:0 7 10、rc0。最终账本5 calls/input4733/output1675/cacheRead101376/¥0.027081893214，已含验收成本。小脚本验收占比高，这次不能宣称净省钱百分比。
- 首次自动尝试因桥的换行校验过严在发送前拒绝，主模型接手完成（session-d21fcaf1…，5 calls/¥0.018213620004）；该次不计桌面免费成果。修复校验后复测成功，失败也留在报告/日志。
- 回归：bundled Node --test test/*.test.mjs 21项通过（含安全资格、T2D成功/失败账本、待授权不计数）。只做单次实测，不同任务成本不可直接做同题节省比例。本地发布提交不等于远端已发布。

## 隐私与部署

- DeepSeek网页登录态只在工作区.tools/deepseek-web-profile（可用 `DS_WEB_PROFILE_DIR` 覆盖）；桌面豆包使用用户本机已登录客户端。两者敏感状态均不随包发布，不打印，不提交；新机器首次自动打开登录窗口后由用户本人登录，密码/验证码/Cookie 绝不交给模型或写入仓库。
- 原始结果/调度证据存workbench/data/runtime/frontdoor；公开源码插件只包含client.js、index.js、frontdoor.js、delegation_gate.js、tier_router.mjs、desktop_delegation.mjs、测试与文档。工作台runtime另含桥、CLI与工具框架，不含账号数据。
