import z from '@deepseek-ai/schemastery';
import { NO_START_CAPABILITIES, assertUsableCwd } from '@deepseek-ai/dsh-subagent';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import {
  DEFAULT_DISPOSE_EOF_GRACE_MS,
  DEFAULT_DISPOSE_GRACE_MS,
  startMcodeRun,
} from './run.js';
import { delimiter } from 'node:path';
import { dirname } from 'node:path';
import { resolveMcodeBinary } from './paths.js';

/** 为子进程 PATH 前置 mcode 所在目录，避免从 GUI 启动 DSH 时找不到 mcode-tools 等附属二进制。 */
/** 读取可能是 volatile 引用的配置字段。 */
function readScalar(value, fallback) {
  const raw = value && typeof value === 'object' && typeof value.get === 'function' ? value.get() : value;
  return raw ?? fallback;
}

/** 读取当前生效的配置快照（兼容 volatile 引用与普通值）。 */
function snapshotConfig(config) {
  return {
    providerName: String(readScalar(config?.providerName, 'mcode') || 'mcode'),
    model: String(readScalar(config?.model, '') || ''),
    reasoningEffort: String(readScalar(config?.reasoningEffort, 'auto') || 'auto'),
    permissionMode: String(readScalar(config?.permissionMode, 'read_only') || 'read_only'),
    command: String(readScalar(config?.command, '') || ''),
    args: Array.isArray(readScalar(config?.args, [])) ? [...readScalar(config?.args, [])] : [],
    acpArgs: Array.isArray(readScalar(config?.acpArgs, ['--no-ptc'])) ? [...readScalar(config?.acpArgs, ['--no-ptc'])] : [],
    env: (readScalar(config?.env, {}) && typeof readScalar(config?.env, {})) === 'object' ? readScalar(config.env, {}) : {},
    initializeTimeoutMs: Number(readScalar(config?.initializeTimeoutMs, 30000)) || 30000,
    turnTimeoutMs: Number(readScalar(config?.turnTimeoutMs, 0)) || 0,
    disposeEofGraceMs: Number(readScalar(config?.disposeEofGraceMs, DEFAULT_DISPOSE_EOF_GRACE_MS)) || DEFAULT_DISPOSE_EOF_GRACE_MS,
    disposeGraceMs: Number(readScalar(config?.disposeGraceMs, DEFAULT_DISPOSE_GRACE_MS)) || DEFAULT_DISPOSE_GRACE_MS,
  };
}

function buildChildEnv(binaryPath, extraEnv) {
  const env = { ...(extraEnv ?? {}) };
  const binDir = binaryPath ? dirname(binaryPath) : '';
  if (binDir) {
    // Windows 环境变量名大小写不敏感，配置里可能写 Path/PathExt；只保留一个 PATH 键。
    const pathKey = Object.keys(env).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH';
    const parentPath = Object.entries(process.env).find(([key]) => key.toUpperCase() === 'PATH')?.[1];
    const current = typeof env[pathKey] === 'string' ? env[pathKey] : typeof parentPath === 'string' ? parentPath : '';
    env[pathKey] = current ? `${binDir}${delimiter}${current}` : binDir;
  }
  return env;
}

export const name = 'subagent-mcode';
export const inject = ['subagents', 'subprocess'];

export const PERMISSION_MODES = [
  'bypass_permissions',
  'auto',
  'accept_edits',
  'read_only',
  'plan',
];

/** 插件配置 Schema（.volatile() 字段支持设置页即时写入而不触发整行重启；非 volatile 字段修改后由 HMR 热替换）。 */
export const Config = z.object({
  /** ctx.subagents 上的注册名称（默认 mcode）；自定义实例时需同步修改 tool 行的 provider */
  providerName: z.string().min(1).default('mcode'),
  /** 固定委派给 MCode 的模型 ID（留空使用 mcode 当前默认模型） */
  model: z.string().default('').volatile(),
  /** 思考强度：auto / low / medium / high / xhigh / max */
  reasoningEffort: z.string().default('auto').volatile(),
  /** 非交互权限策略：bypass_permissions | auto | accept_edits | read_only | plan */
  permissionMode: z.union(PERMISSION_MODES).default('read_only'),
  /** 自定义 mcode 可执行路径（留空自动探测 ~/.minimax-code/bin/mcode 与 PATH） */
  command: z.string().default(''),
  /** 传给 mcode 命令本身的前置参数（位于 'acp' 子命令之前） */
  args: z.array(z.string()).default([]),
  /** 传给 `mcode acp` 的额外参数（例如 ['--no-ptc'] 关闭 MCode 程序化工具调用以获得原生工具流） */
  acpArgs: z.array(z.string()).default(['--no-ptc']),
  /** 叠加在子进程环境上的显式环境变量 */
  env: z.dict(z.string()).default({}),
  /** ACP initialize 与 session/new 握手超时（毫秒） */
  initializeTimeoutMs: z.number().min(1000).default(30000),
  /** 单轮 prompt 执行超时（毫秒），0 表示不限 */
  turnTimeoutMs: z.number().min(0).default(0).volatile(),
  /** stdin EOF 后协作退出的宽限（毫秒） */
  disposeEofGraceMs: z.number().min(100).default(DEFAULT_DISPOSE_EOF_GRACE_MS),
  /** DSH 子进程管理层各终止层级之间的宽限（毫秒） */
  disposeGraceMs: z.number().min(100).default(DEFAULT_DISPOSE_GRACE_MS),
});

