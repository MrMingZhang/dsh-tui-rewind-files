# Changelog

All notable changes to this project are documented in this file. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and this project adheres to [Semantic Versioning](https://semver.org/).

## [0.7.4] - 2026-12-18

### Fixed

- 回溯到「会话开始」时文件不再静默不恢复。基线快照原先只在工作区第一次开会话时拍（`journal` 已存在就跳过），于是此后新会话和回溯 fork 出的子会话都没有 `seq 0` 基线；而回溯到会话开始的边界比第一条消息的 `seq` 还小，`findSnapshot` 一份也命中不到，直接返回 `undefined`，确认页不出现文件恢复模式。现在每个会话都拍自己的 `seq 0` 基线（恢复已有会话不重拍）。
- `findSnapshot` 在边界早于链上所有快照时退回最早的一份，兼容修复前已有的 `journal`。

## [0.7.3] - 2026-12-18

### Changed

- Renamed the npm package from `dsh-tui-rewind-files` to `@mrmingzhang/dsh-tui-rewind-files` (new install spec; the unscoped package is deprecated). The GitHub `github:MrMingZhang/dsh-tui-rewind-files` and local-path installs keep working unchanged.
- Added `publishConfig.access: "public"` so the scoped package publishes publicly.
- README installation now lists the scoped npm command and an npm version badge.

## [0.7.2] - 2026-12-17

### Added

- Repository documentation: README (install, usage, configuration, data limits, development), LICENSE (MIT), this changelog, CI workflow.
- Package metadata: `repository`, `homepage`, `bugs`, `author`, `keywords`, `files`, `scripts.test` / `scripts.bench`.
- `dsh-plugin.json` is now shipped in the npm package (`files`) because dsh-TUI reads it for component identity and the `session.rewind.intercept` permission.

### Changed

- `engines.node` corrected to `>=22.15` to match the `node:zlib` zstd APIs used when reading session headers.
- `dsh-plugin.json` version now matches `package.json`.
