# dsh-tui-rewind-files

[![CI](https://github.com/MrMingZhang/dsh-tui-rewind-files/actions/workflows/ci.yml/badge.svg)](https://github.com/MrMingZhang/dsh-tui-rewind-files/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@mrmingzhang/dsh-tui-rewind-files.svg)](https://www.npmjs.com/package/@mrmingzhang/dsh-tui-rewind-files)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
![Node](https://img.shields.io/badge/node-%3E%3D22.15-brightgreen)
![DSH](https://img.shields.io/badge/dsh-%E2%89%A50.3.0--rc.2-blue)

给 **dsh-TUI** 自带的「时间回溯」补上**文件回退**：每条用户消息落盘时和每个回合结束时给工作区拍一份快照，在回溯确认页多出一个模式「回退会话并恢复文件」，把工作区恢复到那条消息发送时的样子。

> 插件本身不发任何网络请求，快照只落在本机 `~/.dsh-tui/rewind-files/`。

## 功能

- **自动快照**：根会话（含恢复会话）启动时拍一张 `seq 0` 的基线（空工作区也落一份空树基线），之后在 `user/message` 与 `turn/end` 事件上生成快照；回溯 fork 出的子会话不单独拍基线。
- **两种工作区**：git 仓库按 `.gitignore` 取跟踪 + 未跟踪文件；普通目录按文件树遍历，始终忽略 `.git`、`node_modules`、`.DS_Store` 和 `ignore` 里的目录名。
- **影子 git 仓库**：每个工作区一份裸仓库，按内容寻址增量提交，提交挂在 `refs/snapshots/<commit>` 上防止被 gc；元数据记在同目录 `journal.jsonl`。
- **回溯确认页预览**：选择模式前先告知「将写回 N 个、删除 M 个文件」，与快照一致时明确提示；只有确认回溯后才真正写盘。
- **回溯 fork 的子会话**：沿会话头的 `parentSession` 链找回父会话的快照；回溯到子会话开始（最早继承消息之前）回到父会话起点基线，而不是 fork 点状态；旧 journal 中 fork 子会话的 `seq 0` 基线会被忽略。
- **自动清理**：按 `keep`（条数）与 `retentionDays`（天数）淘汰旧快照，孤儿对象每小时最多 `git gc` 一次。

## 安装

要求：dsh-TUI 提供 `tuiPluginHost` 与 `tui/rewind-prompt` / `tui/rewind-done` 决策事件接缝（`tui.dsh/v1alpha1`），已验证版本为 `@deepseek-harness-tui/dsh-tui` **0.21.3** + DSH **0.3.0-rc.2**。运行需要 Node **≥ 22.15**（读取会话头用了 `node:zlib` 的 zstd）和 `git`。

```sh
# 从 npm 安装到 TUI profile
dsh plugin --profile dsh-tui add @mrmingzhang/dsh-tui-rewind-files

# 或从 GitHub 源码安装
dsh plugin --profile dsh-tui add github:MrMingZhang/dsh-tui-rewind-files

# 或从本地目录安装
dsh plugin --profile dsh-tui add file:/absolute/path/to/dsh-tui-rewind-files
```

安装后重启 dsh-TUI。插件只适用于 TUI profile，不要装进 web profile。

### 首次使用：授予权限

插件在 `dsh-plugin.json` 里声明了 `session.rewind.intercept`（scope `tui/rewind-prompt`），该权限的默认值是 `deny`。dsh-TUI 启动时用它做组件准入，没有授权时**准入不通过，决策处理器根本不会注册**——表现就是回溯菜单里只有自带的会话回退、没有「回退会话并恢复文件」，也没有报错。授权方式：在 `~/.dsh-tui/extension-grants.json` 里写入

```json
{
  "grants": {
    "dsh-tui-rewind-files": [
      { "name": "session.rewind.intercept", "scope": "tui/rewind-prompt" }
    ]
  },
  "denies": {}
}
```

保存后**重启 dsh-TUI**（准入在一次进程生命周期内只做一轮）。

## 使用

1. 在 dsh-TUI 里对一条消息触发回溯（`/rewind`，或宿主提供的回溯入口）。
2. 回溯确认页会列出模式，选择 **「回退会话并恢复文件」**。
3. 确认后：快照里有的文件被写回该消息发送时的内容，消息之后新增的文件被删除（快照时因 `maxFileBytes` 未收录的文件除外），并提示「已恢复 N 个文件，删除 M 个此后的新文件」。

## 配置

默认值写在 `cordis.patch.yml` 的行配置里：

| 键 | 默认值 | 说明 |
| --- | --- | --- |
| `keep` | `200` | 每个工作区最多保留的快照条数 |
| `retentionDays` | `14` | 超过天数的快照在清理时丢弃 |
| `maxFileBytes` | `5242880`（5 MiB） | 大于该值的文件不进入快照 |
| `maxFiles` | `20000` | 待快照文件数超过该值时**整次放弃**，不拍半张快照 |
| `ignore` | `[]` | 普通目录（非 git 仓库）额外忽略的目录名；`.git`、`node_modules`、`.DS_Store` 永远忽略 |

要改配置，在 `~/.dsh/profiles/dsh-tui/cordis.patch.yml` 里用同一个行 id `rewind-files` 覆盖。`config` 是**整块替换**，未写的键会回到代码默认值而非 `cordis.patch.yml` 里的值，所以请把要保留的键一并写上：

```yaml
- id: rewind-files
  config:
    keep: 100
    retentionDays: 7
    maxFileBytes: 5242880
    maxFiles: 20000
    ignore:
      - dist
      - coverage
```

环境变量（主要给测试用）：

- `DSH_REWIND_FILES_HOME`：快照存储根目录，默认 `~/.dsh-tui/rewind-files`
- `DSH_REWIND_FILES_SESSIONS`：会话目录根，用于解析 `parentSession`，默认 `~/.dsh/sessions`

## 数据与限制

- 快照存储在 `~/.dsh-tui/rewind-files/<sha1(工作区路径) 前 16 位>/`：`repo.git`（裸仓库）、`journal.jsonl`、`manifest.json`。
- **不是完整备份**：超过 `maxFileBytes` 的文件、被 `.gitignore` 忽略的文件（git 仓库内）、`node_modules` / `.git` 不会进入快照；恢复时删的是「快照里没有、当前工作区里仍有」的文件（同样受忽略规则约束）；快照时因超过 `maxFileBytes` 未收录的原有文件记在 journal 的 `skipped` 字段，恢复时不删（旧条目没有该字段时，当前大小仍超过 `maxFileBytes` 的文件也不删，宁可留下也不误删）。旧条目下新建的符号链接也保守保留（不删）。
- 符号链接（指向文件、目录或悬空目标）会被快照保留；空目录不纳入快照，恢复空树基线时只清理本次删文件后变空的目录链（原本就空、或回溯前已为空且未被本次删除涉及的目录保留）。
- 快照失败只写日志告警，不阻塞会话；文件数超过 `maxFiles` 时该次快照整体跳过，并写一条跳过标记；回溯目标范围内命中该标记时确认页不再显示文件恢复模式，确认后也仍会拒绝并提示「没有可用的文件快照，工作区未改动」。
- 恢复会用快照覆盖当前内容，**不保留消息之后的手工编辑**（预览里会明确告知数量）；建议在确认前看一眼预览。
- 快照是异步、串行落盘的（`chain`），可能落后于极快发生的下一次输入；每个事件按 `seq` 记录，回溯定位用「该消息或其之前最近一份快照」；回溯到会话开始时边界比第一条消息还小，退回链上最早的一份（空工作区的根会话开始时也会落 `seq 0` 空树基线）；候选快照与目标边界之间有 `maxFiles` 跳过标记时拒绝恢复。

## 开发

```sh
# 自检：git 仓库 / 普通目录 / 保留策略 / 大小上限 / maxFiles / 预览 / 会话链
node index.js
# 或
npm test

# 速度基准（默认 500/5000/20000 文件）
npm run bench
```

零运行时依赖，只用 Node 内置模块与系统 `git`。

## 许可证

[MIT](LICENSE)
