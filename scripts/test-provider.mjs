import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { startMcodeRun } from '../lib/run.js';
import { apply, Config } from '../lib/index.js';
import { resolveMcodeBinary, buildMcodeSpawnInvocation, MCODE_WINDOWS_COMMAND_ENV } from '../lib/paths.js';

const IS_WIN = process.platform === 'win32';
const mockDir = mkdtempSync(join(tmpdir(), 'mcode-wrap-'));
const mockScript = fileURLToPath(new URL('./mock-acp-server.mjs', import.meta.url));
const wrapper = join(mockDir, IS_WIN ? 'mcode.cmd' : 'mcode');
if (IS_WIN) {
  // cmd.exe 按 OEM 代码页读取批处理：mock 复制到纯 ASCII 临时目录，并用 %~dp0 引用，避免测试工作区中文路径被转码。
  copyFileSync(mockScript, join(mockDir, 'mock.mjs'));
  writeFileSync(wrapper, `@echo off\r\n"${process.execPath}" "%~dp0mock.mjs" %*\r\n`);
} else {
  writeFileSync(wrapper, '#!/bin/sh\nexec "' + process.execPath + '" "' + mockScript + '" "$@"\n', { mode: 0o755 });
  chmodSync(wrapper, 0o755);
}
const workspace = join(mockDir, 'workspace');
import { mkdirSync } from 'node:fs';
mkdirSync(workspace);

function spawnHandle(spec) {
  const [program, ...args] = spec.argv;
  const childEnv = {};
  for (const [key, value] of Object.entries({ ...process.env, ...spec.env })) {
    if (value !== undefined) childEnv[key] = value;
  }
  const child = spawn(program, args, {
    cwd: spec.cwd,
    env: childEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: IS_WIN,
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
      if (child.exitCode !== null || child.signalCode !== null) return;
      if (IS_WIN && child.pid) spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      else child.kill('SIGKILL');
    },
  };
}

console.log('[1/3] Windows ComSpec 调用构造（纯函数）...');
const winBuilt = buildMcodeSpawnInvocation('C:\\Program Files\\MiniMax Code\\mcode.cmd', ['acp', '--no-ptc'], {
  platform: 'win32',
  env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe', PATH: 'C:\\Windows\\System32' },
});
assert.deepEqual(winBuilt.argv, ['C:\\Windows\\System32\\cmd.exe', '/d', '/s', '/c', `%${MCODE_WINDOWS_COMMAND_ENV}%`]);
assert.equal(winBuilt.env[MCODE_WINDOWS_COMMAND_ENV], '"C:\\Program Files\\MiniMax Code\\mcode.cmd" acp --no-ptc');
assert.equal(winBuilt.env.PATH, 'C:\\Windows\\System32');
assert.deepEqual(buildMcodeSpawnInvocation('C:\\Tools\\mcode.exe', ['acp'], { platform: 'win32', env: {} }), { argv: ['C:\\Tools\\mcode.exe', 'acp'], env: {} });
assert.deepEqual(buildMcodeSpawnInvocation('/usr/local/bin/mcode', ['acp'], { platform: 'linux', env: { PATH: '/usr/bin' } }), { argv: ['/usr/local/bin/mcode', 'acp'], env: { PATH: '/usr/bin' } });

console.log('[2/3] startMcodeRun 生命周期测试...');
const r1 = await startMcodeRun(
  { prompt: [{ type: 'text', text: '测试成功' }], signal: new AbortController().signal },
  {
    command: wrapper, args: [], acpArgs: [], cwd: workspace,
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
    { command: wrapper, args: [], acpArgs: [], cwd: workspace, permissionMode: 'bypass_permissions', spawn: spawnHandle },
  ),
);

console.log('[3/3] apply 插件注册、路径与卸载清理测试...');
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
const nonExec = join(mockDir, IS_WIN ? 'not-executable.txt' : 'not-executable');
writeFileSync(nonExec, 'no');
if (!IS_WIN) chmodSync(nonExec, 0o644);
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
