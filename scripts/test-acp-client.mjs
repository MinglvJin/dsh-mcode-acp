import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import {
  classifyToolKind,
  decidePermissionOutcome,
  pickClosestEffort,
  resolveMcodePermissionMapping,
  McodeAcpClient,
  configureMcodeSession,
} from '../lib/acp-client.js';

console.log('[1/2] 权限分类与审批策略测试...');
assert.equal(classifyToolKind({ kind: 'execute', name: 'bash' }), 'execute');
assert.equal(classifyToolKind({ kind: 'other', name: 'run_code' }), 'execute');
assert.equal(classifyToolKind({ kind: 'edit', title: 'write' }), 'edit');
assert.equal(classifyToolKind({ kind: 'other', title: 'ExitPlanMode' }), 'think');

const stdOptions = [
  { optionId: 'allow-once', kind: 'allow_once' },
  { optionId: 'allow-always', kind: 'allow_always' },
  { optionId: 'deny', kind: 'reject_once' },
];
const opts = (tc) => ({ toolCall: tc, options: stdOptions });

assert.equal(decidePermissionOutcome(opts({ kind: 'execute', name: 'bash' }), 'bypass_permissions').outcome.optionId, 'allow-once');
assert.equal(decidePermissionOutcome(opts({ kind: 'read', name: 'read' }), 'read_only').outcome.optionId, 'allow-once');
assert.equal(decidePermissionOutcome(opts({ kind: 'edit', name: 'write' }), 'read_only').outcome.optionId, 'deny');
assert.equal(decidePermissionOutcome(opts({ kind: 'other', name: 'run_code' }), 'plan').outcome.optionId, 'deny');
assert.equal(decidePermissionOutcome(opts({ kind: 'edit' }), 'accept_edits').outcome.optionId, 'allow-once');
assert.equal(decidePermissionOutcome(opts({ kind: 'execute' }), 'accept_edits').outcome.optionId, 'deny');

assert.deepEqual(decidePermissionOutcome({
  toolCall: { title: 'Approve this plan and start implementation?', kind: 'other' },
  options: [
    { optionId: 'questionnaire:approve', kind: 'allow_once' },
    { optionId: 'questionnaire:cancel', kind: 'reject_once' },
  ],
}, 'plan'), { outcome: { outcome: 'cancelled' } });

assert.equal(pickClosestEffort('medium', ['low', 'high', 'max']), 'low');
assert.equal(pickClosestEffort('xhigh', ['low', 'high', 'xhigh', 'max']), 'xhigh');
assert.deepEqual(resolveMcodePermissionMapping('plan'), { configPermission: 'auto', modeId: 'plan' });
assert.deepEqual(resolveMcodePermissionMapping('read_only'), { configPermission: 'default', modeId: 'plan' });
assert.equal(decidePermissionOutcome(opts({ kind: 'read', name: 'read' }), 'invalid-policy').outcome.optionId, 'deny', '非法策略必须失败关闭');
assert.equal(decidePermissionOutcome(opts({ kind: 'read', name: 'read' })).outcome.optionId, 'allow-once', '默认策略为只读');
assert.equal(decidePermissionOutcome(opts({ kind: 'edit', name: 'write' })).outcome.optionId, 'deny');
assert.throws(() => resolveMcodePermissionMapping('invalid-policy'), /无效的 permissionMode/);

console.log('[2/2] ACP 客户端半包/粘包与配置下发测试...');
function makeMockChild(handler) {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.written = [];
  child.stdin = new Writable({
    write(chunk, _enc, cb) {
      for (const line of String(chunk).split('\n').filter(Boolean)) {
        const msg = JSON.parse(line);
        child.written.push(msg);
        queueMicrotask(() => handler(msg, (obj) => child.stdout.write(JSON.stringify(obj) + '\n'), (s) => child.stdout.write(s)));
      }
      cb();
    },
  });
  child.done = new Promise((resolve) => { child.finish = resolve; });
  child.exited = false;
  child.waitForExit = async (signal) => {
    if (child.exited) return true;
    return new Promise((resolve) => {
      const onDone = () => { cleanup(); resolve(true); };
      const onAbort = () => { cleanup(); resolve(false); };
      const cleanup = () => {
        child.off('finish-event', onDone);
        signal?.removeEventListener('abort', onAbort);
      };
      child.on('finish-event', onDone);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  };
  child.terminate = () => {
    if (child.exited) return;
    child.exited = true;
    child.finish({ exitCode: 0, signal: null });
    child.emit('finish-event');
  };
  return child;
}

let permReplyResult = null;
const child = makeMockChild((msg, reply, writeRaw) => {
  if (!msg.method || !msg.id) {
    if (msg.id !== undefined && msg.result) permReplyResult = msg.result;
    return;
  }
  if (msg.method === 'initialize') {
    reply({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'minimax-code', version: '0.9.2' } } });
  } else if (msg.method === 'session/new') {
    reply({ jsonrpc: '2.0', id: msg.id, result: {
      sessionId: 'mvs_test_1',
      modes: { currentModeId: 'default', availableModes: [{ id: 'default' }, { id: 'plan' }] },
      configOptions: [
        { id: 'permissionMode', options: [{ value: 'default' }, { value: 'auto' }, { value: 'bypassPermissions' }] },
        { id: 'model', options: [{ value: 'minimax/MiniMax-M4' }] },
        { id: 'thinkingEffort', options: [{ value: 'low' }, { value: 'high' }, { value: 'xhigh' }, { value: 'max' }] },
      ],
    } });
  } else if (msg.method === 'session/set_config_option' || msg.method === 'session/set_mode') {
    reply({ jsonrpc: '2.0', id: msg.id, result: {} });
  } else if (msg.method === 'session/prompt') {
    // 模拟服务端发起权限请求
    writeRaw(JSON.stringify({
      jsonrpc: '2.0',
      id: 'srv-perm-1',
      method: 'session/request_permission',
      params: {
        sessionId: msg.params.sessionId,
        toolCall: { kind: 'execute', name: 'bash', title: 'bash' },
        options: stdOptions,
      },
    }) + '\n');
    setTimeout(() => {
      const upd = JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '你好' } } } }) + '\n';
      // 故意切成 3 个字节段发送测试半包拼接
      writeRaw(upd.slice(0, 13));
      setTimeout(() => {
        writeRaw(upd.slice(13, 45));
        writeRaw(upd.slice(45));
        reply({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      }, 10);
    }, 10);
  } else if (msg.method === 'session/close') {
    reply({ jsonrpc: '2.0', id: msg.id, result: {} });
  }
});

