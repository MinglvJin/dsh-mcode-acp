# Changelog

## 0.2.2 (2026-12-29)

- Raised the declared DSH compatibility range to `>=0.3.0-rc.4 <0.5.0` for `engines.dsh` and the DSH peer dependencies, so DSH `0.4.0-rc.2` and later 0.4.x releases pass the compatibility check. rc.2 is supported by static compatibility analysis; local runtime validation remains on `0.3.0-rc.4`.

## 0.2.1 (2026-12-27)

- Raised the declared DSH compatibility ceiling to `0.4.0-rc.1`: engines and DSH peer ranges are now `>=0.3.0-rc.4 <=0.4.0-rc.1` (0.4.0-rc.1 verified by follow-up compatibility analysis; local runtime validation remains on 0.3.0-rc.4).

## 0.2.0 (2026-12-27)

- Added Windows launch support for MCode's official `.cmd`/`.bat` wrappers: resolves `~/.minimax-code/mcode.cmd`, launches via `%ComSpec% /d /s /c` with a dedicated command environment variable, and keeps native `.exe` direct.
- Fixed Windows PATH/case handling for child processes and executable detection; rejects bare non-executable files on Windows.
- Added Windows ComSpec invocation tests and real Windows integration coverage (write + cancel/tree cleanup, read-only/plan permission denials).
- Lowered the declared DSH minimum to `0.3.0-rc.4` after validating against that release.
- Updated README for installation, path resolution, Win32 process-tree behavior, and verification scope.

## 0.1.0

- Initial release (macOS validated).
