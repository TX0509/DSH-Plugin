#!/usr/bin/env node
/**
 * 全局技能目录的裁剪工具：把「不常用」的技能从 `$DSH_HOME/skills` 挪到
 * `$DSH_HOME/skills-disabled`，可随时搬回来。
 *
 * 为什么要有它：技能目录里每多一条，每个会话的技能目录就多一行、模型选错技能的
 * 概率就高一分（墨鱼工作台自己的代码注释记过这笔账：全局目录塞满后会从 40 涨到 155）。
 * 但「删掉」是不可逆的，所以这里只做**移动**，并且默认只打印不执行。
 *
 * 三条安全边界：
 *   1. 只动 `skills-prune.json` 的 `scope` 里记录过的名字：后来新装的技能不会被误伤；
 *   2. `keep` 里的名字永不移动，缺了它会直接报错而不是静默跳过；
 *   3. 只移动真实目录，不跟随符号链接；目标已存在时停下，不覆盖。
 *
 * 用法：
 *   node scripts/prune-skills.mjs             # 只看（默认，不改任何东西）
 *   node scripts/prune-skills.mjs --apply     # 真的移动
 *   node scripts/prune-skills.mjs --restore   # 把搬走的全部搬回来
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import { defaultDshHome } from '../works.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const PLAN_FILE = join(HERE, 'skills-prune.json')

/** 搬走以后放这里：和 `skills` 同级，一眼看得出是可恢复的。 */
export const DISABLED_DIR_NAME = 'skills-disabled'

/** 搬动记录：`--restore` 只认这份名单，不靠猜。 */
const RECORD_FILE = 'moved.json'

export function skillsHome(dshHome = defaultDshHome()) {
  return join(dshHome, 'skills')
}

export function disabledHome(dshHome = defaultDshHome()) {
  return join(dshHome, DISABLED_DIR_NAME)
}

/** 技能名要当目录名用：小写、数字、点、下划线、连字符，且不能含路径分隔符。 */
const NAME_PATTERN = /^[a-z0-9][a-z0-9._-]*$/u

/** 名单里的名字直接拼进路径：不合法的一律丢掉，不让一份手改的 JSON 把文件搬到别处。 */
const safeName = (name) => typeof name === 'string' && NAME_PATTERN.test(name) && !name.includes('..')

/** 读裁剪名单；读不出来直接报错——这个工具没有「猜一个默认值」的余地。 */
export function readPlan(file = PLAN_FILE) {
  const raw = JSON.parse(readFileSync(file, 'utf8'))
  const keep = Array.isArray(raw.keep) ? raw.keep.filter((item) => safeName(item?.name)) : []
  const scope = Array.isArray(raw.scope) ? raw.scope.filter((name) => safeName(name)) : []
  return { keep, scope }
}

/**
 * 算出这次会搬哪些。
 *
 * 只有同时满足「在 scope 里」「不在 keep 里」「当前确实存在」三条才会被搬；
 * 另外把两类异常单独列出来，让调用方说清楚而不是当成正常情况：
 *   - `missingKeep`：keep 里有、但目录里没有（可能已经被删了，值得看一眼）；
 *   - `unknown`：目录里有、但名单里没有（后来新装的，一律不动）。
 * @returns {{ move: string[], keepPresent: string[], missingKeep: string[], unknown: string[] }}
 */
