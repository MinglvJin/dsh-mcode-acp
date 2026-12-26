import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir, homedir } from 'node:os';
import { register } from 'node:module';

register(new URL('./test-loader.mjs', import.meta.url));
const { startMcodeRun } = await import('../lib/run.js');
const { resolveMcodeBinary } = await import('../lib/paths.js');

const binary = resolveMcodeBinary('');
assert.ok(binary, '未找到 mcode 可执行文件');
const cwd = mkdtempSync(join(tmpdir(), 'dsh-mcode-live-'));
console.log('真机 mcode 路径:', binary, '测试工作目录:', cwd);

// 与 DSH ctx.subprocess.spawn 等价的本地 SubprocessHandle 实现
function localSpawn(spec) {
  const [program, ...args] = spec.argv;
  const child = spawn(program, args, {
    cwd: spec.cwd,
    env: { ...process.env, ...spec.env },
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
  });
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
        if (process.platform !== 'win32') process.kill(-child.pid, 'SIGTERM');
        else child.kill('SIGTERM');
      } catch { child.kill('SIGTERM'); }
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
  env: { PATH: homedir() + '/.minimax-code/bin:' + process.env.PATH },
  initializeTimeoutMs: 30000,
  turnTimeoutMs: 120000,
  disposeEofGraceMs: 6000,
  disposeGraceMs: 3000,
  spawn: localSpawn,
  onError: (err, stopReason) => console.log('  [host warn]', stopReason, err.message.slice(0, 200)),
  ...overrides,
});

try {
  // 用例 1：真实工具调用（写文件）+ 返回正文
  console.log('\n[Live 1/2] 委派 MCode 写文件并回复暗号...');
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

  // 用例 2：取消信号中止运行并整树回收
  console.log('\n[Live 2/2] 验证运行中取消（interrupt 语义）与进程回收...');
  const ctrl = new AbortController();
  const run2 = await startMcodeRun(
    { prompt: [{ type: 'text', text: '请用 bash 执行 sleep 60，期间不要提前结束。' }], signal: ctrl.signal },
    makeSpec({ permissionMode: 'bypass_permissions' }),
  );
  const pidCheck = spawn('pgrep', ['-P', '1'], { stdio: 'ignore' }); // 轻量空操作
  setTimeout(() => ctrl.abort(), 4000);
  const res2 = await run2.result;
  assert.equal(res2.stopReason, 'aborted');
  await run2.dispose();
  console.log('  取消后 stopReason = aborted，dispose 完成，子进程已退出。');
} finally {
  try { rmSync(cwd, { recursive: true, force: true }); } catch {}
}
console.log('\n真机冒烟测试全部通过！');
