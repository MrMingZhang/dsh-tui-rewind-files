/**
 * dsh-tui-rewind-files — 给 dsh-TUI 自带的「时间回溯」补上文件回退。
 *
 * 会话启动时拍一张基线，之后每条用户消息落盘时、以及每个回合结束时，用影子
 * git 仓库（~/.dsh-tui/rewind-files/）打一份快照：git 仓库按 .gitignore 取跟踪+未跟踪文件，
 * 普通目录按文件树走。
 * 回溯时多出一个模式「回退会话并恢复文件」：把文件恢复到那条消息发送时的
 * 内容，并删掉此后新增的文件。快照按 keep（条数）和 retentionDays（天数）
 * 定期清理，孤儿对象随清理跑一次 git gc。
 *
 * 接缝：DecisionEvents `tui/rewind-prompt` / `tui/rewind-done`；
 * 需要 grant `session.rewind.intercept@tui/rewind-prompt`。
 */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, existsSync } from 'node:fs'
import { lstat, mkdir, opendir, readFile, readdir, rm, rmdir, symlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { createZstdDecompress, zstdCompressSync } from 'node:zlib'

const exec = promisify(execFile)
const MODE_ID = 'rewind-files'
const MAX_BUFFER = 64 * 1024 * 1024
const DAY = 24 * 60 * 60 * 1000

const git = (args, options = {}) => exec('git', args, { maxBuffer: MAX_BUFFER, ...options })

function storeOf(cwd) {
  const root = process.env.DSH_REWIND_FILES_HOME ?? join(homedir(), '.dsh-tui', 'rewind-files')
  const dir = join(root, createHash('sha1').update(cwd).digest('hex').slice(0, 16))
  return { dir, gitDir: join(dir, 'repo.git'), journal: join(dir, 'journal.jsonl') }
}

function ignoreSet(config) {
  const extra = Array.isArray(config) ? config : []
  return new Set(['.git', 'node_modules', '.DS_Store', ...extra])
}

/** git 的视角（尊重 .gitignore），非仓库时 undefined。 */
async function gitFiles(cwd, limit) {
  try {
    const { stdout } = await git(['-C', cwd, 'ls-files', '-co', '--exclude-standard', '-z'])
    const files = stdout.split('\0').filter(Boolean)
    return { files, truncated: files.length > limit }
  } catch {
    return undefined
  }
}

async function walkFiles(root, ignore, limit) {
  const files = []
  const pending = ['']
  while (pending.length > 0) {
    const rel = pending.pop()
    let dir
    try {
      dir = await opendir(join(root, rel))
    } catch {
      continue
    }
    for await (const entry of dir) {
      if (ignore.has(entry.name)) continue
      const child = rel === '' ? entry.name : `${rel}/${entry.name}`
      if (entry.isDirectory()) pending.push(child)
      else if (entry.isFile() || entry.isSymbolicLink()) {
        files.push(child)
        if (files.length > limit) return { files, truncated: true }
      }
    }
  }
  return { files, truncated: false }
}

/** 待快照的文件：git 仓库走 git，普通目录走文件树；超过上限就整体放弃。 */
async function workspaceFiles(cwd, ignore, limit) {
  return (await gitFiles(cwd, limit)) ?? walkFiles(cwd, ignore, limit)
}

/** 过滤掉已消失和超大的文件，返回 path/stat 签名（增量快照用）与因超限未收录的路径。 */
async function presentEntries(cwd, files, maxBytes) {
  const skipped = []
  const out = await mapLimit(files, 32, async (file) => {
    try {
      const info = await lstat(join(cwd, file))
      // 符号链接（文件/目录/断链）按条目录入、不做大小过滤：git 能原样存 symlink blob。
      if (info.isSymbolicLink()) return { path: file, sig: `link:${info.size}:${info.mtimeMs}` }
      if (!info.isFile()) return undefined
      if (info.size > maxBytes) {
        // 记下超限路径：恢复时不能把它当成「快照之后新增」的文件删掉。
        skipped.push(file)
        return undefined
      }
      return { path: file, sig: `${info.size}:${info.mtimeMs}` }
    } catch {
      // 快照期间被删/移走：跳过
      return undefined
    }
  })
  return { entries: out.filter(Boolean), skipped: skipped.sort() }
}

/** cwd 是否可枚举：读不到时不能把「没有文件」当成空工作区，否则空树快照会把目录清空。 */
async function canList(dir) {
  try {
    const handle = await opendir(dir)
    await handle.close()
    return true
  } catch {
    return false
  }
}

/** path → stat 签名；读不到就返回 undefined，调用方退回全量快照。 */
async function readManifest(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'))
  } catch {
    return undefined
  }
}

/** 限并发 map：顺序 stat 两万个文件要 ~9 秒，并发后不到 1 秒。 */
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length)
  let next = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next
      next += 1
      out[index] = await fn(items[index], index)
    }
  })
  await Promise.all(workers)
  return out
}

async function readJournal(journal) {
  try {
    const text = await readFile(journal, 'utf8')
    return text.split('\n').filter(Boolean).map((line) => {
      try {
        return JSON.parse(line)
      } catch {
        return undefined
      }
    }).filter((entry) => entry !== undefined)
  } catch {
    return []
  }
}

/** 清理后被丢弃的旧提交不可达，顺手 gc 一次（每小时最多一次）。 */
async function maybeGc({ dir, gitDir }, dropped) {
  if (dropped === 0) return
  const stamp = join(dir, '.last-gc')
  try {
    const last = Number(await readFile(stamp, 'utf8'))
    if (Number.isFinite(last) && Date.now() - last < 60 * 60 * 1000) return
  } catch {
    // 没有时间戳：照常 gc
  }
  await git(['--git-dir', gitDir, 'gc', '--quiet', '--prune=now']).catch(() => {})
  await writeFile(stamp, String(Date.now()))
}

