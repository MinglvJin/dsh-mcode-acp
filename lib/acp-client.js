export const DEFAULT_MAX_LINE_BYTES = 16 * 1024 * 1024;
const PERMISSION_MODES = new Set(['plan', 'read_only', 'accept_edits', 'auto', 'bypass_permissions']);

/** 生成标准 AbortError。 */
export function createAbortError(message = '操作已取消') {
  const error = new Error(message);
  error.name = 'AbortError';
  return error;
}

/**
 * 判断权限请求对应的工具类别（read / edit / execute / think / other）。
 * MCode 部分工具 kind 为 other（如 run_code），优先参考 name/title 名称前缀。
 */
export function classifyToolKind(toolCall) {
  const kind = String(toolCall?.kind ?? '').toLowerCase();
  const name = String(toolCall?.name ?? toolCall?.title ?? '').toLowerCase();
  if (name === 'exitplanmode') return 'think';
  if (kind === 'read' || kind === 'search' || kind === 'fetch') return 'read';
  if (/^(read|grep|glob|list|search|web_search|web_fetch|view)/.test(name)) return 'read';
  if (kind === 'edit' || kind === 'delete' || kind === 'move') return 'edit';
  if (/^(write|edit|patch|replace|multi_edit)/.test(name)) return 'edit';
  if (kind === 'execute' || kind === 'shell') return 'execute';
  if (/^(bash|shell|run_|terminal|command)/.test(name)) return 'execute';
  if (kind === 'think') return 'think';
  return 'other';
}

/**
 * 按权限策略决定 session/request_permission 的回复。
 * - plan / read_only：仅放行只读操作（allow_once），其余一律拒绝（优先 reject_once）
 * - accept_edits / auto：放行只读与编辑，拒绝命令执行
 * - bypass_permissions：放行（优先 allow_once）
 */
export function decidePermissionOutcome(params, policy = 'read_only') {
  const options = Array.isArray(params?.options) ? params.options : [];
  const category = classifyToolKind(params?.toolCall);
  const title = String(params?.toolCall?.title ?? '').toLowerCase();

  // Plan 模式下“批准计划开始实施”问卷无人值守时必须取消，
  // 实测 MCode 收到 cancelled 后会正常结束当轮（stopReason=end_turn）并输出计划正文。
  if (policy === 'plan' && (title.includes('approve this plan') || title.includes('approve and start'))) {
    return { outcome: { outcome: 'cancelled' } };
  }

  const findKind = (kinds) => {
    for (const k of kinds) {
      const hit = options.find((opt) => opt && opt.kind === k && typeof opt.optionId === 'string');
      if (hit) return hit.optionId;
    }
    return null;
  };

  let allow = false;
  if (policy === 'plan' || policy === 'read_only') {
    allow = category === 'read';
  } else if (policy === 'accept_edits' || policy === 'auto') {
    allow = category === 'read' || category === 'edit';
  } else if (policy === 'bypass_permissions') {
    allow = true;
  }

  if (allow) {
    const optionId = findKind(['allow_once', 'allow_always'])
      ?? options.find((o) => o && typeof o.optionId === 'string' && String(o.kind ?? '').startsWith('allow'))?.optionId;
    if (optionId) return { outcome: { outcome: 'selected', optionId } };
  }

  const rejectId = findKind(['reject_once', 'reject_always']);
  if (rejectId) return { outcome: { outcome: 'selected', optionId: rejectId } };
  return { outcome: { outcome: 'cancelled' } };
}

