# Changelog

All notable changes to this project are documented in this file. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and this project adheres to [Semantic Versioning](https://semver.org/).

## [0.7.6] - 2026-12-21

### Fixed

- 回溯菜单里不出现「回退会话并恢复文件」：组件准入在权限未授权时返回 `waiting_authorization`，`subscribeDecision` 抛 `COMPONENT_NOT_ADMITTED`，插件原先重试 10 秒后静默放弃。重试窗口延长到 30 秒以覆盖宿主准入轮次；失败告警直接说明缺授权时在 `~/.dsh-tui/extension-grants.json` 的 `grants` 下补 `session.rewind.intercept@tui/rewind-prompt` 并重启 dsh-TUI。
- `README.md` 的授权说明给出可复制的 `extension-grants.json` 配置，并说明未授权时不报错、只是菜单里没有文件恢复项，保存后需重启 dsh-TUI。

## [0.7.5] - 2026-12-19

### Fixed

- fork 子会话不再在恢复后补拍 `seq 0` 基线：TUI 子会话继承父会话消息并沿用父 `seq`，子会话「回溯到会话开始」（早于最早继承消息）应回到父/根会话起点基线，而非 fork 点状态。`findSnapshot` 现在忽略旧 journal 中 fork 子会话的 `seq 0` 条目并沿 `parentSession` 链回父会话快照；子会话自身事件快照不受影响。
- 中文、空格、emoji 等路径在恢复时不再被误删（`git ls-tree` 使用 `-z`，不受 `core.quotePath` 转义影响）。
- 超过 `maxFileBytes` 的已有文件不再在回溯时被删除，快照记录跳过的路径；旧 journal 无跳过记录时保守保留。
- `maxFiles` 达到上限后不再用旧快照误删文件：快照写入跳过标记，`findSnapshot` 拒绝早于或等于被跳过消息的边界；回溯边界之后发生的跳过不阻止更早的回溯。
- 空工作区（git 仓库或普通目录）在根会话开始时也拍 `seq 0` 基线，回溯到开始能正确清理之后的文件。
- 恢复操作串入快照链，避免与排队中的快照并发导致快照记录恢复中间态。
- 目录与断链符号链接通过 `lstat` 纳入快照，恢复时不再被误删。
- 删除过期的 `allowStale` 预览分支，确认页与最终恢复严格使用同一快照；旧 journal 兼容行为不变。
- `README.md` 同步说明空目录不入快照、`maxFiles`/`maxFileBytes` 跳过语义、空工作区基线仅根会话拍摄。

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
