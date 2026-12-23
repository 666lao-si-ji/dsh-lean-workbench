# dsh-lean-workbench v0.5.0

DSH 原生侧栏「省钱工作台」：让你看见免费模型、工具、调用与费用，并在每个新用户消息到达时先分诊。配套工作台框架见发布仓库的 runtime。

## 这一版：三级路由

| 层级 | 什么任务 | 先交给谁 | 入口/证据 |
|---|---|---|---|
| T1 文字层 | 翻译、润色、改写、摘要、祝福、邮件、普通短问答 | DeepSeek 网页版（本机已登录免费通道） | 自动前台，frontdoor_calls.jsonl 中 provider=deepseek-web |
| T2 较复杂 | 策划、设计、方案、长文/故事、推理与原理 | 豆包 | 自动前台或 doubao_chat / wb.py worker；tier=T2, provider=doubao |
| T3 工程/工具 | 接入/开发/修代码、命令执行、本地文件/配置、CAD/PDF/Office/图片、实时查询 | 付费主模型直接经办 | 零模型规则分类，journal status=main-direct；不调用免费文字层也不催促 |

- 路由规则在 tier_router.mjs，是确定性的零付费规则，不是又一次模型思考。T1 纯网页文字没有本地工具，不能读你的文件；这类请求应走 T3。实测首版曾漏判本地配置读取，已补规则和回归，保留该次验收记录。
- T1 只有连接/空内容/超时等基础设施故障才顺延豆包一次，标 T1_FAILED→T2:doubao。T2 或 T1 文字不符合要求，由主模型验收并只诊断具体缺口，必要时回派一次；仍不合格才接手。
- 自动前台在付费主模型首次推理前完成并注入结果（v0.4.0 起保证时序）。原文、路由、耗时写 workbench/data/runtime/frontdoor/，调用元数据写 frontdoor_calls.jsonl。T3 只注入一条路由说明，不把主模型自己的工作算免费产出。空消息和纯问候/致谢跳过。

## DeepSeek 网页通道是真的，不是模拟

- 可选工作台组件 workbench/tools/deepseek_web.mjs 用 Node 内置 WebSocket 走 Chrome DevTools，驱动独立 headless Edge 打开 chat.deepseek.com；不调用 DeepSeek 付费 API，不需要 API Key。测试时页面仍可能显示“深度求索中”通用标签，以 journal 的 provider 与原始产物为准。
- 已实测（2026-12-23）：通过 wb.py worker ask --provider deepseek-web，礼貌改写返回 15 字符，4.975s；真实新会话 T1 自动返回 42 字符，4.593s，主模型只验收。另一位真实 T2 设计方案由豆包 7.989s 产出，主模型压缩验收并测实际费用。不同任务、不同轮次的结果不是同题省钱百分比。
- **登录资料不随包发布。** 它仅保存在本机 workspace 的 .tools/deepseek-web-profile（私有用户配置），不打印、不提交、不发到市场；在另一台机器需为其重新登录。首次部署用私人复制的 Edge 登录状态启动此专用配置；不要关闭/覆盖用户正在用的浏览器配置。账号登录失效、风控、页面要求付费或有验证码时停用并提示，不自动绕过。
- 仅把需要处理的任务发给免费通道；不要把密钥、其他不相关私密资料夹带进去。Node/工作台路径通过本地配置提供。缺 Node、缺脚本、浏览器未连接时 T1 失败会明确记错误并最多降级豆包一次，不伪装成功。

## 留在本机的东西

- 原始免费结果：workbench/data/runtime/frontdoor/<session>-t<n>-s0.md（头标路由/模型/耗时）。
- 调用元数据：frontdoor_calls.jsonl；门禁激活：delegation_gate_activations.jsonl；守卫审计：delegation_audit.json。
- 手动工人：wb.py worker list / ask / log；当前首选 deepseek-web，另有 doubao-free、本地模型及可选兼容端点。模型状态与消耗以实际账本为准。
- 这些运行数据、工作台私有记忆、浏览器登录态都不在公开插件包内。公开仓库只含框架代码、文档与测试。

## 验证与边界

- 路由单测：自动路由只调 T1 DeepSeek、T1 基础设施失败仅回退豆包一次、T2 只调豆包、T3 零免费调用；宿主注入的 T1/T3 元数据/审计均有用例。当前 18 项通过（改动后重新计数）。
- 真实新会话 v0.5.0：T1（DeepSeek，0.00816 元，2 次付费调用，主模型验收并轻微调措辞）、T2（豆包，0.03473 元，6 次付费调用，主模型压缩至291字符并核验）、T3（主模型直读配置，0.00814 元，2 次调用）。首次 T3 漏判多花一次网页调用和0.02099元，修复后复测为 main-direct。以上是单次实测，不等于统计意义上的节省比例。
- 兼容性：Windows 上 Electron DSH 宿主用原生侧栏；其他系统未验证。DeepSeek 网页页面结构可能改版，失效应记明确失败并更新连接器而不是当作已使用。
