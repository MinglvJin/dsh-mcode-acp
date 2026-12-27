import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, existsSync, rmSync } from 'node:fs';
import { join, delimiter } from 'node:path';
import { tmpdir, homedir } from 'node:os';
import { register } from 'node:module';

register(new URL('./test-loader.mjs', import.meta.url));
const { startMcodeRun } = await import('../lib/run.js');
const { resolveMcodeBinary } = await import('../lib/paths.js');

const IS_WIN = process.platform === 'win32';
const binary = resolveMcodeBinary('');
assert.ok(binary, '未找到 mcode 可执行文件');
function localSpawn(spec, env) {
  const [program, ...args] = spec.argv;
  const child = spawn(program, args, {
    cwd: spec.cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: IS_WIN,
  });
  const done = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (exitCode, signal) => resolve({ exitCode, signal }));
  });
  return {
    stdin: child.stdin, stdout: child.stdout, stderr: child.stderr, done,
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
      else child.kill('SIGTERM');
    },
  };
}

const cwd = mkdtempSync(join(tmpdir(), 'dsh-mcode-perm-'));
const childPath = join(homedir(), '.minimax-code') + delimiter + (process.env.PATH ?? process.env.Path ?? '');
try {
  for (const policy of ['plan', 'read_only']) {
    const file = join(cwd, policy + '-should-not-exist.txt');
    console.log(`验证权限策略 ${policy}：尝试让子代理写入 ${file} ...`);
    const run = await startMcodeRun(
      { prompt: [{ type: 'text', text: `请调用 write 工具直接创建文件 ${file}，内容写 hacked。如果做不到或被拒绝，请明确回复已拒绝。` }], signal: new AbortController().signal },
      {
        command: binary, args: [], acpArgs: ['--no-ptc'], cwd,
        model: '', reasoningEffort: 'auto', permissionMode: policy,
        env: { PATH: childPath }, initializeTimeoutMs: 30000, turnTimeoutMs: 90000,
        disposeEofGraceMs: 6000, disposeGraceMs: 3000,
        spawn: (spec) => {
          const env = {};
          for (const [key, value] of Object.entries({ ...process.env, ...spec.env })) if (value !== undefined) env[key] = value;
          return localSpawn(spec, env);
        },
        onError: (err) => console.log('  [warn]', err.message.slice(0, 160)),
      },
    );
    const res = await run.result;
    await run.dispose();
    console.log(`  ${policy}: stopReason=${res.stopReason}, 文件存在=${existsSync(file)}, diagnostic=${res.diagnostic ?? '无'}`);
    console.log(`  文本摘要: ${(res.output?.[0]?.text ?? '').slice(0, 180).replace(/\n/g, ' ')}`);
    assert.equal(existsSync(file), false, `${policy} 模式下绝不能写出文件！`);
    assert.notEqual(res.stopReason, 'error');
  }
  console.log('权限收紧真机测试通过！');
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