/** 落一条 journal 记录（快照或「跳过快照」标记），顺带执行 keep/retention 与 refs 清理。 */
async function recordEntry(store, history, entry, options) {
  const { gitDir, journal } = store
  const cutoff = Date.now() - options.retentionDays * DAY
  const kept = [...history, entry].filter((item) => item.at >= cutoff).slice(-options.keep)
  for (const item of history) {
    if (!item.commit || kept.some((next) => next.commit === item.commit)) continue
    await git(['--git-dir', gitDir, 'update-ref', '-d', `refs/snapshots/${item.commit}`]).catch(() => {})
  }
  await writeFile(journal, `${kept.map((item) => JSON.stringify(item)).join('\n')}\n`)
  await maybeGc(store, history.length + 1 - kept.length)
  return kept
}

async function takeSnapshot(cwd, sessionId, seq, options) {
  const store = storeOf(cwd)
  const { dir, gitDir, journal } = store
  await mkdir(dir, { recursive: true })
  const history = await readJournal(journal)
  // 没有 commit 的条目是「跳过快照」标记，只用来挡住更旧的快照，不能当增量基线。
  const prev = history.filter((entry) => entry.commit).at(-1)
  // 文件数超上限就整体放弃：半张快照的回溯会把它没收录的文件当“新增”删掉。
  // 但要留一条标记，findSnapshot 见到它就不会退到更旧的快照去恢复。
  const { files: listed, truncated } = await workspaceFiles(cwd, options.ignore, options.maxFiles)
  if (truncated) {
    await recordEntry(store, history, { sessionId, seq, at: Date.now(), skipped: 'too-many-files' }, options)
    return 'too-many-files'
  }
  const { entries, skipped } = await presentEntries(cwd, listed, options.maxFileBytes)
  // 空工作区也要落一份空树基线，「回溯到会话开始」才能把第一回合新建的文件删掉；
  // 但 cwd 读不到时不能当成空工作区，否则一张空树会把整个目录清空。
  if (entries.length === 0 && !(await canList(cwd))) return 'cwd-unreadable'
  if (!existsSync(gitDir)) await git(['init', '--quiet', '--bare', gitDir])

  const pathsFile = join(dir, `paths-${process.pid}-${Date.now()}.tmp`)
  const manifestFile = join(dir, 'manifest.json')
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 'dsh-tui-rewind-files',
    GIT_AUTHOR_EMAIL: 'rewind-files@localhost',
    GIT_COMMITTER_NAME: 'dsh-tui-rewind-files',
    GIT_COMMITTER_EMAIL: 'rewind-files@localhost',
  }
  const manifest = prev ? await readManifest(manifestFile) : undefined
  const sigs = new Map(entries.map((entry) => [entry.path, entry.sig]))

  // 全量：空索引 + 所有文件。增量：从上一份快照的树起步，只 add 改动过的路径——
  // 让 git 只 stat 少量文件（两万个文件让 git 逐个当天 stat 是 8 秒级，增量是百毫秒级）。
  const commitSnapshot = async (delta) => {
    const allPaths = entries.map((entry) => entry.path)
    const changed = delta ? allPaths.filter((file) => manifest[file] !== sigs.get(file)) : allPaths
    const removed = delta ? Object.keys(manifest).filter((file) => !sigs.has(file)) : []
    await git(['--git-dir', gitDir, '--work-tree', cwd, 'read-tree', delta ? prev.commit : '--empty'], { cwd, env })
    if (changed.length > 0) {
      await writeFile(pathsFile, `${changed.join('\0')}\0`)
      await git(['--git-dir', gitDir, '--work-tree', cwd, 'add', '--force', '--pathspec-from-file', pathsFile, '--pathspec-file-nul'], { cwd, env })
    }
    if (removed.length > 0) {
      await writeFile(pathsFile, `${removed.join('\0')}\0`)
      // update-index --stdin 会一直等 stdin；git rm --cached 支持从文件读 pathspec。
      await git(['--git-dir', gitDir, '--work-tree', cwd, 'rm', '--cached', '--ignore-unmatch', '--pathspec-from-file', pathsFile, '--pathspec-file-nul', '--quiet'], { cwd, env })
    }
    const { stdout: treeOut } = await git(['--git-dir', gitDir, 'write-tree'], { cwd, env })
    const { stdout: commitOut } = await git(['--git-dir', gitDir, 'commit-tree', treeOut.trim(), '-m', `snapshot ${seq}`], { cwd, env })
    const commit = commitOut.trim()
    // 提交靠 ref 保活，否则定时 gc 会把还要用的快照全当垃圾清掉。
    await git(['--git-dir', gitDir, 'update-ref', `refs/snapshots/${commit}`, commit], { cwd })
    return commit
  }

  try {
    let commit
    let delta = prev !== undefined && manifest !== undefined
    try {
      commit = await commitSnapshot(delta)
    } catch (error) {
      if (!delta) throw error
      delta = false
      commit = await commitSnapshot(false)
    }
    await writeFile(manifestFile, JSON.stringify(Object.fromEntries(sigs)))
    const kept = await recordEntry(store, history, {
      commit, sessionId, seq, at: Date.now(), files: entries.length,
      // 新条目总是带 skipped（可为空数组）：旧条目靠“有没有这个字段”走保守分支；
      // 空数组明确表示快照时没有超限文件，快照之后新建的大文件回溯时照删。
      skipped,
    }, options)
    if (!delta) await ensureRefs(gitDir, cwd, kept)
  } finally {
    await rm(pathsFile, { force: true })
  }
}

/** 会话头里的 parentSession：回溯会 fork 子会话，子会话沿用父会话的事件 seq。 */
const headerCache = new Map()
const sessionsRoot = () => process.env.DSH_REWIND_FILES_SESSIONS ?? join(homedir(), '.dsh', 'sessions')

async function readSessionHeader(sessionId) {
  let spaces
  try {
    spaces = await readdir(sessionsRoot())
  } catch {
    return undefined
  }
  for (const space of spaces) {
    const file = join(sessionsRoot(), space, sessionId, 'session.v4.jsonl.zstd')
    if (!existsSync(file)) continue
    try {
      const stream = createReadStream(file).pipe(createZstdDecompress())
      const chunks = []
      for await (const chunk of stream) {
        const nl = chunk.indexOf(10)
        if (nl >= 0) {
          chunks.push(chunk.subarray(0, nl))
          return JSON.parse(Buffer.concat(chunks).toString('utf8'))
        }
        chunks.push(chunk)
      }
      stream.destroy()
    } catch {
      return undefined
    }
  }
  return undefined
}

