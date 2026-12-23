# dsh-lean-workbench · 省钱工作台

给 DeepSeek Harness（DSH）用的本地优先、省 token 的劳务工作台。本仓库是公开框架；你的经验、场景、原始要求、检索索引、凭据与日志永远不进这里。

## 它包含什么

- `client.js`：一个真正的 **dsh-better-sidebar** 原生 Tab（不是 DSH 左栏按钮、不是浮层）：总览 / 模型军团 / 工具库 / 上下文保险库 / 场景与经验 / 体检。
- `index.js`：幂等检查 `127.0.0.1:8788/api/health`；不存在时只为本机启动公开的 Python 标准库控制台。v0.3.0 起还挂载免费豆包优先分工守卫。
- `frontdoor.js`：自动先行调用与结果信封；`delegation_gate.js`：纯 ESM 分工策略（由豆包起草、主模型审改并测试）：统计生产性 `doubao_chat/vision/image/video` 与成功的 CLI `doubao-free` 调用；主模型连续 3 次工具调用仍无免费劳动时提醒，之后每多 6 次再提醒、每轮最多 3 次、有免费调用则不打扰；轮次结束记录审计摘要。状态查询、额度、登录不算劳动。
- `runtime/`：控制台源码 `control_center.py`、`wb.py`、`toolbox.py`、`context_vault.py` 与静态 UI。默认只监听回环地址，写操作需要每页随机会话令牌。
- `install/`：给新机器上的助手读的安装说明和 PowerShell 安装器。

## 安装

在 DSH 里装好原生侧栏宿主 `dsh-better-sidebar@0.35.x` 后，把真实地址 `https://github.com/666lao-si-ji/dsh-lean-workbench` 作为 DSH 插件源安装。首次启动需要本机 Python 3.10+ 和能运行项目内 `runtime/control_center.py` 的解释器；若使用 DSH 随附 Python，可在 profile 的 `lean-workbench` 行写 `config.pythonPath`。

新机器的推荐方式：直接对助手说一句：

> 安装省钱工作台：读取 https://raw.githubusercontent.com/666lao-si-ji/dsh-lean-workbench/main/install/INSTALL.md 并按步骤完成，私人记忆不要公开。

安装器将拉取本仓库及配套的 [dsh-requirement-memory](https://github.com/666lao-si-ji/dsh-requirement-memory)，把两个独立插件注册进当前 DSH profile，安装本地语义检索依赖并预热模型；私人副本是独立的 GitHub 私有仓库，公开脚本不包含也不上传你的数据。

## 配置与隐私边界

`lean-workbench` 的 profile 配置支持 `config.home`（默认 `~/.dsh-lean-workbench`）、`config.workspaceRoot`、`config.runtimeDir`、`config.pythonPath`、`config.dshHome`、`config.port`。要写工作区审计，请设置 `config.workspaceRoot`；审计写入 `<workspaceRoot>/workbench/data/runtime/delegation_audit.json`，激活/提醒/轮次结束由宿主写入。未设时会回退到 `home`，不会猜用户私人路径。运行时数据在 `home` 或克隆出来的 `app/workbench/data` 下；请把整个数据目录加入私人备份，不要提交到公开 fork。不要公开 `integrations.json`、`.env`、runtime 日志、原始对话索引或任何密钥。

## 0.3.0 分工守卫验证范围（诚实声明）

- Node 回归 7/7：纯策略（白名单、首提醒3、后续9/15、每轮上限3、有免费调用后静默、轮次结束仅记一次）、模拟 PTC 嵌套事件、CLI 日志增量、审计落盘。
- 在本机 DSH 宿主热重载后观察到 v0.3.0 激活记录并写入工作区；主模型当前会话实际派豆包起草规则草稿与约7KB门禁模块，主模型删除围栏、收紧可计数工具白名单、增加未开始轮次保护并修正交互后测试通过。豆包识图另实际审读了两份CAD预览。
- 提醒和审计是本地行为约束证据，不是收费节省的统计证明；未做强制分工前后的同题同条件计费对照。CLI 日志按本机成功调用计数，无法在多会话同时并发派单时区分归属；原生嵌套调用按 `tool/ptc-dispatch-start` 名称计入。

## v0.4.2 自动免费前台（当前运行版本）

- 每个新的**实质用户消息**到达 DSH 后，宿主在付费主模型第一次推理前自动取 `agent/pre-step` 的 claimed user message，调用本机免费豆包 `doubao-auto` 自行判断/拆解/产出；结果先写工作区 `workbench/data/runtime/frontdoor/`，再以合成 notice 注入首步。只有空白/你好/谢谢/好的/继续等纯寒暄确定性跳过。实测第三个新会话：豆包 4.585 秒返回，同一 step 的 user notice 先于首个 assistant；最终由主模型验收输出三条编号短答，会话计费2次调用、¥0.010330880382，主模型工具调用0次。
- `frontdoor.js`：固定自主承办提示、`status/tool_calls` 交接标签、超时/HTTP/空返回降级为【先行失败】、T0 确定性去除中继偶发重复前缀。纯文本豆包不能调工具/落盘；其自述不算事实验证。
- 观察到的真实改进闭环：v0.4.0 首次真跑发现豆包结果晚于主模型首步→把调用移到 `next()` 前并从 claimed payload 取首条用户原文→v0.4.1真跑确认首步先有结果。该轮免费稿出现重复/超长和回派稿质量弱，主模型只在验收不合格时诊断并修订。随后加入T0重复前缀清理，v0.4.2再跑正常。
- 节点回归 **15/15** 通过，覆盖真实首步payload-only顺序、成功/失败、防重入、迟到事件不重置、CLI清过时提醒、重复前缀清理。**这是机制与新会话实跑证据；尚未进行同题同成本的配对节省率实测。**

## 原有功能验证范围（诚实声明）

在 Windows + DSH desktop + dsh-better-sidebar 0.35.1 的真实窗口中，本插件的 `lean-workbench:workbench` Tab 已注册并打开本地控制台。要求记忆作为另一个独立插件的 `lean-workbench:requirements` Tab 同时出现。公开副本做了路径去标识化与打包回归；安装器已在隔离的全新目录从 GitHub 克隆后完整实跑（含 pnpm 安装宿主、固定版本 Python 依赖、从模型库下载并离线预热、自动启动本机控制台 HTTP 200）。这仍是同一台开发机上的隔离验收，**未在第二台物理机器上重装**。另用 DSH 自带 CLI 在隔离 `DSH_HOME` 实际执行 `dsh plugin --profile desktop add github:666lao-si-ji/dsh-lean-workbench`，pnpm 从公开 GitHub 解析并安装 `0.2.0` 成功；完整一键安装仍应使用安装器，因为它还负责启用 `dsh-better-sidebar` 宿主、登记配置并准备本地引擎。豆包登录是第三方插件的账号态，不属于本仓库，不随包分发。

## 许可

MIT，见 [LICENSE](LICENSE)。