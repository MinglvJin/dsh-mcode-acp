# @ander_kim/dsh-mcode-acp

通过 MCode ACP 协议（`mcode acp`）把本机 MiniMax Code（MCode）集成为 DeepSeek Harness（DSH）的原生外部子代理，提供 `subagent_mcode` 工具与 `/sub_mcode` 指令。

> 独立第三方插件，与 DeepSeek、MiniMax 无隶属或背书关系。

## 功能

- 基于 DSH 外部子代理契约，每次委派启动独立的 MCode 会话和进程。
- 委派工具 `subagent_mcode` 与斜杠指令 `/sub_mcode`，支持取消、超时与分层进程回收。
- 子进程由 `ctx.subprocess.spawn` 托管，继承宿主清洗后的环境；显式 `env` 可追加变量。
- 支持在并发与会话结束后清理；日志不保留 MCode 的 stderr 原文，避免任务内容或凭据进入日志。
- 设置页可配置模型、思考强度、单轮超时等，支持 DSH HMR 热重载。

## 环境要求

- DeepSeek Harness `>=0.3.0-rc.5 <0.4.0`。
- 已安装并登录 MCode CLI，且支持 `mcode acp`。
- 当前在 macOS 实测；其他平台的路径与测试覆盖尚未完整验证。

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

## 配置项

| 字段 | 默认值 | 说明 |
|---|---|---|
| `providerName` | `mcode` | 在 `ctx.subagents` 上的注册名称 |
| `model` | `""` | 固定模型 ID；留空跟随 MCode 默认模型 |
| `reasoningEffort` | `auto` | `auto` / `low` / `medium` / `high` / `xhigh` / `max` |
| `permissionMode` | `read_only` | 见上方无人值守权限表 |
| `command` | `""` | MCode 可执行文件路径或 PATH 中的命令名；必须是可执行文件，无法解析时拒绝启动 |
| `args` | `[]` | 传给 `mcode` 的前置参数 |
| `acpArgs` | `["--no-ptc"]` | 传给 `mcode acp` 的参数 |
| `env` | `{}` | 追加到子进程环境的变量；PATH 会前置已解析的 MCode 目录 |
| `initializeTimeoutMs` | `30000` | 初始化与会话握手超时（毫秒） |
| `turnTimeoutMs` | `0` | 单轮超时（毫秒），0 表示不限 |
| `disposeEofGraceMs` | `6000` | stdin EOF 后协作退出宽限（毫秒） |
| `disposeGraceMs` | `3000` | 进程终止层级宽限（毫秒） |

## 使用

- 自然语言：“调用 `subagent_mcode` 让 MCode 在独立会话中完成任务……”。
- 输入框输入 `/sub_mcode <任务描述>`。

## 开发与测试

要求 Node.js `^22.19.0 || >=24.0.0`。

```sh
npm test                  # 离线测试：策略失败关闭、ACP 协议、生命周期与清理
npm run test:live         # 真机测试：需要本机已登录 mcode
npm run test:permissions  # 真机权限测试：read_only/plan 下不得写出文件
npm pack --dry-run        # 检查发布包内容
```

## License

[MIT](./LICENSE)
