/**
 * 快照/回退速度基准：不同文件量、不同改动量。
 * 用法：node bench.js [--sizes 500,5000,20000]
 */
import { mkdtemp, mkdir, writeFile, rm, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { internals } from './index.js'

const exec = promisify(execFile)
const git = (args) => exec('git', args, { maxBuffer: 64 * 1024 * 1024 })

const options = {
  keep: 200,
  retentionDays: 14,
  maxFileBytes: 5 * 1024 * 1024,
  maxFiles: 20000,
  ignore: new Set(['.git', 'node_modules', '.DS_Store', 'dist', 'coverage']),
}

const BODY = 'x'.repeat(180)
async function touch(dir, file, tag) {
  const path = join(dir, file)
  await mkdir(join(path, '..'), { recursive: true })
  await writeFile(path, `${tag} ${BODY}\n`)
}

/** 每 100 个文件一个子目录，避免单目录 2 万项把基准 run 本身拖慢。 */
function relPath(i) {
  return `src/m${String(Math.floor(i / 100)).padStart(3, '0')}/f${i}.txt`
}

async function makeRepo(dir, n) {
  await mkdir(dir, { recursive: true })
  for (let i = 0; i < n; i += 1) await touch(dir, relPath(i), 'v1')
  await git(['init', '-q', dir])
  await git(['-C', dir, 'add', '-A'])
  await git(['-C', dir, '-c', 'user.email=b@b', '-c', 'user.name=b', 'commit', '-qm', 'init'])
}

async function time(label, fn) {
  const start = process.hrtime.bigint()
  const result = await fn()
  const ms = Number(process.hrtime.bigint() - start) / 1e6
  console.log(`  ${label.padEnd(30)} ${ms.toFixed(0).padStart(7)} ms`)
  return result
}

async function du(path) {
  try {
    const { stdout } = await exec('du', ['-sk', path])
    return `${stdout.split('\t')[0]} KB`
  } catch {
    return '?'
  }
}

async function benchRepo(n) {
  const dir = await mkdtemp(join(tmpdir(), `rwbench-${n}-`))
  console.log(`\n## git 仓库 ${n} 个文件`)
  await makeRepo(dir, n)

  let seq = 10
  await time('首次快照（全量）', () => internals.takeSnapshot(dir, 'bench', (seq += 1), options))
  await time('无改动快照', () => internals.takeSnapshot(dir, 'bench', (seq += 1), options))

  await touch(dir, relPath(0), 'v2')
  await time('1 个文件改动', () => internals.takeSnapshot(dir, 'bench', (seq += 1), options))
  const anchorSeq = seq

  const batch = Math.max(1, Math.floor(n / 10))
  for (let i = 0; i < batch; i += 1) await touch(dir, relPath(i), 'v3')
  await time(`10% 改动（${batch} 个）`, () => internals.takeSnapshot(dir, 'bench', (seq += 1), options))

  for (let i = 0; i < n; i += 1) await touch(dir, relPath(i), 'v4')
  await time('全部改动', () => internals.takeSnapshot(dir, 'bench', (seq += 1), options))

  const entry = await internals.findSnapshot(dir, 'bench', anchorSeq)
  await time('回退（改回快照 + 删新增）', () => internals.restore(dir, entry, options))

  // 真实场景：一回合只改了几个文件，回退也只写回这几个
  await touch(dir, relPath(5), 'v5')
  await touch(dir, relPath(6), 'v6')
  await touch(dir, relPath(7), 'v7')
  await internals.takeSnapshot(dir, 'bench', (seq += 1), options)
  await touch(dir, relPath(8), 'v8')
  await touch(dir, relPath(9), 'v9')
  const smallEntry = await internals.findSnapshot(dir, 'bench', seq)
  await time('小改动回退（3 个文件）', () => internals.restore(dir, smallEntry, options))

  const { dir: store } = internals.storeOf(dir)
  console.log(`  ${'快照仓库体积'.padEnd(30)} ${await du(store)}`)
  await rm(dir, { recursive: true, force: true })
  return store
}

async function benchPlain(n) {
  const dir = await mkdtemp(join(tmpdir(), `rwbench-plain-${n}-`))
  console.log(`\n## 非 git 目录 ${n} 个文件`)
  for (let i = 0; i < n; i += 1) await touch(dir, relPath(i), 'v1')
  await time('首次快照（全量）', () => internals.takeSnapshot(dir, 'plain', 21, options))
  for (let i = 0; i < n; i += 1) await touch(dir, relPath(i), 'v2')
  await touch(dir, 'new-file.txt', 'new')
  await time('全部改动快照', () => internals.takeSnapshot(dir, 'plain', 22, options))
  const entry = await internals.findSnapshot(dir, 'plain', 21)
  await time('回退（改回 + 删新增）', () => internals.restore(dir, entry, options))
  const { dir: store } = internals.storeOf(dir)
  console.log(`  ${'快照仓库体积'.padEnd(30)} ${await du(store)}`)
  await rm(dir, { recursive: true, force: true })
  return store
}

const arg = process.argv.find((a) => a.startsWith('--sizes'))
const sizes = (arg ? arg.split('=')[1] : '500,5000,20000').split(',').map(Number)
process.env.DSH_REWIND_FILES_HOME = await mkdtemp(join(tmpdir(), 'rwbench-store-'))

const stores = []
for (const n of sizes) stores.push(await benchRepo(n))
stores.push(await benchPlain(2000))

// 真实仓库：只读基准，不动内容
const realDir = process.env.BENCH_REAL_DIR
if (realDir) {
  console.log(`\n## 真实仓库 ${realDir}`)
  await time('快照一次', () => internals.takeSnapshot(realDir, 'real', 1, options))
  const { dir: store } = internals.storeOf(realDir)
  console.log(`  ${'快照仓库体积'.padEnd(30)} ${await du(store)}`)
}

// 清理：只在本次临时 store 里留下，删掉节省空间
for (const store of stores) await rm(store, { recursive: true, force: true })
await rm(process.env.DSH_REWIND_FILES_HOME, { recursive: true, force: true })
console.log('\ndone')