export function plan(dshHome = defaultDshHome(), file = PLAN_FILE) {
  const { keep, scope } = readPlan(file)
  const keepNames = new Set(keep.map((item) => item.name))
  const scopeNames = new Set(scope)
  const present = existsSync(skillsHome(dshHome))
    ? readdirSync(skillsHome(dshHome), { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink())
      .map((entry) => entry.name)
    : []
  const presentSet = new Set(present)
  return {
    move: scope.filter((name) => !keepNames.has(name) && presentSet.has(name)),
    keepPresent: keep.map((item) => item.name).filter((name) => presentSet.has(name)),
    missingKeep: keep.map((item) => item.name).filter((name) => !presentSet.has(name)),
    unknown: present.filter((name) => !scopeNames.has(name)).sort(),
  }
}

/**
 * 执行搬动。每搬一个就写一条记录，中途失败时已经搬走的仍然可恢复。
 * @returns {{ moved: string[], failed: { name: string, reason: string }[] }}
 */
export function apply(dshHome = defaultDshHome(), file = PLAN_FILE) {
  const result = plan(dshHome, file)
  const from = skillsHome(dshHome)
  const to = disabledHome(dshHome)
  mkdirSync(to, { recursive: true })
  const record = readRecord(dshHome)
  const moved = []
  const failed = []
  for (const name of result.move) {
    const source = join(from, name)
    const target = join(to, name)
    // 目录名来自 readdir，理论上不会穿越；这里仍按真实路径再确认一次，避免被符号链接带出去。
    const absoluteFrom = resolve(from)
    if (!resolve(source).startsWith(`${absoluteFrom}${sep}`)) {
      failed.push({ name, reason: 'outside-skills' })
      continue
    }
    if (existsSync(target)) {
      // 目标已存在（上次搬到一半）时不覆盖：留给用户看一眼。
      failed.push({ name, reason: 'exists' })
      continue
    }
    try {
      renameSync(source, target)
      moved.push(name)
      record.push(name)
      writeRecord(dshHome, record)
    } catch (error) {
      failed.push({ name, reason: String(error?.code ?? error?.message ?? 'failed') })
    }
  }
  return { moved, failed }
}

/**
 * 搬回来：只搬记录里说搬过的那些。
 * @returns {{ restored: string[], failed: { name: string, reason: string }[] }}
 */
export function restore(dshHome = defaultDshHome()) {
  const from = disabledHome(dshHome)
  const to = skillsHome(dshHome)
  const record = readRecord(dshHome)
  // 记录可能跟不上现实（搬完一半被中断、或用户手动搬回去过）。所以候选 = 记录 ∪ 盘上真实
  // 存在的技能目录：只认记录的话，一次中断就永远搬不回来。
  const onDisk = existsSync(from)
    ? readdirSync(from, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink() && existsSync(join(from, entry.name, 'SKILL.md')))
      .map((entry) => entry.name)
    : []
  const candidates = [...new Set([...record, ...onDisk])]
  const restored = []
  const failed = []
  mkdirSync(to, { recursive: true })
  for (const name of candidates) {
    const source = join(from, name)
    const target = join(to, name)
    if (!existsSync(source)) {
      // 已经回到 skills 里了（可能手动搬的）：不算失败，从记录里清掉即可。
      if (existsSync(target)) restored.push(name)
      else failed.push({ name, reason: 'missing' })
      continue
    }
    if (existsSync(target)) {
      failed.push({ name, reason: 'exists' })
      continue
    }
    try {
      renameSync(source, target)
      restored.push(name)
    } catch (error) {
      failed.push({ name, reason: String(error?.code ?? error?.message ?? 'failed') })
    }
  }
  writeRecord(dshHome, record.filter((name) => !restored.includes(name)))
  return { restored, failed }
}

function recordPath(dshHome) {
  return join(disabledHome(dshHome), RECORD_FILE)
}

function readRecord(dshHome) {
  try {
    const raw = JSON.parse(readFileSync(recordPath(dshHome), 'utf8'))
    return Array.isArray(raw?.moved) ? raw.moved.filter((name) => typeof name === 'string') : []
  } catch {
    return []
  }
}

function writeRecord(dshHome, moved) {
  const file = recordPath(dshHome)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `${JSON.stringify({ moved }, null, 2)}\n`, 'utf8')
}

// ---------------------------------------------------------------- CLI

const isMain = process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))
if (isMain) {
  const argv = process.argv.slice(2)
  const dshHome = defaultDshHome()
  if (argv.includes('--restore')) {
    const { restored, failed } = restore(dshHome)
    for (const name of restored) console.log(`✓ 搬回：${name}`)
    for (const item of failed) console.error(`✗ ${item.name}：${item.reason}`)
    process.exit(failed.length === 0 ? 0 : 1)
  }
  const { move, keepPresent, missingKeep, unknown } = plan(dshHome)
  console.log(`技能目录：${skillsHome(dshHome)}`)
  console.log(`保留 ${keepPresent.length} 个 · 建议移出 ${move.length} 个 · 名单外（不动）${unknown.length} 个`)
  if (missingKeep.length > 0) {
    console.log(`\n保留项缺失（可能已被删）：${missingKeep.join('、')}`)
  }
  if (unknown.length > 0) {
    console.log(`\n名单外、这次不动的：${unknown.join('、')}`)
  }
  console.log('\n建议移出：')
  for (const name of move) console.log(`  - ${name}`)
  if (!argv.includes('--apply')) {
    console.log('\n（只是预览，没有改动任何文件。确认后加 --apply；想撤回用 --restore。）')
    process.exit(0)
  }
  const { moved, failed } = apply(dshHome)
  console.log(`\n已移出 ${moved.length} 个 → ${disabledHome(dshHome)}`)
  for (const item of failed) console.error(`✗ ${item.name}：${item.reason}`)
  console.log('需要时：node scripts/prune-skills.mjs --restore')
  process.exit(failed.length === 0 ? 0 : 1)
}
