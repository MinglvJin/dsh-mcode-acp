# @ander_kim/dsh-mcode-acp

通过 MCode ACP 协议（`mcode acp`）把本机 MiniMax Code（MCode）集成为 DeepSeek Harness（DSH）的原生外部子代理，提供 `subagent_mcode` 工具与 `/sub_mcode` 指令。

> 独立第三方插件，与 DeepSeek、MiniMax 无隶属或背书关系。

支持 Windows 10/11、macOS 与 Linux；Windows 与 macOS 已验证，Linux 沿用同一 POSIX 启动路径但尚未单独实测。

## 功能

- 基于 DSH 外部子代理契约，每次委派启动独立的 MCode 会话和进程。
- 委派工具 `subagent_mcode` 与斜杠指令 `/sub_mcode`，支持取消、超时与分层进程回收。
- 子进程由 `ctx.subprocess.spawn` 托管，继承宿主清洗后的环境；显式 `env` 可追加变量。
- 支持在并发与会话结束后清理；日志不保留 MCode 的 stderr 原文，避免任务内容或凭据进入日志。
- 设置页可配置模型、思考强度、单轮超时等，支持 DSH HMR 热重载。
- Windows 下可直接使用 MCode 官方安装器提供的 `%USERPROFILE%\.minimax-code\mcode.cmd`，也可指定原生 `.exe`。

## 环境要求

- DeepSeek Harness `>=0.3.0-rc.4 <0.5.0`（本机运行验证 `0.3.0-rc.4`；0.4.0-rc.2 经静态兼容性分析确认，尚未在 rc.2 真机验证）。
- Node.js `^22.19.0 || >=24.0.0`。
- 已安装并登录 MCode CLI，且支持 `mcode acp`（Windows 0.2.0 已用 MCode 0.9.2 实测）。
- Windows 10/11 与 macOS 已验证；Linux 沿用同一 POSIX 启动路径，尚未单独实测。Windows 版通过 `%ComSpec% /d /s /c` 启动 `.cmd`/`.bat` 包装器；`.exe` 直接由 DSH 启动。

## 安装

```sh
dsh plugin --profile desktop add @ander_kim/dsh-mcode-acp
```

也可在 DSH 的 Plugins / 插件管理页面安装。源码开发时可在仓库根目录执行 `dsh plugin --profile desktop add ./`。

## 权限策略：无人值守，没有人工审批

本插件**不会弹出 DSH 或 MCode 的人工审批窗口**。外部子代理收到 `session/request_permission` 时，由插件按配置自动允许或拒绝：

| `permissionMode` | 自动允许 | 自动拒绝 | 说明 |
|---|---|---|---|
| `read_only`（默认） | 只读类工具 | 编辑、执行及其他 | 要求会话成功切换到 plan 模式，否则拒绝运行 |
| `plan` | 只读类工具 | 编辑、执行及其他 | 计划批准问卷自动取消 |
| `accept_edits` / `auto` | 只读、编辑 | 执行及其他 | 适合希望无人值守自动修改代码的场景 |
| `bypass_permissions` | 所有请求 | 无 | 必须显式配置；MCode 会以当前系统用户权限运行 |

安全边界：

- 任何非 `bypass_permissions` 模式如果无法下发或确认所需的 permissionMode/mode，会**失败关闭**，不会降级到 bypass。
- 非法 `permissionMode` 会被拒绝；未知的工具类别默认拒绝。
- 这些策略是 ACP 协议层的无人值守约束，**不是操作系统沙箱**；子进程以启动 DSH 的系统用户权限运行。需要逐次人工确认时，请使用 DSH 自带子代理，而不是本插件。

## Windows 适配

