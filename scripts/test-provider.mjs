import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { startMcodeRun } from '../lib/run.js';
import { apply, Config } from '../lib/index.js';
import { resolveMcodeBinary } from '../lib/paths.js';

globalThis.__mockScript = new URL('./mock-acp-server.mjs', import.meta.url).pathname;
const mockDir = mkdtempSync(join(tmpdir(), 'mcode-wrap-'));
const wrapper = join(mockDir, 'mcode');
writeFileSync(wrapper, '#!/bin/sh\nexec "' + process.execPath + '" "' + globalThis.__mockScript + '" "$@"\n', { mode: 0o755 });

function spawnHandle(spec) {
  // run.js 传入 argv = [wrapper, ...args, 'acp', ...acpArgs]，用包装脚本路径替换 argv[0] 以便 mock
  const argv = [wrapper, ...spec.argv.slice(1)];
  const child = spawn(argv[0], argv.slice(1), {
    cwd: spec.cwd,
    env: { ...process.env, ...spec.env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const done = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (exitCode, signal) => resolve({ exitCode, signal }));
  });
  return {
    stdin: child.stdin,
    stdout: child.stdout,
    stderr: child.stderr,
    done,
    async waitForExit(signal) {
      if (child.exitCode !== null || child.signalCode !== null) return true;
      return new Promise((resolve) => {
        const onExit = () => { cleanup(); resolve(true); };
        const onAbort = () => { cleanup(); resolve(false); };
        const cleanup = () => { child.off('exit', onExit); signal?.removeEventListener('abort', onAbort); };
        child.once('exit', onExit);
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    },
    terminate() {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    },
  };
}

console.log('[1/2] startMcodeRun 生命周期测试...');
const r1 = await startMcodeRun(
  { prompt: [{ type: 'text', text: '测试成功' }], signal: new AbortController().signal },
  {
    command: wrapper, args: [], acpArgs: [], cwd: '/tmp',
    model: 'minimax/MiniMax-M4', reasoningEffort: 'high', permissionMode: 'bypass_permissions',
    env: {}, initializeTimeoutMs: 5000, turnTimeoutMs: 10000,
    disposeEofGraceMs: 1000, disposeGraceMs: 500,
    spawn: (spec) => spawnHandle(spec), onError: () => {},
  },
);
const res1 = await r1.result;
assert.equal(res1.stopReason, 'completed');
assert.equal(res1.output[0]?.text, 'MOCK_OK:测试成功');
await r1.dispose();

// 测试取消路径：预先中止 signal 必须拒绝发布
const preCtrl = new AbortController();
preCtrl.abort();
await assert.rejects(
  () => startMcodeRun(
    { prompt: [{ type: 'text', text: '不应启动' }], signal: preCtrl.signal },
    { command: wrapper, args: [], acpArgs: [], cwd: '/tmp', permissionMode: 'bypass_permissions', spawn: spawnHandle },
  ),
);

console.log('[2/2] apply 插件注册与卸载清理测试...');
let registeredProvider = null;
const effects = [];
const fakeScoped = {
  commands: { register: (cmd) => { fakeCtx.commandRegistered = cmd; return () => { fakeCtx.commandRegistered = null; }; } },
  connection: { fetch: { register: () => () => {} } },
  effect: (fn) => { const d = fn(); effects.push(d); return d; },
};
const fakeCtx = {
  commandRegistered: null,
  subagents: {
    registerProvider(p) {
      registeredProvider = p;
      fakeCtx._unregister = () => { registeredProvider = null; };
      return fakeCtx._unregister;
    },
  },
  logger: { warn() {}, info() {} },
  inject(_deps, cb) { cb(fakeScoped); },
};

assert.equal(resolveMcodeBinary(wrapper), wrapper);
assert.equal(resolveMcodeBinary('mcode-command-that-does-not-exist-xyz'), undefined, '不存在的裸命令不得原样返回');
const nonExec = join(mockDir, 'not-executable');
writeFileSync(nonExec, 'no');
chmodSync(nonExec, 0o644);
assert.equal(resolveMcodeBinary(nonExec), undefined, '显式路径必须是可执行普通文件');
apply(fakeCtx, Config({}));
assert.ok(registeredProvider && registeredProvider.name === 'mcode');
assert.equal(registeredProvider.capabilities.agentOptions, false);
assert.equal(fakeCtx.commandRegistered?.name, 'sub_mcode');
fakeCtx._unregister();
for (const d of effects) d();
assert.equal(registeredProvider, null);
assert.equal(fakeCtx.commandRegistered, null);

rmSync(mockDir, { recursive: true, force: true });
console.log('test-provider.mjs 全部通过！');
