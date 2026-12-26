import { accessSync, constants, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';

const IS_WIN = process.platform === 'win32';

export function isExecutable(filePath) {
  if (!filePath) return false;
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return false;
    if (!IS_WIN) accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function windowsExts() {
  const allowed = ['.exe', '.cmd', '.bat', '.com'];
  const envExts = String(process.env.PATHEXT ?? '').split(';').map((s) => s.trim().toLowerCase()).filter((s) => allowed.includes(s));
  return envExts.length > 0 ? envExts : allowed;
}

function resolveFromPath(command) {
  const dirs = String(process.env.PATH ?? '').split(delimiter).map((s) => s.trim().replace(/^"|"$/g, '')).filter(Boolean);
  const exts = IS_WIN ? windowsExts() : [''];
  for (const dir of dirs) {
    const candidates = !IS_WIN || exts.some((e) => command.toLowerCase().endsWith(e))
      ? [command]
      : exts.map((e) => `${command}${e}`);
    for (const c of candidates) {
      const full = join(dir, c);
      if (isExecutable(full)) return resolve(full);
    }
  }
  return undefined;
}

/**
 * 探测本机 mcode 可执行路径（跨平台，GUI 启动 DSH 时 PATH 精简也能命中 ~/.minimax-code/bin/mcode）：
 * 1. 显式 binary 配置；2. PATH；3. 常见安装目录。
 */
export function resolveMcodeBinary(explicit) {
  const trimmed = typeof explicit === 'string' ? explicit.trim() : '';
  if (trimmed) {
    if (/[\\/]/.test(trimmed) || (IS_WIN && /^[A-Za-z]:/.test(trimmed))) {
      const absolute = resolve(trimmed);
      return isExecutable(absolute) ? absolute : undefined;
    }
    return resolveFromPath(trimmed);
  }
  const fromPath = resolveFromPath('mcode');
  if (fromPath) return fromPath;

  const home = homedir();
  const candidates = IS_WIN
    ? [
        join(process.env.LOCALAPPDATA || join(home, 'AppData', 'Local'), 'Programs', 'minimax-code', 'mcode.exe'),
        join(process.env.LOCALAPPDATA || join(home, 'AppData', 'Local'), 'Programs', 'minimax-code', 'mcode.cmd'),
        join(home, '.minimax-code', 'bin', 'mcode.cmd'),
      ]
    : [
        join(home, '.minimax-code', 'bin', 'mcode'),
        '/opt/homebrew/bin/mcode',
        '/usr/local/bin/mcode',
        join(home, '.local', 'bin', 'mcode'),
      ];
  for (const candidate of candidates) {
    if (isExecutable(candidate)) return candidate;
  }
  return undefined;
}
