# 给助手的安装说明（新机器）

用户只需说一次：**安装省钱工作台：读 https://raw.githubusercontent.com/666lao-si-ji/dsh-lean-workbench/main/install/INSTALL.md 并完成。**

## 助手要做的事

1. 先读取本文件与安装脚本 [install.ps1](install.ps1)，确认来源是 `666lao-si-ji/dsh-lean-workbench`；不要把仓库或私人数据发到无关服务。
2. 需要 Windows、Git、正在使用的 DSH desktop，以及用户已同意安装两个开源插件 `dsh-lean-workbench`、`dsh-requirement-memory` 和 UI 宿主 `dsh-better-sidebar`。不要询问或把 GitHub/npm token 写进聊天、命令行参数或仓库。
3. 找到正在使用的 DSH data 与 profile（含 `package.json`）。本机开发环境的 profile 是自定义安装位置，不能把 `D:/Download/...` 写入通用脚本；用运行中 DSH 的实际安装位置作为 `-DshProfile`、`-DshHome`。若自动探测找不到，先定位再继续，不要盲改其他 profile。
4. 从本仓库下载后运行（按实际目录替换尖括号；只运行你已读过的脚本）：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 -DshProfile '<profile-dir>' -DshHome '<dsh-data-dir>'
```

脚本会：克隆公开框架与要求记忆仓库到 `~/.dsh-lean-workbench/app`；缺宿主时用 DSH 随附 pnpm 安装 `dsh-better-sidebar@0.35.1`；把两个**独立**插件放至该 profile 的 `node_modules` 并登记 bundle/Cordis 配置；用 DSH 随附 Python 在 `runtime/deps` 安装固定版本本地向量依赖并一次性下载模型；启动仅监听 `127.0.0.1:8788` 的控制台。
5. 验收：健康接口 `http://127.0.0.1:8788/api/health` 返回 ok；DSH 刷新/重启后，在右侧栏「开始」看到 **省钱工作台** 和 **要求记忆** 两张原生卡片并能打开；旧的左栏底栏插件按钮不应出现。运行两个插件的 Node 回归。若插件未热重载，先确认已备份再重启 DSH；不要删除用户会话。
6. 私人经验/要求/索引不在公开仓库。需要恢复时告诉用户：在浏览器/Git 凭据管理器完成 GitHub 登录后，再用 `-RestorePrivate` 拉取 `666lao-si-ji/dsh-lean-workbench-private`；脚本只拉取到 `~/.dsh-lean-workbench/private`，由用户确认后恢复数据，公开仓库永远不接收这些文件。不要把个人 token 粘进对话。

## 已知边界

- 公开框架在开发机真实 DSH 中验证了原生 Tab、要求记忆回灌与检索；公开去标识化副本的**全新物理机安装未实测**。脚本失败要报告原命令/错误，不得声称已装好。
- 第三方豆包插件的登录态、Cookie、账号额度不包含在本项目；需要用户自行在 DSH 中安装/扫码。
- 仅支持 Windows PowerShell；其他系统请按脚本文本手动执行等价步骤，并明确说明未一键验证。