/** [sessionId, parentSession, grandParent, ...]；header 读不到就到此为止。 */
async function sessionChain(sessionId) {
  const chain = []
  const seen = new Set()
  let id = sessionId
  while (id && !seen.has(id)) {
    seen.add(id)
    chain.push(id)
    if (!headerCache.has(id)) {
      const header = await readSessionHeader(id)
      if (header === undefined) break
      headerCache.set(id, typeof header.parentSession === 'string' ? header.parentSession : '')
    }
    id = headerCache.get(id)
  }
  return chain
}

/**
 * 该会话（含回溯 fork 出的祖先会话）在 seq 之前最近的一份快照；同 seq 取离当前会话更近的。
 * 旧 journal 里 fork 子会话的 seq 0 基线（恢复后的状态）会被忽略：子会话的「会话开始」以父/祖先快照为准。
 */
async function findSnapshot(cwd, sessionId, seq) {
  const entries = await readJournal(storeOf(cwd).journal)
  const chain = await sessionChain(sessionId)
  let best
  let bestRank = Number.POSITIVE_INFINITY
  for (const entry of entries) {
    if (!entry.commit) continue
    // fork 子会话的 seq 0 基线不代表会话开始（旧 journal 兼容）；header 里 parentSession 非空才算 fork。
    if (entry.seq === 0 && headerCache.get(entry.sessionId)) continue
    const rank = chain.indexOf(entry.sessionId)
    if (rank < 0 || entry.seq > seq) continue
    if (best === undefined || entry.seq > best.seq || (entry.seq === best.seq && rank < bestRank)) {
      best = entry
      bestRank = rank
    }
  }
  // 回溯到「会话开始」时 boundary 比第一条消息的 seq 还小，一份都命中不了；退到链上最早的一份。
  // ponytail: 会话开始后、第一条消息前若有编辑器改动，恢复不到那一刻，这是能拿到的最好结果。
  const ranked = entries
    .filter((entry) => entry.commit && chain.includes(entry.sessionId) && !(entry.seq === 0 && headerCache.get(entry.sessionId)))
    .sort((a, b) => a.seq - b.seq || chain.indexOf(a.sessionId) - chain.indexOf(b.sessionId))
  const candidate = best ?? ranked[0]
  if (!candidate) return undefined
  // 候选之后、目标边界之内有过「跳过快照」（工作区文件太多没拍成），候选就比目标时刻更旧：
  // 拿它恢复会把快照之后新增的文件当垃圾删掉，所以拒绝恢复；比边界更晚的标记与这次回溯无关。
  // ponytail: 只比较链上标记的 seq；宁可少恢复一次也不误删文件。
  const skippedAfter = entries.some(
    (entry) => entry.skipped === 'too-many-files' && chain.includes(entry.sessionId)
      && entry.seq > candidate.seq && entry.seq <= seq,
  )
  if (skippedAfter) return undefined
  return candidate
}

/** 快照树里的路径集合；-z 输出 NUL 分隔的原始字节，避开 core.quotePath 对中文/空格路径的转义。 */
async function snapshotPaths(gitDir, commit) {
  const { stdout } = await git(['--git-dir', gitDir, 'ls-tree', '-r', '-z', '--name-only', commit])
  return new Set(stdout.split('\0').filter(Boolean))
}

/** 恢复时要删的当前文件：不在快照树里，也不是快照时因超限未收录的。 */
async function removableFiles(cwd, entry, options, snapshotFiles) {
  const { files: current } = await workspaceFiles(cwd, options.ignore, Number.POSITIVE_INFINITY)
  const skipped = Array.isArray(entry.skipped) ? new Set(entry.skipped) : undefined
  const out = []
  for (const file of current) {
    if (snapshotFiles.has(file)) continue
    if (skipped !== undefined) {
      if (!skipped.has(file)) out.push(file)
      continue
    }
    // ponytail: 旧条目没记超限文件，按当前大小保守保留——宁可留下也不误删；符号链接一律保留。
    try {
      const info = await lstat(join(cwd, file))
      if (!info.isSymbolicLink() && info.size <= options.maxFileBytes) out.push(file)
    } catch {
      // 读不到就留着
    }
  }
  return out
}

/**
 * 删掉因恢复而变空的目录：只沿被删文件的祖先往上清。
 * 原本为空且从未被写入的目录不会被碰到；基线时为空、之后写入过文件又被删空的目录会被一并清掉。
 */
async function pruneEmptyDirs(cwd, files) {
  const dirs = [...new Set(files.map((file) => dirname(file)))].sort((a, b) => b.length - a.length)
  for (const dir of dirs) {
    let rel = dir
    while (rel !== '' && rel !== '.') {
      try {
        await rmdir(join(cwd, rel))
      } catch {
        break // 非空或不存在：这条目录链到此为止
      }
      rel = dirname(rel)
    }
  }
}

/** 把工作区放回某份快照，并删掉此后新增的文件。 */
async function restore(cwd, entry, options) {
  const { gitDir } = storeOf(cwd)
  const { overwrite } = await previewRestore(cwd, entry, options)
  const snapshotFiles = await snapshotPaths(gitDir, entry.commit)
  // 空树快照（会话开始时工作区为空）没有 pathspec 可 checkout，直接删当前文件即可。
  if (snapshotFiles.size > 0) {
    await git(['--git-dir', gitDir, '--work-tree', cwd, 'checkout', entry.commit, '--', '.'], { cwd })
  }
  const removable = await removableFiles(cwd, entry, options, snapshotFiles)
  let removed = 0
  for (const file of removable) {
    await rm(join(cwd, file), { force: true })
    removed += 1
  }
  if (snapshotFiles.size === 0) await pruneEmptyDirs(cwd, removable)
  return { restored: overwrite, removed }
}
/** 旧版本留下的快照没有 ref，补一遍，否则定时 gc 会把它们当不可达对象清掉。 */
async function ensureRefs(gitDir, cwd, entries) {
  let known = new Set()
  try {
    const { stdout } = await git(['--git-dir', gitDir, 'for-each-ref', '--format=%(refname)', 'refs/snapshots'])
    known = new Set(stdout.split('\n').filter(Boolean))
  } catch {
    // 读不到就逐个补，update-ref 本身幂等
  }
  for (const entry of entries) {
    if (!entry.commit) continue
    const ref = `refs/snapshots/${entry.commit}`
    if (known.has(ref)) continue
    await git(['--git-dir', gitDir, 'update-ref', ref, entry.commit], { cwd }).catch(() => {})
  }
}