class McodeProvider {
  capabilities = NO_START_CAPABILITIES;
  inheritsParentContext = false;

  constructor(name, ctx, getConfig) {
    this.name = name;
    this.ctx = ctx;
    this.#getConfig = getConfig;
  }

  #getConfig;

  async start(request) {
    if (request.signal.aborted) {
      throw new Error('subagent-mcode: 请求在启动前已取消');
    }
    const config = snapshotConfig(this.#getConfig());
    if (!PERMISSION_MODES.includes(config.permissionMode)) {
      throw new Error(`subagent-mcode: 无效的 permissionMode: ${String(config.permissionMode)}`);
    }
    const cwd = assertUsableCwd('subagent-mcode', 'child cwd', request.cwd);
    const command = resolveMcodeBinary(config.command);
    if (!command) {
      throw new Error('subagent-mcode: 未找到 mcode 可执行文件，请在配置中指定 command 路径');
    }
    return startMcodeRun(request, {
      command,
      args: Array.isArray(config.args) ? config.args : [],
      acpArgs: Array.isArray(config.acpArgs) ? config.acpArgs : [],
      cwd,
      model: config.model,
      reasoningEffort: config.reasoningEffort,
      permissionMode: config.permissionMode,
      env: buildChildEnv(command, config.env),
      initializeTimeoutMs: Number(config.initializeTimeoutMs) || 30000,
      turnTimeoutMs: Number(config.turnTimeoutMs) || 0,
      disposeEofGraceMs: Number(config.disposeEofGraceMs) || DEFAULT_DISPOSE_EOF_GRACE_MS,
      disposeGraceMs: Number(config.disposeGraceMs) || DEFAULT_DISPOSE_GRACE_MS,
      spawn: (spawnSpec) => this.ctx.subprocess.spawn(spawnSpec),
      onError: (error, stopReason) => {
        this.ctx.logger.warn(`subagent-mcode "${this.name}" run (${stopReason}): ${error.message}`);
      },
    });
  }
}

export function apply(ctx, config) {
  const providerName = config.providerName || 'mcode';

  // 注册原生外部子代理 Provider（registerProvider 内部使用 ctx.effect，随本插件卸载自动回收，HMR 安全）
  ctx.subagents.registerProvider(new McodeProvider(providerName, ctx, () => config));
  ctx.logger.info('subagent-mcode: 已注册原生子代理 provider "%s"（工具 subagent_mcode）', providerName);

  // 注册只读诊断 RPC（GET/POST 返回运行中插件的真实模块版本与配置快照，便于 HMR 验证与健康检查）
  ctx.inject(['connection'], (scoped) => {
    scoped.effect(() => {
      const dispose = scoped.connection.fetch.register({
        path: '/api/mcode-acp/status',
        methods: ['GET', 'POST'],
        requestBody: 'buffered',
        async fetch() {
          const snap = snapshotConfig(config);
          return Response.json({
            ok: true,
            plugin: name,
            providerName: snap.providerName,
            config: {
              model: snap.model,
              reasoningEffort: snap.reasoningEffort,
              permissionMode: snap.permissionMode,
              acpArgs: snap.acpArgs,
            },
            resolvedBinary: resolveMcodeBinary(snap.command) ?? null,
            pid: process.pid,
          });
        },
      });
      return typeof dispose === 'function' ? dispose : () => dispose?.dispose?.();
    }, 'subagent-mcode: status rpc');
  });

  // /sub_mcode 斜杠指令：快捷委派给 MCode 子代理
  ctx.inject(['commands'], (scoped) => {
    scoped.effect(() => {
      const dispose = scoped.commands.register({
        name: 'sub_mcode',
        description: '将任务委派给 MiniMax Code (MCode) 原生子代理执行',
        input: { hint: '任务描述' },
        handler(invocation) {
          const task = String(invocation.rawInput ?? '').trim();
          if (!task) return { kind: 'error', text: '用法: /sub_mcode <任务描述>' };
          try {
            invocation.agent.followup(createUserMessage({
              content: [{
                type: 'text',
                text: `请调用 \`subagent_mcode\` 工具将该任务委派给 MiniMax Code 子代理执行（不要自己直接执行，也不要改用原生 subagent），完成后把结果转述给我：\n\n${task}`,
              }],
              source: { kind: 'user' },
            }));
            return {
              kind: 'success',
              text: '已交给会话：即将调用 subagent_mcode 委派给 MiniMax Code 执行，完成后自动回传结果。',
            };
          } catch (error) {
            return { kind: 'error', text: `/sub_mcode 指令失败: ${String(error?.message ?? error).slice(0, 300)}` };
          }
        },
      });
      return typeof dispose === 'function' ? dispose : () => dispose?.dispose?.();
    }, 'subagent-mcode: /sub_mcode command');
  });
}
