import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { join, delimiter } from 'node:path';
import { tmpdir, homedir } from 'node:os';
import { register } from 'node:module';

register(new URL('./test-loader.mjs', import.meta.url));
const { startMcodeRun } = await import('../lib/run.js');
const { resolveMcodeBinary } = await import('../lib/paths.js');

const IS_WIN = process.platform === 'win32';
const binary = resolveMcodeBinary('');
assert.ok(binary, '未找到 mcode 可执行文件');
const cwd = mkdtempSync(join(tmpdir(), 'dsh-mcode-live-'));
console.log('真机 mcode 路径:', binary, '测试工作目录:', cwd);
let lastChildPid = null;

// 与 DSH 本地 spawn 语义等价的测试句柄：undefined tombstone 删除变量，Windows 使用 taskkill /T 回收整树。
function localSpawn(spec) {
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
  lastChildPid = child.pid ?? null;
  const done = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (exitCode, signal) => resolve({ exitCode, signal }));
  });
  return {
    pid: child.pid,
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
      try {
        if (IS_WIN && child.pid) spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
        else child.kill('SIGTERM');
      } catch {}
    },
  };
}

const makeSpec = (overrides = {}) => ({
  command: binary,
  args: [],
  acpArgs: ['--no-ptc'],
  cwd,
  model: '',
  reasoningEffort: 'auto',
  permissionMode: 'bypass_permissions',
  env: { PATH: join(homedir(), '.minimax-code') + delimiter + (process.env.PATH ?? process.env.Path ?? '') },
  initializeTimeoutMs: 30000,
  turnTimeoutMs: 120000,
  disposeEofGraceMs: 6000,
  disposeGraceMs: 3000,
  spawn: localSpawn,
  onError: (err, stopReason) => console.log('  [host warn]', stopReason, err.message.slice(0, 200)),
  ...overrides,
});

try {
  console.log('\n[Live 1/2] 委派 MCode 写文件并回复暗号（真实 Windows .cmd 包装器）...');
  const run1 = await startMcodeRun(
    { prompt: [{ type: 'text', text: '请调用 write 工具在当前目录创建 result.txt，内容只写 SECRET_TOKEN_7788。创建完成后回复：MCode子代理已完成' }], signal: new AbortController().signal },
    makeSpec(),
  );
  const res1 = await run1.result;
  console.log('  结果 stopReason:', res1.stopReason, 'output:', JSON.stringify(res1.output).slice(0, 300), 'diagnostic:', res1.diagnostic ?? null);
  assert.equal(res1.stopReason, 'completed');
  assert.ok(existsSync(join(cwd, 'result.txt')), 'MCode 必须真实写出 result.txt');
  assert.equal(readFileSync(join(cwd, 'result.txt'), 'utf8').trim(), 'SECRET_TOKEN_7788');
  await run1.dispose();
  console.log('[Live 1/2] 通过，子进程已回收。');

  console.log('\n[Live 2/2] 验证运行中取消（interrupt 语义）与 Windows 进程树回收...');
  const ctrl = new AbortController();
  const run2 = await startMcodeRun(
    { prompt: [{ type: 'text', text: '请用可用的命令执行工具运行一个持续至少 60 秒的命令（Windows 上例如 powershell -NoProfile -Command Start-Sleep -Seconds 60），期间不要提前结束，也不要写文件。' }], signal: ctrl.signal },
    makeSpec({ permissionMode: 'bypass_permissions' }),
  );
  setTimeout(() => ctrl.abort(), 4000);
  const res2 = await run2.result;
  assert.equal(res2.stopReason, 'aborted');
  await run2.dispose();
  if (lastChildPid) {
    let alive = true;
    try { process.kill(lastChildPid, 0); } catch { alive = false; }
    assert.equal(alive, false, `Windows 进程树 ${lastChildPid} 必须在 dispose 后退出`);
  }
  console.log('  取消后 stopReason = aborted，dispose 完成，Windows 进程树已退出。');
} finally {
  try { rmSync(cwd, { recursive: true, force: true }); } catch {}
}
console.log('\n真机冒烟测试全部通过！');