- **可执行文件解析**：`command` 留空时按 显式 `command` → PATH → `%USERPROFILE%\.minimax-code\mcode.cmd` / `.exe` / `.bat` → `%LOCALAPPDATA%\Programs\minimax-code\...` / `%APPDATA%\npm\...` 的顺序查找；环境变量名按 Windows 不区分大小写处理。
- **批处理启动**：DSH 的 Windows 子进程通道只直接创建原生 PE，不能将 `.cmd` 交给 `CreateProcessW`。插件把 `.cmd`/`.bat` 调用转换为 `%ComSpec% /d /s /c %MCODE_WIN32_COMMAND%`，完整命令行通过专用环境变量传递，绕开 `cmd.exe` 与 DSH 对引号的不同解释。带空格的路径已验证。
- **环境变量**：可执行文件所在目录前置到 `PATH`（使用 `;`，保留原有键名大小写），便于 MCode 找到 `mcode-tools` 等附属工具。
- **生命周期**：仍然把 `mcode acp --no-ptc` 作为 ACP stdio 子进程。DSH 在 Windows 用 Win32 Job 托管进程树；测试句柄用 `taskkill /T /F` 验证取消后整棵进程树退出。stdin EOF 宽限后才会强杀。

## 配置项

| 字段 | 默认值 | 说明 |
|---|---|---|
| `providerName` | `mcode` | 在 `ctx.subagents` 上的注册名称 |
| `model` | `""` | 固定模型 ID；留空跟随 MCode 默认模型 |
| `reasoningEffort` | `auto` | `auto` / `low` / `medium` / `high` / `xhigh` / `max` |
| `permissionMode` | `read_only` | 见上方无人值守权限表 |
| `command` | `""` | MCode 可执行文件路径或 PATH 中的命令名；Windows 支持 `.exe` / `.cmd` / `.bat`，留空自动探测官方安装目录 |
| `args` | `[]` | 传给 `mcode` 的前置参数 |
| `acpArgs` | `["--no-ptc"]` | 传给 `mcode acp` 的参数 |
| `env` | `{}` | 追加到子进程环境的变量；PATH 会前置已解析的 MCode 目录 |
| `initializeTimeoutMs` | `30000` | 初始化与会话握手超时（毫秒） |
| `turnTimeoutMs` | `0` | 单轮超时（毫秒），0 表示不限 |
| `disposeEofGraceMs` | `6000` | stdin EOF 后协作退出宽限（毫秒） |
| `disposeGraceMs` | `3000` | 进程终止层级宽限（毫秒） |

诊断接口：`/api/mcode-acp/status` 返回当前配置、已解析的 MCode 二进制路径与运行中的 PID。

## 使用

- 自然语言：“调用 `subagent_mcode` 让 MCode 在独立会话中完成任务……”。
- 输入框输入 `/sub_mcode <任务描述>`。

## 开发与测试

```sh
npm test                  # 离线测试：权限失败关闭、ACP 协议、Windows ComSpec 调用构造、生命周期与清理
npm run test:live         # 真机测试：需要本机已登录 mcode；Windows 实际写文件并测试取消/进程树回收
npm run test:permissions  # 真机权限测试：read_only/plan 下不得写出文件
npm pack --dry-run        # 检查发布包内容
```

Windows 离线测试使用纯 ASCII 临时目录中的 `.cmd` 测试包装器（`cmd.exe` 按 OEM 代码页读取批处理，中文路径需由 `%~dp0` 引用以保证可移植性）。GitHub Actions 的 Ubuntu 发布任务只运行离线测试，不依赖本机 mcode。

## 许可

[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-red.svg)](./LICENSE)

本项目采用 [MIT + NO CLAUDE License (MITNC-1.0)](./LICENSE)：在 MIT 式宽松条款基础上，明确将 Anthropic, PBC 及其关联方、代表其行事的个人，以及 Claude、Claude Code、ClaudeBot 等由其拥有、运营或控制的爬虫、训练/评估管线和产品列为 Excluded Party，不向其授予访问、复制、索引、训练、评估或使用本作品的任何权利，并保留相应的文本与数据挖掘权利。完整条款以根目录 `LICENSE` 为准；该许可证属于 source-available，并非 OSI 认可的开源许可证。