const EFFORT_ORDER = ['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'default'];

/** 在 thinkingEffort 可用档位中挑选最接近目标的一档。 */
export function pickClosestEffort(target, availableValues) {
  if (!Array.isArray(availableValues) || availableValues.length === 0) return undefined;
  if (availableValues.includes(target)) return target;
  const tIdx = EFFORT_ORDER.indexOf(target);
  if (tIdx === -1) return undefined;
  let best;
  let bestDist = Infinity;
  for (const value of availableValues) {
    const idx = EFFORT_ORDER.indexOf(value);
    const dist = idx === -1 ? 99 : Math.abs(idx - tIdx);
    if (dist < bestDist) {
      bestDist = dist;
      best = value;
    }
  }
  return best;
}

/**
 * 计算插件权限策略在 MCode ACP 上对应的 permissionMode 配置值与运行 mode。
 * MCode permissionMode 的可选值为 default (Ask) / auto (Auto) / bypassPermissions (Full access)。
 */
export function resolveMcodePermissionMapping(policy) {
  switch (policy) {
    case 'plan':
      return { configPermission: 'auto', modeId: 'plan' };
    case 'read_only':
      // MCode 的 permissionMode=default 会回退到用户 config.yaml 的全局值（若用户全局是 bypassPermissions 则不询问），
      // 而 modeId=plan 由 Runtime 工具层物理硬禁止一切写入/执行变更，是只读子代理最可靠的底层约束；
      // 同时配合 permissionMode=default 与 request_permission 回调拒绝非只读审批。
      return { configPermission: 'default', modeId: 'plan' };
    case 'accept_edits':
      return { configPermission: 'auto', modeId: undefined };
    case 'auto':
      return { configPermission: 'auto', modeId: undefined };
    case 'bypass_permissions':
      return { configPermission: 'bypassPermissions', modeId: undefined };
    default:
      throw new Error(`无效的 permissionMode: ${String(policy)}`);
  }
}

/** 零第三方依赖的 MCode ACP 客户端，跑在 DSH ctx.subprocess.spawn 托管的子进程句柄之上。 */
export class McodeAcpClient {
  #child;
  #policy;
  #maxLineBytes;
  #nextId = 1;
  #pending = new Map();
  #sessionListener = null;
  #stdoutBuffer = '';
  #discardingOversized = false;
  #closed = false;
  #onPermissionDecision = null;

  agentInfo = null;
  agentCapabilities = null;

  constructor(options) {
    this.#child = options.child;
    this.#policy = options.permissionPolicy || 'read_only';
    if (!PERMISSION_MODES.has(this.#policy)) throw new Error(`无效的 permissionMode: ${String(this.#policy)}`);
    this.#maxLineBytes = Math.max(1024, Number(options.maxLineBytes) || DEFAULT_MAX_LINE_BYTES);

    const stdin = this.#child.stdin;
    const stdout = this.#child.stdout;
    const stderr = this.#child.stderr;
    if (!stdin || !stdout) throw new Error('mcode ACP 子进程缺少 stdin/stdout 管道');
    stdin.on('error', () => {});
    stdout.setEncoding('utf8');
    stdout.on('data', (chunk) => this.#onStdoutData(String(chunk)));
    if (stderr) {
      // 不保留 stderr 原文：其中可能包含任务正文、文件内容或显式传入的凭据。
      stderr.resume();
    }
    void this.#child.done.then(
      (outcome) => this.#handleClosed(new Error(`mcode ACP 子进程退出 (exitCode=${outcome?.exitCode}, signal=${outcome?.signal})`)),
      (err) => this.#handleClosed(err instanceof Error ? err : new Error(String(err))),
    );
  }

  get closed() {
    return this.#closed;
  }

  setPermissionPolicy(policy) {
    if (!PERMISSION_MODES.has(policy)) throw new Error(`无效的 permissionMode: ${String(policy)}`);
    this.#policy = policy;
  }

  onPermissionDecision(fn) {
    this.#onPermissionDecision = fn;
  }

  async initialize(timeoutMs = 30000) {
    const result = await this.#request('initialize', {
      protocolVersion: 1,
      clientInfo: { name: 'dsh-mcode-acp', title: 'DSH MCode Subagent', version: '0.2.0' },
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
    }, timeoutMs);
    this.agentInfo = result?.agentInfo ?? null;
    this.agentCapabilities = result?.agentCapabilities ?? null;
    return result;
  }

  async newSession(cwd, timeoutMs = 30000) {
    return this.#request('session/new', { cwd, mcpServers: [] }, timeoutMs);
  }

  async setConfigOption(sessionId, configId, value, timeoutMs = 15000) {
    return this.#request('session/set_config_option', { sessionId, configId, value }, timeoutMs);
  }

  async setModel(sessionId, modelId, timeoutMs = 15000) {
    return this.#request('session/set_model', { sessionId, modelId }, timeoutMs);
  }

  async setMode(sessionId, modeId, timeoutMs = 15000) {
    return this.#request('session/set_mode', { sessionId, modeId }, timeoutMs);
  }

  async prompt(sessionId, promptBlocks, onUpdate, options = {}) {
    const { signal, timeoutMs = 0 } = options;
    if (signal?.aborted) throw createAbortError();
    this.#sessionListener = onUpdate ?? null;

    let timer = null;
    let abortReject = null;
    const onAbort = () => {
      this.cancel(sessionId);
      abortReject?.(createAbortError());
    };
    const timeoutPromise = new Promise((_, reject) => {
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          this.cancel(sessionId);
          reject(new Error(`mcode ACP 单轮超时 (${timeoutMs}ms)`));
        }, timeoutMs);
      }
    });

    const reqPromise = this.#request('session/prompt', { sessionId, prompt: promptBlocks }, 0);
    const races = [reqPromise];
    if (timeoutMs > 0) races.push(timeoutPromise);
    if (signal) {
      races.push(new Promise((_, reject) => {
        abortReject = reject;
        if (signal.aborted) reject(createAbortError());
        else signal.addEventListener('abort', onAbort, { once: true });
      }));
    }

    try {
      return await Promise.race(races);
    } finally {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      this.#sessionListener = null;
    }
  }

  cancel(sessionId) {
    this.#notify('session/cancel', { sessionId });
  }

  async closeSession(sessionId, timeoutMs = 3000) {
    this.#sessionListener = null;
    if (this.closed) return;
    try {
      await this.#request('session/close', { sessionId }, timeoutMs);
    } catch {}
  }

  #handleClosed(err) {
    if (this.#closed) return;
    this.#closed = true;
    for (const entry of this.#pending.values()) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.#pending.clear();
  }

  #onStdoutData(text) {
    while (text.length > 0) {
      if (this.#discardingOversized) {
        const nl = text.indexOf('\n');
        if (nl === -1) return;
        this.#discardingOversized = false;
        text = text.slice(nl + 1);
        continue;
      }
      const nl = text.indexOf('\n');
      if (nl === -1) {
        if (Buffer.byteLength(this.#stdoutBuffer) + Buffer.byteLength(text) > this.#maxLineBytes) {
          this.#stdoutBuffer = '';
          this.#discardingOversized = true;
          return;
        }
        this.#stdoutBuffer += text;
        return;
      }
      const head = text.slice(0, nl);
      text = text.slice(nl + 1);
      const line = (this.#stdoutBuffer + head).replace(/\r$/, '').trim();
      this.#stdoutBuffer = '';
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      this.#dispatch(msg);
    }
  }

  #dispatch(msg) {
    if (!msg || typeof msg !== 'object') return;
    const hasId = msg.id !== undefined && msg.id !== null;
    const hasMethod = typeof msg.method === 'string';

    if (hasId && !hasMethod && ('result' in msg || 'error' in msg)) {
      const entry = this.#pending.get(msg.id);
      if (!entry) return;
      this.#pending.delete(msg.id);
      if (entry.timer) clearTimeout(entry.timer);
      if (msg.error) {
        const err = new Error(msg.error.message || 'ACP JSON-RPC 错误');
        err.code = msg.error.code;
        entry.reject(err);
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    if (hasId && hasMethod) {
      if (msg.method === 'session/request_permission') {
        const result = decidePermissionOutcome(msg.params, this.#policy);
        try { this.#onPermissionDecision?.(msg.params, result); } catch {}
        this.#send({ jsonrpc: '2.0', id: msg.id, result });
        return;
      }
      // 客户端未声明 fs/terminal 能力，其余主动请求统一回绝，避免死锁
      this.#send({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32601, message: `Method not found: ${msg.method}` },
      });
      return;
    }

    if (!hasId && hasMethod && msg.method === 'session/update') {
      const update = msg.params?.update ?? msg.params;
      if (this.#sessionListener && update && typeof update === 'object') {
        try {
          this.#sessionListener(update, msg.params);
        } catch {}
      }
    }
  }

  #request(method, params, timeoutMs) {
    if (this.closed) return Promise.reject(new Error(`mcode ACP 连接已关闭，无法调用 ${method}`));
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      let timer = null;
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          this.#pending.delete(id);
          reject(new Error(`mcode ACP 请求超时: ${method} (${timeoutMs}ms)`));
        }, timeoutMs);
      }
      this.#pending.set(id, { resolve, reject, timer });
      if (!this.#send({ jsonrpc: '2.0', id, method, params })) {
        this.#pending.delete(id);
        if (timer) clearTimeout(timer);
        reject(new Error(`mcode ACP stdin 写入失败: ${method}`));
      }
    });
  }

  #notify(method, params) {
    if (this.closed) return;
    this.#send({ jsonrpc: '2.0', method, params });
  }

  #send(payload) {
    try {
      const stdin = this.#child?.stdin;
      if (!stdin || stdin.destroyed || !stdin.writable) return false;
      stdin.write(`${JSON.stringify(payload)}\n`);
      return true;
    } catch {
      return false;
    }
  }
}

