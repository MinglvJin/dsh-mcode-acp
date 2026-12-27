import { randomUUID } from 'node:crypto';
import { brandString } from '@deepseek-ai/dsh-brand';
import {
  settleRunResult,
  subprocessRunHandle,
} from '@deepseek-ai/dsh-subagent';
import {
  McodeAcpClient,
  configureMcodeSession,
  createAbortError,
} from './acp-client.js';
import { buildMcodeSpawnInvocation } from './paths.js';

export const DEFAULT_DISPOSE_EOF_GRACE_MS = 6000;
export const DEFAULT_DISPOSE_GRACE_MS = 3000;

/** ACP stopReason → DSH SubagentStopReason 标准映射（与官方 dsh-subagent-acp 对齐）。 */
export function acpStopReasonToDsh(reason) {
  switch (reason) {
    case 'end_turn':
      return 'completed';
    case 'max_tokens':
      return 'max-tokens';
    case 'refusal':
      return 'refusal';
    case 'cancelled':
      return 'aborted';
    default:
      return 'error';
  }
}

function contentText(content) {
  if (!content || typeof content !== 'object') return '';
  if (content.type === 'text' && typeof content.text === 'string') return content.text;
  return '';
}

/** DSH prompt ContentBlock[] → ACP prompt 块。 */
export function toAcpPromptBlocks(prompt) {
  const blocks = [];
  for (const block of Array.isArray(prompt) ? prompt : []) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text' && block.text) {
      blocks.push({ type: 'text', text: block.text });
    }
  }
  return blocks;
}

/** 安全诊断文本：仅包含固定类别、阶段与进程退出事实，不混入 stderr 原文或凭据。 */
function formatFailureDiagnostic({ stage, category, stopReason, outcome }) {
  const parts = ['product: MCode (ACP)', `stage: ${stage}`, `category: ${category}`];
  if (stopReason) parts.push(`stop reason: ${stopReason}`);
  if (outcome?.exitCode !== undefined && outcome?.exitCode !== null) parts.push(`exit code: ${outcome.exitCode}`);
  if (outcome?.signal) parts.push(`signal: ${outcome.signal}`);
  return `Subagent failure (${parts.join('; ')})`;
}

/** 分层协作回收：先 session/close + stdin EOF 宽限，再 child.terminate() 等 DSH managed range 整树退出。 */
export async function disposeMcodeChild(client, sessionId, child, eofGraceMs) {
  if (client && sessionId) {
    await client.closeSession(sessionId, 2000).catch(() => {});
  }
  try {
    child.stdin?.end();
  } catch {}

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), eofGraceMs);
  let exited = false;
  try {
    exited = await child.waitForExit(controller.signal);
  } catch {
    exited = false;
  } finally {
    clearTimeout(timer);
  }
  if (exited) return;

  child.terminate();
  await child.waitForExit();
}

/**
 * 启动一次外部 MCode 子代理运行（每次运行独立进程 + 独立 ACP 会话）。
 * 仅在 initialize + session/new + 参数配置全部成功后才发布 SubagentRun。
 */