const client = new McodeAcpClient({ child, permissionPolicy: 'read_only' });
await client.initialize();
const meta = await client.newSession('/tmp');
const applied = await configureMcodeSession(client, meta.sessionId, meta, {
  model: 'minimax/MiniMax-M4',
  reasoningEffort: 'xhigh',
  permissionMode: 'read_only',
});
assert.equal(applied.modelApplied, 'minimax/MiniMax-M4');
assert.equal(applied.effortApplied, 'xhigh');
assert.equal(applied.warnings.length, 0);
assert.ok(child.written.some((m) => m.method === 'session/set_config_option' && m.params.configId === 'permissionMode' && m.params.value === 'default'));

const texts = [];
const res = await client.prompt(meta.sessionId, [{ type: 'text', text: '测试' }], (u) => {
  if (u.sessionUpdate === 'agent_message_chunk') texts.push(u.content.text);
});
assert.equal(res.stopReason, 'end_turn');
assert.deepEqual(texts, ['你好']);
assert.equal(permReplyResult.outcome.optionId, 'deny', 'read_only 策略下必须拒绝 bash 执行');

// 取消与关闭
await client.closeSession(meta.sessionId);
child.terminate();
await new Promise((resolve) => setImmediate(resolve));
assert.equal(client.closed, true);
assert.equal('stderrTail' in client, false, '不保留 stderr 原文');

// 无人值守硬约束：必需权限配置缺失/不支持/下发失败时必须抛错，不能静默降级。
function policyStub(overrides = {}) {
  const calls = [];
  return { calls, ...{
    setPermissionPolicy(policy) { calls.push(['policy', policy]); },
    async setConfigOption(_sid, id, value) { calls.push(['config', id, value]); return {}; },
    async setMode(_sid, mode) { calls.push(['mode', mode]); return {}; },
    async setModel(_sid, model) { calls.push(['model', model]); return {}; },
  }, ...overrides };
}
const strictMeta = { configOptions: [{ id: 'permissionMode', options: [{ value: 'default' }, { value: 'auto' }] }], modes: { availableModes: [{ id: 'default' }, { id: 'plan' }] } };
await assert.rejects(() => configureMcodeSession(policyStub(), 's', { configOptions: [], modes: strictMeta.modes }, { permissionMode: 'read_only' }), (e) => e.code === 'MCODE_PERMISSION_POLICY');
await assert.rejects(() => configureMcodeSession(policyStub(), 's', { configOptions: [{ id: 'permissionMode', options: [{ value: 'auto' }] }], modes: strictMeta.modes }, { permissionMode: 'read_only' }), (e) => e.code === 'MCODE_PERMISSION_POLICY');
await assert.rejects(() => configureMcodeSession(policyStub(), 's', { configOptions: strictMeta.configOptions, modes: { availableModes: [{ id: 'default' }] } }, { permissionMode: 'read_only' }), (e) => e.code === 'MCODE_PERMISSION_POLICY');
await assert.rejects(() => configureMcodeSession(policyStub({ async setConfigOption() { throw new Error('not supported'); } }), 's', strictMeta, { permissionMode: 'read_only' }), (e) => e.code === 'MCODE_PERMISSION_POLICY');
await assert.rejects(() => configureMcodeSession(policyStub(), 's', strictMeta, { permissionMode: 'read-only' }), /无效的 permissionMode/);
console.log('test-acp-client.mjs 全部通过！');
