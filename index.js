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
import { mkdir, opendir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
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

/** 过滤掉已消失和超大的文件，返回 path 与 stat 签名（增量快照用）。 */
async function presentEntries(cwd, files, maxBytes) {
  const out = await mapLimit(files, 32, async (file) => {
    try {
      const info = await stat(join(cwd, file))
      if (!info.isFile() || info.size > maxBytes) return undefined
      return { path: file, sig: `${info.size}:${info.mtimeMs}` }
    } catch {
      // 快照期间被删/移走：跳过
      return undefined
    }
  })
  return out.filter(Boolean)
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

async function takeSnapshot(cwd, sessionId, seq, options) {
  // 文件数超上限就整体放弃：半张快照的回溯会把它没收录的文件当“新增”删掉。
  const { files: listed, truncated } = await workspaceFiles(cwd, options.ignore, options.maxFiles)
  if (truncated) return 'too-many-files'
  const entries = await presentEntries(cwd, listed, options.maxFileBytes)
  if (entries.length === 0) return
  const store = storeOf(cwd)
  const { dir, gitDir, journal } = store
  await mkdir(dir, { recursive: true })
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
  const history = await readJournal(journal)
  const prev = history.at(-1)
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
    const cutoff = Date.now() - options.retentionDays * DAY
    const kept = [...history, { commit, sessionId, seq, at: Date.now(), files: entries.length }]
      .filter((entry) => entry.at >= cutoff)
      .slice(-options.keep)
    if (!delta) await ensureRefs(gitDir, cwd, kept)
    for (const entry of history) {
      if (kept.some((next) => next.commit === entry.commit)) continue
      await git(['--git-dir', gitDir, 'update-ref', '-d', `refs/snapshots/${entry.commit}`], { cwd }).catch(() => {})
    }

    await writeFile(journal, `${kept.map((entry) => JSON.stringify(entry)).join('\n')}\n`)
    await maybeGc(store, history.length + 1 - kept.length)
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

/** 该会话（含回溯 fork 出的祖先会话）在 seq 之前最近的一份快照；同 seq 取离当前会话更近的。 */
async function findSnapshot(cwd, sessionId, seq) {
  const entries = await readJournal(storeOf(cwd).journal)
  const chain = await sessionChain(sessionId)
  let best
  let bestRank = Number.POSITIVE_INFINITY
  for (const entry of entries) {
    const rank = chain.indexOf(entry.sessionId)
    if (rank < 0 || entry.seq > seq) continue
    if (best === undefined || entry.seq > best.seq || (entry.seq === best.seq && rank < bestRank)) {
      best = entry
      bestRank = rank
    }
  }
  if (best !== undefined) return best
  // 回溯到「会话开始」时 boundary 比第一条消息的 seq 还小，一份都命中不了；退到链上最早的一份。
  // ponytail: 会话开始后、第一条消息前若有编辑器改动，恢复不到那一刻，这是能拿到的最好结果。
  const ranked = entries
    .filter((entry) => chain.includes(entry.sessionId))
    .sort((a, b) => a.seq - b.seq || chain.indexOf(a.sessionId) - chain.indexOf(b.sessionId))
  return ranked[0]
}

/** 把工作区放回某份快照，并删掉此后新增的文件。 */
async function restore(cwd, entry, options) {
  const { gitDir } = storeOf(cwd)
  const { overwrite } = await previewRestore(cwd, entry, options)
  await git(['--git-dir', gitDir, '--work-tree', cwd, 'checkout', entry.commit, '--', '.'], { cwd })
  const { stdout } = await git(['--git-dir', gitDir, 'ls-tree', '-r', '--name-only', entry.commit])
  const snapshotFiles = new Set(stdout.split('\n').filter(Boolean))
  const { files: current } = await workspaceFiles(cwd, options.ignore, Number.POSITIVE_INFINITY)
  let removed = 0
  for (const file of current) {
    if (snapshotFiles.has(file)) continue
    await rm(join(cwd, file), { force: true })
    removed += 1
  }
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
    const ref = `refs/snapshots/${entry.commit}`
    if (known.has(ref)) continue
    await git(['--git-dir', gitDir, 'update-ref', ref, entry.commit], { cwd }).catch(() => {})
  }
}

/** 预估恢复会写回几个、删几个（用临时 index 比工作区，不写任何文件）。 */
async function previewRestore(cwd, entry, options) {
  const { gitDir } = storeOf(cwd)
  const { stdout } = await git(['--git-dir', gitDir, 'ls-tree', '-r', '--name-only', entry.commit])
  const snapshotFiles = new Set(stdout.split('\n').filter(Boolean))
  const { files: current } = await workspaceFiles(cwd, options.ignore, Number.POSITIVE_INFINITY)
  const remove = current.filter((file) => !snapshotFiles.has(file)).length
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

  // 会话启动：每个会话先拍一张 seq 0 的基线。回溯到「会话开始」的 boundary 比第一条
  // 消息还小，没有这张基线就命中不到快照，文件恢复会被整段跳过。已有该会话的快照
  // （恢复会话）就不再重拍。回溯 fork 出的子会话不在这里拍：此刻文件还没放回去，
  // 它的基线在 tui/rewind-done 恢复之后补（见下），否则「会话开始」记的是恢复前的状态。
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
      if (skipped) ctx.logger?.warn('dsh-tui-rewind-files: 跳过快照（%s）：工作区文件太多，回溯不会提供文件恢复', skipped)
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
      let summary
      if (payload?.mode === MODE_ID) {
        summary = '没有可用的文件快照，工作区未改动'
        if (cwd && Number.isFinite(seq)) {
          const entry = await findSnapshot(cwd, sessionId, seq)
          if (entry) {
            const { restored, removed } = await restore(cwd, entry, options)
            summary = `已恢复 ${restored} 个文件${removed > 0 ? `，删除 ${removed} 个此后的新文件` : ''}`
          }
        }
      }
      // 回溯 fork 出的子会话的基线：文件已放回（选了文件恢复）或就是 fork 时的状态（没选）。
      const child = String(payload?.childSessionId ?? '')
      if (cwd && child) {
        chain = chain.then(async () => {
          const history = await readJournal(storeOf(cwd).journal)
          if (history.some((entry) => entry.sessionId === child)) return
          await takeSnapshot(cwd, child, 0, options)
        }).catch((error) => {
          ctx.logger?.warn('dsh-tui-rewind-files: fork baseline snapshot failed: %o', error)
        })
      }
      return summary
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
      if (error?.code === 'COMPONENT_NOT_ADMITTED' && attempts < 40) {
        attempts += 1
        return setTimeout(bind, 250)
      }
      ctx.logger?.warn('dsh-tui-rewind-files: 决策处理器注册失败，回溯不提供文件恢复：%o', error)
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

  // 5) 文件数超上限：整体放弃，不拍半张快照
  const crowded = join(base, 'crowded')
  await mkdir(crowded, { recursive: true })
  await writeFile(join(crowded, 'a.txt'), 'a\n')
  await writeFile(join(crowded, 'b.txt'), 'b\n')
  const capped = await takeSnapshot(crowded, 's5', 3, { ...options, maxFiles: 1 })
  if (capped !== 'too-many-files') throw new Error(`maxFiles: expected skip, got ${capped}`)
  if (await findSnapshot(crowded, 's5', 3)) throw new Error('maxFiles: snapshot should be skipped')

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
  const treeOf = async (entry) => {
    const { stdout } = await git(['--git-dir', storeOf(delta).gitDir, 'ls-tree', '-r', '--name-only', entry.commit])
    return stdout.split('\n').filter(Boolean).sort().join(',')
  }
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
    // 新会话的 seq 0 基线优先于祖先的最早快照。
    await takeSnapshot(delta, 'child', 0, options)
    const own = await findSnapshot(delta, 'child', 4)
    if (!own || own.sessionId !== 'child' || own.seq !== 0) throw new Error(`session baseline: wrong snapshot ${JSON.stringify(own)}`)
  } finally {
    delete process.env.DSH_REWIND_FILES_SESSIONS
  }

  // 8) 插件钩子：新会话拍 seq 0 基线；回溯 fork 的子会话基线要等文件恢复之后再拍。
  const hookWs = join(base, 'hooks')
  await mkdir(hookWs, { recursive: true })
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
  await writeFile(join(hookWs, 'a.txt'), 'v1\n')
  created('p1')
  if ((await settle(() => findSnapshot(hookWs, 'p1', 0))).seq !== 0) throw new Error('hook: new session has no seq 0 baseline')
  await writeFile(join(hookWs, 'a.txt'), 'v2\n')
  handlers['session/event'][0]({ id: 'p1', header: { cwd: hookWs } }, { type: 'turn/end', seq: 9 })
  await settle(() => findSnapshot(hookWs, 'p1', 9))
  created('c1', 'p1')
  if (!/已恢复/.test(String(await decisions['tui/rewind-done']({ mode: MODE_ID, cwd: hookWs, sourceSessionId: 'p1', boundarySeq: 4, childSessionId: 'c1' })))) throw new Error('hook: rewind-done did not restore')
  const childStart = await settle(async () => {
    const entry = await findSnapshot(hookWs, 'c1', 4)
    return entry?.sessionId === 'c1' ? entry : undefined
  })
  const { stdout: seen } = await git(['--git-dir', storeOf(hookWs).gitDir, 'show', `${childStart.commit}:a.txt`])
  if (seen !== 'v1\n') throw new Error(`hook: fork baseline recorded ${JSON.stringify(seen)} (pre-restore state)`)
  // 工作区已有旧会话的 journal 时，新会话也必须有自己的 seq 0（用户报的 bug 就是这条）。
  await writeFile(join(hookWs, 'a.txt'), 'v3\n')
  created('p2')
  if ((await settle(() => findSnapshot(hookWs, 'p2', 0))).sessionId !== 'p2') throw new Error('hook: new session took no baseline when journal already existed')

  console.log('ok: git / plain dir / retention / size cap / maxFiles / preview / hooks')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await selfCheck()
}