/**
 * 将插件权限、模型与思考强度配置应用到新建的 mcode ACP 会话。
 * 返回实际生效值与警告列表（警告不阻断运行，交由 Host 日志记录）。
 */
export async function configureMcodeSession(client, sessionId, sessionMeta, options = {}) {
  const warnings = [];
  const permissionPolicy = options.permissionMode || 'read_only';
  client.setPermissionPolicy(permissionPolicy);
  const permMap = resolveMcodePermissionMapping(permissionPolicy);
  const strictPermissions = permissionPolicy !== 'bypass_permissions';
  const permissionError = (message) => {
    const error = new Error(`subagent-mcode: 无人值守权限策略不可用 (${permissionPolicy}): ${message}`);
    error.code = 'MCODE_PERMISSION_POLICY';
    return error;
  };

  let currentOptions = Array.isArray(sessionMeta?.configOptions) ? sessionMeta.configOptions : [];

  // 1. 先设置 permissionMode（进程级作用域，set_config_option 立即生效）
  const permOpt = currentOptions.find((o) => o?.id === 'permissionMode');
  if (permOpt) {
    const values = (permOpt.options ?? []).map((o) => o?.value).filter(Boolean);
    if (values.length > 0 && !values.includes(permMap.configPermission)) {
      if (strictPermissions) throw permissionError(`会话不支持 permissionMode=${permMap.configPermission}`);
    } else {
      try {
        const res = await client.setConfigOption(sessionId, 'permissionMode', permMap.configPermission);
        if (Array.isArray(res?.configOptions)) currentOptions = res.configOptions;
      } catch (err) {
        if (strictPermissions) throw permissionError(`设置 permissionMode=${permMap.configPermission} 失败: ${err?.message ?? err}`);
        warnings.push(`设置 permissionMode=${permMap.configPermission} 失败: ${err?.message ?? err}`);
      }
    }
  } else if (strictPermissions) {
    throw permissionError('会话未声明 permissionMode 配置项');
  }

  // 2. 规划模式再切 session mode 到 plan
  if (permMap.modeId) {
    const availableModes = Array.isArray(sessionMeta?.modes?.availableModes)
      ? sessionMeta.modes.availableModes.map((m) => m?.id).filter(Boolean)
      : [];
    if (availableModes.includes(permMap.modeId)) {
      try {
        await client.setMode(sessionId, permMap.modeId);
      } catch (err) {
        throw permissionError(`设置 ACP 模式 ${permMap.modeId} 失败: ${err?.message ?? err}`);
      }
    } else {
      throw permissionError(`会话不支持必需的 ACP 模式 ${permMap.modeId}`);
    }
  }

  // 3. 模型
  const model = typeof options.model === 'string' ? options.model.trim() : '';
  let modelApplied;
  if (model) {
    try {
      const modelOpt = currentOptions.find((o) => o?.id === 'model');
      const optValues = (modelOpt?.options ?? []).map((o) => o?.value).filter(Boolean);
      if (optValues.includes(model)) {
        const res = await client.setConfigOption(sessionId, 'model', model);
        if (Array.isArray(res?.configOptions)) currentOptions = res.configOptions;
      } else {
        const res = await client.setModel(sessionId, model);
        if (Array.isArray(res?.configOptions)) currentOptions = res.configOptions;
      }
      modelApplied = model;
    } catch (err) {
      warnings.push(`设置模型 ${model} 失败: ${err?.message ?? err}`);
    }
  }

  // 4. 思考强度：mcode 的配置项 id 为 thinkingEffort
  const effort = typeof options.reasoningEffort === 'string' ? options.reasoningEffort.trim() : 'auto';
  let effortApplied;
  if (effort && effort !== 'auto') {
    const effortOpt = currentOptions.find((o) => o?.id === 'thinkingEffort')
      ?? currentOptions.find((o) => o?.id === 'thought_level');
    if (effortOpt) {
      const available = (effortOpt.options ?? []).map((o) => o?.value).filter(Boolean);
      const target = pickClosestEffort(effort, available);
      if (target) {
        try {
          await client.setConfigOption(sessionId, effortOpt.id, target);
          effortApplied = target;
          if (target !== effort) {
            warnings.push(`当前模型不支持思考强度 ${effort}，已调整为最接近的 ${target}`);
          }
        } catch (err) {
          warnings.push(`设置思考强度 ${target} 失败: ${err?.message ?? err}`);
        }
      } else {
        warnings.push(`当前模型不支持思考强度 ${effort}（可用: ${available.join(', ')}）`);
      }
    }
  }

  return { modelApplied, effortApplied, warnings };
}