export async function startMcodeRun(request, spec) {
  const promptBlocks = toAcpPromptBlocks(request.prompt);
  if (promptBlocks.length === 0) {
    throw new Error('subagent-mcode: 委派任务 prompt 不能为空');
  }
  if (request.signal.aborted) {
    throw new Error('subagent-mcode: 请求在启动前已取消');
  }

  const rawCommand = [spec.command, ...spec.args, 'acp', ...(Array.isArray(spec.acpArgs) ? spec.acpArgs : [])];
  // Windows 下 .cmd/.bat 包装器须经 ComSpec 启动；.exe 与其他平台保持直接 argv。
  const launch = buildMcodeSpawnInvocation(rawCommand[0], rawCommand.slice(1), {
    platform: spec.platform ?? process.platform,
    env: spec.env,
    comspec: spec.comspec,
  });
  let child;
  try {
    child = spec.spawn({
      argv: launch.argv,
      cwd: spec.cwd,
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
      graceMs: spec.disposeGraceMs,
      env: launch.env,
    });
  } catch (err) {
    spec.onError?.(err instanceof Error ? err : new Error(String(err)), 'error');
    throw new Error(`subagent-mcode: 子进程启动失败 (${formatFailureDiagnostic({ stage: 'process', category: 'process-start' })})`, { cause: err });
  }

  let client;
  let processOutcome;
  const processDone = child.done.then(
    (outcome) => {
      processOutcome = outcome;
      return outcome;
    },
    (err) => {
      throw err;
    },
  );

  // 子进程异常退出时立即打断启动/运行竞态（正常退出不抢占）
  const processRejected = processDone.then(
    () => new Promise(() => {}),
    (err) => Promise.reject(err),
  );
  processRejected.catch(() => {});

  let cancelled = false;
  let cancelSettle;
  const cancelSettled = new Promise((resolve) => { cancelSettle = resolve; });

  let sessionId;
  const requestCancel = () => {
    if (cancelled) return;
    cancelled = true;
    cancelSettle();
    if (client && sessionId) {
      try { client.cancel(sessionId); } catch {}
    }
  };
  const onAbort = () => requestCancel();
  request.signal.addEventListener('abort', onAbort, { once: true });

  let disposalPromise;
  const disposeProcess = () => (disposalPromise ??= disposeMcodeChild(client, sessionId, child, spec.disposeEofGraceMs));

  let fullText = '';
  const toolCounts = new Map();
  let deniedCount = 0;
  let lastFailureDiagnostic;

  const collectOutput = () => {
    const text = fullText.trim();
    return text ? [{ type: 'text', text }] : [];
  };
  const collectDiagnostic = () => {
    const lines = [];
    if (lastFailureDiagnostic) lines.push(lastFailureDiagnostic);
    if (deniedCount > 0) {
      lines.push(`MCode unattended permission denials: count ${deniedCount} (policy: ${spec.permissionMode})`);
    }
    return lines.length > 0 ? lines.join('\n') : undefined;
  };

  try {
    client = new McodeAcpClient({ child, permissionPolicy: spec.permissionMode });
    client.onPermissionDecision((_params, outcome) => {
      const out = outcome?.outcome;
      if (out?.outcome === 'cancelled' || (typeof out?.optionId === 'string' && /deny|reject/i.test(out.optionId))) {
        deniedCount += 1;
      }
    });

    await Promise.race([
      (async () => {
        await client.initialize(spec.initializeTimeoutMs);
        const sessionMeta = await client.newSession(spec.cwd, spec.initializeTimeoutMs);
        if (!sessionMeta || typeof sessionMeta.sessionId !== 'string') {
          throw new Error('mcode session/new 未返回有效的 sessionId');
        }
        sessionId = sessionMeta.sessionId;
        const cfgRes = await configureMcodeSession(client, sessionId, sessionMeta, {
          model: spec.model,
          reasoningEffort: spec.reasoningEffort,
          permissionMode: spec.permissionMode,
        });
        if (cfgRes.warnings.length > 0) {
          try { spec.onError?.(new Error(cfgRes.warnings.join('; ')), 'completed'); } catch {}
        }
      })(),
      processRejected,
      cancelSettled.then(() => { throw createAbortError('子代理在启动完成前被取消'); }),
    ]);
  } catch (err) {
    request.signal.removeEventListener('abort', onAbort);
    try {
      await disposeProcess();
    } catch (cleanupErr) {
      try { spec.onError?.(cleanupErr instanceof Error ? cleanupErr : new Error(String(cleanupErr)), 'error'); } catch {}
    }
    try { spec.onError?.(err instanceof Error ? err : new Error(String(err)), 'error'); } catch {}
    if (cancelled || request.signal.aborted || err?.name === 'AbortError') {
      throw new Error('subagent-mcode: 子代理在启动阶段被取消');
    }
    throw new Error(
      formatFailureDiagnostic({ stage: sessionId ? 'configure' : 'initialize', category: 'protocol', outcome: processOutcome }),
      { cause: err },
    );
  }

  const result = settleRunResult({
    attempt: async () => {
      try {
        const promptRes = await Promise.race([
          client.prompt(sessionId, promptBlocks, (update) => {
            if (update.sessionUpdate === 'agent_message_chunk') {
              fullText += contentText(update.content);
            } else if (update.sessionUpdate === 'tool_call') {
              const name = update.name || update.title || 'tool';
              toolCounts.set(name, (toolCounts.get(name) || 0) + 1);
            }
          }, {
            signal: request.signal,
            timeoutMs: spec.turnTimeoutMs,
          }),
          processRejected,
          cancelSettled.then(() => { throw createAbortError(); }),
        ]);
        const rawStop = promptRes?.stopReason ?? 'end_turn';
        const stopReason = acpStopReasonToDsh(rawStop);
        if (stopReason === 'error') {
          lastFailureDiagnostic = formatFailureDiagnostic({ stage: 'prompt', category: 'unknown', stopReason: rawStop, outcome: processOutcome });
        }
        return {
          output: collectOutput(),
          stopReason,
        };
      } catch (err) {
        if (!cancelled && !request.signal.aborted) {
          lastFailureDiagnostic = formatFailureDiagnostic({
            stage: processOutcome !== undefined ? 'process' : 'prompt',
            category: processOutcome !== undefined ? 'process-exit' : 'transport',
            outcome: processOutcome,
          });
          try {
            spec.onError?.(new Error(String(err?.message ?? err).slice(0, 600)), 'error');
          } catch {}
          // 返回 stopReason: 'error' 并附安全诊断，而不是抛未包装异常，保证安全事实透传到父会话
          return {
            output: collectOutput(),
            diagnostic: collectDiagnostic(),
            stopReason: 'error',
          };
        }
        throw err;
      }
    },
    collectOutput,
    collectDiagnostic,
    cancelled: () => cancelled || request.signal.aborted,
    onError: spec.onError,
    signal: request.signal,
    onAbort,
  });

  return subprocessRunHandle({
    id: brandString(randomUUID()),
    result,
    signal: request.signal,
    onAbort,
    requestCancel,
    teardown: async () => {
      try {
        await disposeProcess();
      } catch (err) {
        try { spec.onError?.(err instanceof Error ? err : new Error(String(err)), 'error'); } catch {}
      }
      request.signal.removeEventListener('abort', onAbort);
      void child.done.catch(() => {});
    },
  });
}
