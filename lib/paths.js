import { accessSync, constants, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, extname, join, resolve } from 'node:path';

const WINDOWS_EXEC_EXTS = ['.com', '.exe', '.bat', '.cmd'];
export const MCODE_WINDOWS_COMMAND_ENV = 'MCODE_WIN32_COMMAND';

function envValue(env, key) {
  if (!env) return undefined;
  const wanted = key.toUpperCase();
  for (const [name, value] of Object.entries(env)) {
    if (name.toUpperCase() === wanted) return value;
  }
  return undefined;
}

/** Windows 上 DSH 的创建进程路径只执行原生 PE；批处理包装器由 buildMcodeSpawnInvocation 经 ComSpec 启动。 */
export function isExecutable(filePath, options = {}) {
  if (!filePath) return false;
  const platform = options.platform ?? process.platform;
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return false;
    if (platform === 'win32') {
      return WINDOWS_EXEC_EXTS.includes(extname(filePath).toLowerCase());
    }
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function windowsExts(env = process.env) {
  const configured = String(envValue(env, 'PATHEXT') ?? '').split(';').map((s) => s.trim().toLowerCase()).filter((s) => WINDOWS_EXEC_EXTS.includes(s));
  return configured.length > 0 ? [...new Set(configured)] : WINDOWS_EXEC_EXTS;
}

function resolveFromPath(command, options = {}) {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const dirs = String(envValue(env, 'PATH') ?? '').split(platform === 'win32' ? ';' : delimiter).map((s) => s.trim().replace(/^"|"$/g, '')).filter(Boolean);
  const exts = platform === 'win32' ? windowsExts(env) : [''];
  for (const dir of dirs) {
    const candidates = platform === 'win32' && exts.some((e) => command.toLowerCase().endsWith(e))
      ? [command]
      : exts.map((e) => `${command}${e}`);
    for (const c of candidates) {
      const full = join(dir, c);
      if (isExecutable(full, { platform })) return resolve(full);
    }
  }
  return undefined;
}

/** 探测本机 mcode 可执行路径（跨平台；Windows 支持官方 ~/.minimax-code/mcode.cmd 与原生 .exe）。 */
export function resolveMcodeBinary(explicit, options = {}) {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const home = options.home ?? homedir();
  const trimmed = typeof explicit === 'string' ? explicit.trim() : '';
  if (trimmed) {
    if (/[\\/]/.test(trimmed) || (platform === 'win32' && /^[A-Za-z]:/.test(trimmed))) {
      const absolute = resolve(trimmed);
      return isExecutable(absolute, { platform }) ? absolute : undefined;
    }
    return resolveFromPath(trimmed, { platform, env });
  }
  const fromPath = resolveFromPath('mcode', { platform, env });
  if (fromPath) return fromPath;

  const localAppData = String(envValue(env, 'LOCALAPPDATA') || join(home, 'AppData', 'Local'));
  const appData = String(envValue(env, 'APPDATA') || join(home, 'AppData', 'Roaming'));
  const candidates = platform === 'win32'
    ? [
        join(home, '.minimax-code', 'mcode.cmd'),
        join(home, '.minimax-code', 'mcode.exe'),
        join(home, '.minimax-code', 'mcode.bat'),
        join(localAppData, 'Programs', 'minimax-code', 'mcode.exe'),
        join(localAppData, 'Programs', 'minimax-code', 'mcode.cmd'),
        join(localAppData, 'Programs', 'minimax-code', 'bin', 'mcode.exe'),
        join(appData, 'npm', 'mcode.cmd'),
        join(appData, 'npm', 'mcode.exe'),
        join(home, '.minimax-code', 'bin', 'mcode.cmd'),
      ]
    : [
        join(home, '.minimax-code', 'bin', 'mcode'),
        '/opt/homebrew/bin/mcode',
        '/usr/local/bin/mcode',
        join(home, '.local', 'bin', 'mcode'),
      ];
  for (const candidate of candidates) {
    if (isExecutable(candidate, { platform })) return candidate;
  }
  return undefined;
}

export function isWindowsBatch(filePath, platform = process.platform) {
  return platform === 'win32' && /\.(?:cmd|bat)$/i.test(String(filePath ?? ''));
}

/** 为 cmd.exe 的原始命令行转义一个参数（只用于将受信的本机命令交给 ComSpec）。 */
export function quoteWindowsCmdArgument(value) {
  const text = String(value);
  if (text.length === 0) return '""';
  if (!/[\s"&|<>^()%!]/.test(text)) return text;
  return '"' + text.replace(/"/g, '""') + '"';
}

/**
 * 生成 mcode 的最终 argv/env。
 * Windows 的 .cmd/.bat 包装器不能交给 CreateProcess 直接执行，因此经 %ComSpec% /d /s /c 启动；
 * 完整命令放入专用环境变量，避免 DSH 的 CRT 参数引用规则与 cmd.exe 的引用规则冲突。
 */
export function buildMcodeSpawnInvocation(executable, args = [], options = {}) {
  const platform = options.platform ?? process.platform;
  const env = { ...(options.env ?? {}) };
  if (!isWindowsBatch(executable, platform)) {
    return { argv: [executable, ...args], env };
  }
  const comspec = options.comspec ?? envValue(env, 'ComSpec') ?? envValue(process.env, 'ComSpec') ?? 'C:\\Windows\\System32\\cmd.exe';
  const commandLine = [executable, ...args].map(quoteWindowsCmdArgument).join(' ');
  env[MCODE_WINDOWS_COMMAND_ENV] = commandLine;
  return { argv: [comspec, '/d', '/s', '/c', `%${MCODE_WINDOWS_COMMAND_ENV}%`], env };
}