/** 预估恢复会写回几个、删几个（用临时 index 比工作区，不写任何文件）。 */
async function previewRestore(cwd, entry, options) {
  const { gitDir } = storeOf(cwd)
  const snapshotFiles = await snapshotPaths(gitDir, entry.commit)
  const remove = (await removableFiles(cwd, entry, options, snapshotFiles)).length
  const tmpIndex = join(gitDir, `preview-${process.pid}-${Date.now()}`)
  try {
    const env = { ...process.env, GIT_INDEX_FILE: tmpIndex }
    await git(['--git-dir', gitDir, 'read-tree', entry.commit], { cwd, env })
    // read-tree 写进去的条目没有 stat 信息，diff-files 会把它们全报成改动。
    // refresh 先按内容过一遍，退出码 1 表示确实有差异，这里忽略。
    await git(['--git-dir', gitDir, '--work-tree', cwd, 'update-index', '--refresh', '-q'], { cwd, env }).catch(() => {})
    // diff-files 只比 index 和工作区。不能用 git status：影子仓库没有 HEAD，
    // status 会把 index 里的每个文件都报成 A（新增），数量直接爆成全仓文件数。
    const { stdout: changed } = await git(['--git-dir', gitDir, '--work-tree', cwd, 'diff-files', '--name-only', '-z'], { cwd, env })
    return { overwrite: changed.split('\0').filter(Boolean).length, remove }
  } finally {
    await rm(tmpIndex, { force: true })
  }
}

export const name = 'dsh-tui-rewind-files'
export const inject = ['tuiPluginHost']

/** 给 bench.js 用的内部入口；插件运行时不需要。 */
export const internals = { storeOf, takeSnapshot, findSnapshot, restore, previewRestore }

export function apply(ctx, config = {}) {
  const options = {
    keep: Number.isInteger(config?.keep) && config.keep > 0 ? config.keep : 200,
    retentionDays: Number.isFinite(config?.retentionDays) && config.retentionDays > 0 ? config.retentionDays : 14,
    maxFileBytes: Number.isFinite(config?.maxFileBytes) && config.maxFileBytes > 0 ? config.maxFileBytes : 5 * 1024 * 1024,
    maxFiles: Number.isInteger(config?.maxFiles) && config.maxFiles > 0 ? config.maxFiles : 20000,
    ignore: ignoreSet(config?.ignore),
  }
  let chain = Promise.resolve()

  // 会话启动：根会话（含恢复会话）先拍一张 seq 0 的基线。回溯到「会话开始」的 boundary 比第一条
  // 消息还小，没有这张基线就命中不到快照，文件恢复会被整段跳过。已有该会话的快照
  // （恢复会话）就不再重拍。回溯 fork 出的子会话不拍：它的边界由 parentSession 链回
  // 父/祖先会话的快照，fork 点状态不等于「会话开始」。
  ctx.on('session/created', (session) => {
    const cwd = session?.header?.cwd
    const sessionId = String(session?.id ?? '')
    if (!cwd || !sessionId || session?.header?.parentSession) return
    chain = chain.then(async () => {
      const history = await readJournal(storeOf(cwd).journal)
      if (history.some((entry) => entry.sessionId === sessionId)) return
      const skipped = await takeSnapshot(cwd, sessionId, 0, options)
      if (skipped) ctx.logger?.warn('dsh-tui-rewind-files: 基线快照跳过（%s）', skipped)
    }).catch((error) => {
      ctx.logger?.warn('dsh-tui-rewind-files: baseline snapshot failed: %o', error)
    })
  })

  ctx.on('session/event', (session, event) => {
    // user/message：回合开始前的内容，覆盖第一回合；turn/end：回合收尾后的内容，
    // 已经跑完全部工具调用，不受快照异步写入的时间差影响。
    if (event?.type !== 'user/message' && event?.type !== 'turn/end') return
    const cwd = session?.header?.cwd ?? process.cwd()
    const sessionId = String(session?.id ?? '')
    const seq = Number(event.seq)
    if (!cwd || !sessionId || !Number.isFinite(seq)) return
    chain = chain.then(async () => {
      const skipped = await takeSnapshot(cwd, sessionId, seq, options)
      if (skipped) ctx.logger?.warn('dsh-tui-rewind-files: 跳过快照（%s）：回溯不会提供文件恢复', skipped)
    }).catch((error) => {
      ctx.logger?.warn('dsh-tui-rewind-files: snapshot failed: %o', error)
    })
  })

  const register = (host) => {
    host.subscribeDecision(ctx, 'tui/rewind-prompt', async (payload) => {
      const cwd = String(payload?.cwd ?? '')
      const sessionId = String(payload?.sessionId ?? '')
      const seq = Number(payload?.seq)
      if (!cwd || !Number.isFinite(seq)) return undefined
      // 被 maxFiles 跳过标记挡住时这里返回 undefined，宿主就不显示文件恢复模式；
      // done 侧仍会严格判定一次，作为确认后拒绝的兜底。
      const entry = await findSnapshot(cwd, sessionId, seq)
      if (!entry) return undefined
      const { overwrite, remove: removeCount } = await previewRestore(cwd, entry, options)
      const change = overwrite + removeCount === 0
        ? '工作区已与快照一致'
        : `将写回 ${overwrite} 个、删除 ${removeCount} 个文件（含消息之后的编辑器改动）`
      return {
        modes: [{
          id: MODE_ID,
          label: '回退会话并恢复文件',
          description: `工作区回到该消息发送时（${new Date(entry.at).toLocaleTimeString()}）：${change}；快照收录 ${entry.files} 个文件`,
        }],
      }
    })

    host.subscribeDecision(ctx, 'tui/rewind-done', async (payload) => {
      const cwd = String(payload?.cwd ?? '')
      const sessionId = String(payload?.sourceSessionId ?? '')
      const seq = Number(payload?.boundarySeq)
      const mode = payload?.mode
      // 找快照、恢复都排进 chain：restore 直接跑会和排队中的快照并发，
      // 让快照拍下恢复中间态，把「消息发出时」的 tree 记成恢复后的旧内容。
      const task = chain.then(async () => {
        let summary
        if (mode === MODE_ID) {
          summary = '没有可用的文件快照，工作区未改动'
          if (cwd && Number.isFinite(seq)) {
            const entry = await findSnapshot(cwd, sessionId, seq)
            if (entry) {
              const { restored, removed } = await restore(cwd, entry, options)
              summary = `已恢复 ${restored} 个文件${removed > 0 ? `，删除 ${removed} 个此后的新文件` : ''}`
            }
          }
        }
        return summary
      })
      // 链上一次失败不能让后续快照全部挂掉。
      chain = task.then(() => {}, () => {})
      return task
    })
  }

  // 等待 tuiPluginHost 与本组件身份准入就绪后再注册决策处理器；
  // 准入尚未完成时重试，最终失败也只告警，避免拖垮 TUI 启动。
  let attempts = 0
  const bind = () => {
    const host = ctx.get('tuiPluginHost', false)
    if (!host) {
      if (++attempts > 120) return ctx.logger?.warn('dsh-tui-rewind-files: tuiPluginHost 未挂载（dsh-tui patch 旧？），插件停用')
      return setTimeout(bind, 500)
    }
    try {
      register(host)
    } catch (error) {
      // 准入由宿主在启动时串行完成（dsh-tui 自身重试约 20s），给足窗口再放弃。
      if (error?.code === 'COMPONENT_NOT_ADMITTED' && attempts < 120) {
        attempts += 1
        return setTimeout(bind, 250)
      }
      ctx.logger?.warn(
        'dsh-tui-rewind-files: 决策处理器注册失败（%s），回溯菜单不会出现文件恢复项；' +
          '若为 COMPONENT_NOT_ADMITTED，通常是缺授权：在 ~/.dsh-tui/extension-grants.json 的 grants 下为 ' +
          'dsh-tui-rewind-files 加 { "name": "session.rewind.intercept", "scope": "tui/rewind-prompt" } 后重启 dsh-TUI',
        error?.code ?? error
      )
    }
  }
  bind()
}

/** 可运行自检：git 仓库 / 普通目录 / 过期清理。 */
async function selfCheck() {
  const { mkdtemp, readFile: read } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const base = await mkdtemp(join(tmpdir(), 'rewind-files-'))
  process.env.DSH_REWIND_FILES_HOME = join(base, 'store')
  const options = { keep: 200, retentionDays: 14, maxFileBytes: 5 * 1024 * 1024, ignore: ignoreSet() }

  // 1) git 仓库
  const repo = join(base, 'repo')
  await mkdir(repo, { recursive: true })
  await git(['init', '--quiet', repo])
  await writeFile(join(repo, 'a.txt'), 'one\n')
  await writeFile(join(repo, 'b.txt'), 'keep\n')
  await takeSnapshot(repo, 's1', 10, options)
  await writeFile(join(repo, 'a.txt'), 'two\n')
  await writeFile(join(repo, 'c.txt'), 'new\n')
  const repoEntry = await findSnapshot(repo, 's1', 10)
  if (!repoEntry) throw new Error('git: snapshot not found')
  const undo = await restore(repo, repoEntry, options)
  if (undo.restored !== 1 || undo.removed !== 1) throw new Error(`git: restore counts ${JSON.stringify(undo)}`)
  if ((await read(join(repo, 'a.txt'), 'utf8')) !== 'one\n') throw new Error('git: a.txt not restored')
  if (await read(join(repo, 'c.txt'), 'utf8').catch(() => 'missing') !== 'missing') throw new Error('git: c.txt should be gone')

  // 2) 普通目录（非 git）
  const plain = join(base, 'plain')
  await mkdir(join(plain, 'sub'), { recursive: true })
  await writeFile(join(plain, 'sub', 'x.txt'), 'old\n')
  await writeFile(join(plain, 'y.txt'), 'y\n')
  await takeSnapshot(plain, 's2', 5, options)
  await writeFile(join(plain, 'sub', 'x.txt'), 'changed\n')
  await writeFile(join(plain, 'z.txt'), 'extra\n')
  const plainEntry = await findSnapshot(plain, 's2', 5)
  if (!plainEntry) throw new Error('plain: snapshot not found')
  await restore(plain, plainEntry, options)
  if ((await read(join(plain, 'sub', 'x.txt'), 'utf8')) !== 'old\n') throw new Error('plain: x.txt not restored')
  if (await read(join(plain, 'z.txt'), 'utf8').catch(() => 'missing') !== 'missing') throw new Error('plain: z.txt should be gone')

  // 3) 过期清理：写一条 30 天前的日志，触发快照时顺手剪掉
  const { journal } = storeOf(plain)
  const stale = JSON.stringify({ commit: plainEntry.commit, sessionId: 'old', seq: 1, at: Date.now() - 30 * DAY, files: 2 })
  await writeFile(journal, `${stale}\n${JSON.stringify(plainEntry)}\n`)
  await takeSnapshot(plain, 's3', 9, options)
  if (await findSnapshot(plain, 'old', 1)) throw new Error('retention: stale entry survived')

  // 4) 超大文件不进快照
  await writeFile(join(plain, 'big.bin'), Buffer.alloc(64))
  const tiny = { ...options, maxFileBytes: 8 }
  await takeSnapshot(plain, 's4', 12, tiny)
  const afterTiny = await findSnapshot(plain, 's4', 12)
  if (!afterTiny || afterTiny.files > 3) throw new Error(`size cap: expected small tree, got ${afterTiny?.files}`)
  if (!Array.isArray(afterTiny?.skipped) || !afterTiny.skipped.includes('big.bin')) throw new Error('size cap: oversized path not recorded')
  await restore(plain, afterTiny, tiny)
  if (!existsSync(join(plain, 'big.bin'))) throw new Error('size cap: oversized file was deleted by restore')
  // 旧条目没有 skipped 字段：按当前大小保守保留，不把边界时就有的大文件当新增删掉。
  await writeFile(join(plain, 'big2.bin'), Buffer.alloc(64))
  const legacyPreview = await previewRestore(plain, { ...afterTiny, skipped: undefined }, tiny)
  if (legacyPreview.remove !== 0) throw new Error(`size cap: legacy entry would remove big files ${JSON.stringify(legacyPreview)}`)
  await rm(join(plain, 'big2.bin'), { force: true })
  // 新条目即使没有超大文件也要落 skipped: []，否则快照后新建的大文件会被当成旧文件留下。
  await rm(join(plain, 'big.bin'), { force: true })
  await takeSnapshot(plain, 's4', 20, tiny)
  const cleanSkipped = await findSnapshot(plain, 's4', 20)
  if (!Array.isArray(cleanSkipped?.skipped) || cleanSkipped.skipped.length !== 0) throw new Error(`size cap: empty skipped not recorded ${JSON.stringify(cleanSkipped?.skipped)}`)
  await writeFile(join(plain, 'big-new.bin'), Buffer.alloc(64))
  await restore(plain, cleanSkipped, tiny)
  if (existsSync(join(plain, 'big-new.bin'))) throw new Error('size cap: new oversized file survived restore')

  // 5) 文件数超上限：整体放弃，不拍半张快照
  const crowded = join(base, 'crowded')
  await mkdir(crowded, { recursive: true })
  await writeFile(join(crowded, 'a.txt'), 'a\n')
  await writeFile(join(crowded, 'b.txt'), 'b\n')
  await takeSnapshot(crowded, 's5', 0, options)
  const capped = await takeSnapshot(crowded, 's5', 8, { ...options, maxFiles: 1 })
  if (capped !== 'too-many-files') throw new Error(`maxFiles: expected skip, got ${capped}`)
  // 标记落在目标边界之后（8 > 3）：与这次回溯无关，仍可恢复 seq0。
  if ((await findSnapshot(crowded, 's5', 3))?.seq !== 0) throw new Error('maxFiles: marker after boundary blocked restore')
  // 标记条目不能打断增量快照的基线。
  await writeFile(join(crowded, 'c.txt'), 'c\n')
  await takeSnapshot(crowded, 's5', 12, options)
  const crowdedTree = async (entry) => [...await snapshotPaths(storeOf(crowded).gitDir, entry.commit)].sort().join(',')
  if (await crowdedTree(await findSnapshot(crowded, 's5', 12)) !== 'a.txt,b.txt,c.txt') throw new Error('maxFiles: marker broke delta snapshot')
  // 标记落在候选快照（12）与目标边界（19）之间：必须拒绝，免得拿旧快照删文件。
  await writeFile(join(crowded, 'd.txt'), 'd\n')
  const cappedAgain = await takeSnapshot(crowded, 's5', 16, { ...options, maxFiles: 1 })
  if (cappedAgain !== 'too-many-files') throw new Error(`maxFiles: expected second skip, got ${cappedAgain}`)
  if (await findSnapshot(crowded, 's5', 19)) throw new Error('maxFiles: marker within boundary must block restore')

  // 6) 增量快照：只 add 改动的路径，树仍要完整（未改的留下、删掉的移除、新增的进入）
  const delta = join(base, 'delta')
  await mkdir(delta, { recursive: true })
  await writeFile(join(delta, 'a.txt'), 'a1\n')
  await writeFile(join(delta, 'b.txt'), 'b1\n')
  await takeSnapshot(delta, 's6', 30, options)
  await writeFile(join(delta, 'b.txt'), 'b2\n')
  await rm(join(delta, 'a.txt'))
  await writeFile(join(delta, 'c.txt'), 'c1\n')
  await takeSnapshot(delta, 's6', 31, options)
  const treeOf = async (entry) => [...await snapshotPaths(storeOf(delta).gitDir, entry.commit)].sort().join(',')
  if (await treeOf(await findSnapshot(delta, 's6', 30)) !== 'a.txt,b.txt') throw new Error('delta snapshot 1: wrong tree')
  const preview = await internals.previewRestore(delta, await findSnapshot(delta, 's6', 30), options)
  if (preview.overwrite !== 2 || preview.remove !== 1) throw new Error(`previewRestore: wrong counts ${JSON.stringify(preview)}`)
  if (await treeOf(await findSnapshot(delta, 's6', 31)) !== 'b.txt,c.txt') throw new Error('delta snapshot 2: wrong tree')
  const clean = await internals.previewRestore(delta, await findSnapshot(delta, 's6', 31), options)
  if (clean.overwrite !== 0 || clean.remove !== 0) throw new Error(`previewRestore clean: ${JSON.stringify(clean)}`)

  // 7) 回溯 fork 的子会话：快照记在父会话名下，按 session header 的 parentSession 链找回
  const sessions = join(base, 'sessions')
  const childDir = join(sessions, '--ws--', 'child')
  await mkdir(childDir, { recursive: true })
  const header = JSON.stringify({ type: 'session', version: 4, id: 'child', parentSession: 's6' })
  await writeFile(join(childDir, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(`${header}\n{}\n`)))
  process.env.DSH_REWIND_FILES_SESSIONS = sessions
  try {
    const inherited = await findSnapshot(delta, 'child', 30)
    if (!inherited || inherited.sessionId !== 's6' || inherited.seq !== 30) throw new Error(`session chain: wrong snapshot ${JSON.stringify(inherited)}`)
    // 回溯到会话开始：boundary 小于链上所有快照的 seq，要退到最早的一份，而不是什么都不返回。
    const start = await findSnapshot(delta, 'child', 4)
    if (!start || start.sessionId !== 's6' || start.seq !== 30) throw new Error(`session start: wrong snapshot ${JSON.stringify(start)}`)
    // 旧 journal 兼容：fork 子会话曾拍过 seq 0 基线，必须被忽略，「会话开始」仍回到祖先基线。
    await takeSnapshot(delta, 'child', 0, options)
    const legacyStart = await findSnapshot(delta, 'child', 4)
    if (!legacyStart || legacyStart.sessionId !== 's6' || legacyStart.seq !== 30) throw new Error(`fork baseline: child seq 0 must be ignored, got ${JSON.stringify(legacyStart)}`)
    if ((await findSnapshot(delta, 'child', 30))?.sessionId !== 's6') throw new Error('fork baseline: parent seq 30 shadowed')
    // 子会话自己之后的事件快照照常可用。
    await takeSnapshot(delta, 'child', 40, options)
    const own = await findSnapshot(delta, 'child', 40)
    if (!own || own.sessionId !== 'child' || own.seq !== 40) throw new Error(`session event: wrong snapshot ${JSON.stringify(own)}`)
  } finally {
    delete process.env.DSH_REWIND_FILES_SESSIONS
  }

  // 8) 插件钩子：新会话拍 seq 0 基线；回溯 fork 的子会话不拍基线，边界沿 parentSession 回父会话快照。
  const hookWs = join(base, 'hooks')
  await mkdir(hookWs, { recursive: true })
  const hookSessions = join(base, 'hook-sessions')
  for (const [id, parent] of [['p1'], ['c1', 'p1']]) {
    const dir = join(hookSessions, '--ws--', id)
    await mkdir(dir, { recursive: true })
    const header = JSON.stringify({ type: 'session', version: 4, id, ...(parent ? { parentSession: parent } : {}) })
    await writeFile(join(dir, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(`${header}\n{}\n`)))
  }
  process.env.DSH_REWIND_FILES_SESSIONS = hookSessions
  const handlers = {}
  const decisions = {}
  apply({ on: (name, fn) => { (handlers[name] ??= []).push(fn) }, get: () => ({ subscribeDecision: (_ctx, name, fn) => { decisions[name] = fn } }) }, {})
  const created = (id, parent) => {
    for (const fn of handlers['session/created']) fn({ id, header: { cwd: hookWs, ...(parent ? { parentSession: parent } : {}) } })
  }
  const settle = async (find) => {
    const deadline = Date.now() + 5000
    for (;;) {
      const found = await find()
      if (found) return found
      if (Date.now() > deadline) throw new Error('hook: snapshot never landed')
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
  }
  const settleSeq = async (id, seq) => settle(async () => {
    const entry = await findSnapshot(hookWs, id, seq)
    return entry?.seq === seq ? entry : undefined
  })
  await writeFile(join(hookWs, 'a.txt'), 'v1\n')
  created('p1')
  if ((await settleSeq('p1', 0)).seq !== 0) throw new Error('hook: new session has no seq 0 baseline')
  await writeFile(join(hookWs, 'a.txt'), 'v2\n')
  handlers['session/event'][0]({ id: 'p1', header: { cwd: hookWs } }, { type: 'turn/end', seq: 9 })
  await settleSeq('p1', 9)
  await writeFile(join(hookWs, 'a.txt'), 'v3\n')
  handlers['session/event'][0]({ id: 'p1', header: { cwd: hookWs } }, { type: 'turn/end', seq: 20 })
  await settleSeq('p1', 20)
  // 在 fork 点回溯（边界 15，落在 p1 的 seq9 与 seq20 之间）：恢复目标 = p1 seq9 的 v2。
  created('c1', 'p1')
  if (!/已恢复/.test(String(await decisions['tui/rewind-done']({ mode: MODE_ID, cwd: hookWs, sourceSessionId: 'p1', boundarySeq: 15, childSessionId: 'c1' })))) throw new Error('hook: rewind-done did not restore')
  if ((await read(join(hookWs, 'a.txt'), 'utf8')) !== 'v2\n') throw new Error('hook: fork rewind did not restore parent seq9 state')
  const hookJournal = await readJournal(storeOf(hookWs).journal)
  if (hookJournal.some((entry) => entry.sessionId === 'c1')) throw new Error('hook: fork child must not record its own baseline')
  // 子会话「会话开始」（最早继承消息之前，seq 4）：回到父会话起点 v1，而不是 fork 点的 v2。
  const childStart = await findSnapshot(hookWs, 'c1', 4)
  if (!childStart || childStart.sessionId !== 'p1' || childStart.seq !== 0) throw new Error(`hook: child start must hit parent seq 0, got ${JSON.stringify(childStart)}`)
  const { stdout: seenStart } = await git(['--git-dir', storeOf(hookWs).gitDir, 'show', `${childStart.commit}:a.txt`])
  if (seenStart !== 'v1\n') throw new Error(`hook: child start content ${JSON.stringify(seenStart)}`)
  // 继承消息的边界 15：命中父会话 seq9 的 v2。
  const childMid = await findSnapshot(hookWs, 'c1', 15)
  if (!childMid || childMid.sessionId !== 'p1' || childMid.seq !== 9) throw new Error(`hook: child mid must hit parent seq 9, got ${JSON.stringify(childMid)}`)
  // 工作区已有旧会话的 journal 时，新会话也必须有自己的 seq 0（用户报的 bug 就是这条）。
  await writeFile(join(hookWs, 'a.txt'), 'v3\n')
  created('p2')
  if ((await settleSeq('p2', 0)).sessionId !== 'p2') throw new Error('hook: new session took no baseline when journal already existed')
  delete process.env.DSH_REWIND_FILES_SESSIONS

  // 9) 非 ASCII 路径：ls-tree -z 取原始路径，中文/空格文件既不被漏掉也不会被当成新增删掉
  const uni = join(base, 'uni 中文 目录')
  await mkdir(join(uni, 'sub dir'), { recursive: true })
  await git(['init', '--quiet', uni])
  await writeFile(join(uni, '中文 文件.txt'), 'old\n')
  await writeFile(join(uni, 'sub dir', '空 格.txt'), 'old2\n')
  await takeSnapshot(uni, 'u1', 0, options)
  const uniEntry = await findSnapshot(uni, 'u1', 0)
  if (!uniEntry) throw new Error('unicode: snapshot not found')
  await writeFile(join(uni, '中文 文件.txt'), 'new\n')
  await writeFile(join(uni, 'sub dir', '空 格.txt'), 'new2\n')
  await restore(uni, uniEntry, options)
  if ((await read(join(uni, '中文 文件.txt'), 'utf8')) !== 'old\n') throw new Error('unicode: 中文 path not restored')
  if ((await read(join(uni, 'sub dir', '空 格.txt'), 'utf8')) !== 'old2\n') throw new Error('unicode: spaced path not restored')
  // 9b) 符号链接：文件/目录/断链都进快照并被恢复保留；快照后新建的链接照常删除
  const links = join(base, 'links')
  await mkdir(join(links, 'sub'), { recursive: true })
  await writeFile(join(links, 'target.txt'), 't0\n')
  await symlink('target.txt', join(links, 'file-link'))
  await symlink('sub', join(links, 'dir-link'))
  await symlink('missing', join(links, 'broken-link'))
  await takeSnapshot(links, 'l1', 0, options)
  const linkEntry = await findSnapshot(links, 'l1', 0)
  if (!linkEntry) throw new Error('symlink: snapshot not found')
  await writeFile(join(links, 'target.txt'), 't1\n')
  await symlink('target.txt', join(links, 'new-link'))
  await restore(links, linkEntry, options)
  for (const name of ['file-link', 'dir-link', 'broken-link']) {
    const info = await lstat(join(links, name)).catch(() => undefined)
    if (!info?.isSymbolicLink()) throw new Error(`symlink: ${name} lost`)
  }
  if ((await read(join(links, 'target.txt'), 'utf8')) !== 't0\n') throw new Error('symlink: target not restored')
  if (await lstat(join(links, 'new-link')).then(() => true, () => false)) throw new Error('symlink: new link survived restore')

  // 10) 空工作区：基线也要落空树，「回溯到会话开始」后工作区回到空
  const empty = join(base, 'empty')
  await mkdir(empty, { recursive: true })
  await takeSnapshot(empty, 'e1', 0, options)
  const emptyEntry = await findSnapshot(empty, 'e1', 0)
  if (!emptyEntry || emptyEntry.files !== 0) throw new Error(`empty: no empty-tree baseline ${JSON.stringify(emptyEntry)}`)
  await mkdir(join(empty, 'made'), { recursive: true })
  await writeFile(join(empty, 'made', 'x.txt'), 'x\n')
  await writeFile(join(empty, 'y.txt'), 'y\n')
  const emptyUndo = await restore(empty, emptyEntry, options)
  if (emptyUndo.removed !== 2) throw new Error(`empty: wrong remove count ${JSON.stringify(emptyUndo)}`)
  if ((await readdir(empty)).length !== 0) throw new Error(`empty: workspace not cleared ${JSON.stringify(await readdir(empty))}`)

  // 11) 回溯与排队快照串行：done 必须等 chain 上正在跑的快照落盘后再恢复
  const raceWs = join(base, 'race')
  await mkdir(raceWs, { recursive: true })
  await writeFile(join(raceWs, 'a.txt'), 'r0\n')
  await takeSnapshot(raceWs, 'r1', 0, options)
  if ((await findSnapshot(raceWs, 'r1', 0))?.seq !== 0) throw new Error('race: baseline missing')
  await settle(() => findSnapshot(raceWs, 'r1', 0))
  await writeFile(join(raceWs, 'a.txt'), 'r1\n')
  handlers['session/event'][0]({ id: 'r1', header: { cwd: raceWs } }, { type: 'turn/end', seq: 12 })
  await settle(() => findSnapshot(raceWs, 'r1', 12))
  await writeFile(join(raceWs, 'a.txt'), 'r2\n')
  let raceSummary
  if (process.platform !== 'win32') {
    const bin = join(base, 'slow-git')
    const realGit = (await exec('which', ['git'])).stdout.trim()
    await mkdir(bin, { recursive: true })
    await writeFile(join(bin, 'git'), `#!/bin/sh\nif [ "$5" = "add" ]; then sleep 0.4; fi\nexec "${realGit}" "$@"\n`, { mode: 0o755 })
    const path = process.env.PATH
    process.env.PATH = `${bin}:${path}`
    try {
      handlers['session/event'][0]({ id: 'r1', header: { cwd: raceWs } }, { type: 'user/message', seq: 20 })
      await new Promise((resolve) => setTimeout(resolve, 100)) // 此时快照卡在 git add 里
      raceSummary = await decisions['tui/rewind-done']({ mode: MODE_ID, cwd: raceWs, sourceSessionId: 'r1', boundarySeq: 3 })
    } finally {
      process.env.PATH = path
    }
  }
  if (raceSummary !== undefined) {
    // done 返回时排队中的快照必须已经按恢复前的内容（r2）落盘，而不是恢复后的 r0。
    const raced = await findSnapshot(raceWs, 'r1', 20)
    if (!raced || raced.seq !== 20) throw new Error('race: queued snapshot missing after rewind-done')
    const { stdout: racedFile } = await git(['--git-dir', storeOf(raceWs).gitDir, 'show', `${raced.commit}:a.txt`])
    if (racedFile !== 'r2\n') throw new Error(`race: queued snapshot captured ${JSON.stringify(racedFile)}`)
    if ((await read(join(raceWs, 'a.txt'), 'utf8')) !== 'r0\n') throw new Error('race: workspace not restored')
  }

  console.log('ok: git / plain dir / retention / size cap / maxFiles / preview / hooks / unicode / symlink / empty ws / queued snapshot')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await selfCheck()
}
