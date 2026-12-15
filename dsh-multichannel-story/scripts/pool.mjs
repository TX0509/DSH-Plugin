#!/usr/bin/env node
/**
 * 自持技能池的维护脚本：把技能拷进 `$DSH_HOME/multichannel-story/skills/`，或从那里删掉。
 *
 * 池子刻意不在 DSH 的扫描目录里（`$DSH_HOME/skills` / `~/.agents/skills`）：
 * 放进去的技能不会进系统提示，只在内容工作台里被看到、被点名调用。
 *
 * 用法：
 *   node scripts/pool.mjs list
 *   node scripts/pool.mjs add khazix-writer --license MIT --source KKKKhazix/khazix-skills --license-file ~/LICENSE
 *   node scripts/pool.mjs add humanizer-zh --from ~/Downloads/Humanizer-zh
 *   node scripts/pool.mjs enable khazix-writer    # 接进技能目录（模型可直接 /名字 调用）
 *   node scripts/pool.mjs disable khazix-writer   # 从技能目录撤出，只在工作台里可见
 *   node scripts/pool.mjs remove humanizer-zh
 *   node scripts/pool.mjs check
 *
 * `--from` 不给时依次找 `$DSH_HOME/skills/<名字>` 与 `~/.agents/skills/<名字>`。
 * 只读不写：`list` 与 `check`；写盘只有 `add` / `remove`，且只动池子目录。
 */
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import {
  addToPool,
  defaultPoolSource,
  poolRoot,
  readPool,
  removeFromPool,
  setPoolEnabled,
  verifyPool,
} from '../pool.js'
import { defaultDshHome } from '../works.js'

const argv = process.argv.slice(2)
const command = argv[0] ?? 'list'
const rest = argv.slice(1)

/** 带值的 flag：后面那个 token 是值，不是技能名。 */
const VALUE_FLAGS = new Set(['from', 'license', 'license-file', 'source'])

/**
 * 拆 argv：`{ names, flags }`。
 *
 * 名字 = 既不是 flag、也不是某个带值 flag 的值的位置参数。所以 `add --force foo` 里的
 * foo 仍然是名字（旧实现会把「紧跟在 flag 后面」的位置参数整个吞掉）。
 * @param {string[]} args
 */
export function parseArgs(args) {
  const flags = new Map()
  const consumed = new Set()
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]
    if (typeof token !== 'string' || !token.startsWith('--')) continue
    consumed.add(index)
    const name = token.slice(2)
    if (!VALUE_FLAGS.has(name)) {
      flags.set(name, true)
      continue
    }
    const next = args[index + 1]
    if (next !== undefined && !next.startsWith('--')) {
      flags.set(name, next)
      consumed.add(index + 1)
      index += 1
    } else {
      // 给了 flag 没给值：留空串，由调用方回落到默认来源 / 空许可证。
      flags.set(name, '')
    }
  }
  const names = args.filter((token, index) => !consumed.has(index))
  return { names, flags }
}

const { names, flags } = parseArgs(rest)

/** 取 `--flag value` 的值；没给就是空串。 */
function flag(name) {
  const value = flags.get(name)
  return typeof value === 'string' ? value : ''
}

const has = (name) => flags.has(name)

/** 把 `~/x` 展开成绝对路径；`resolve` 交给调用方。 */
function expand(path) {
  if (path === '') return ''
  return path.startsWith('~') ? join(homedir(), path.slice(1)) : path
}

const dshHome = defaultDshHome()

/** 池操作错误码 → 给用户看的中文原因（add / enable / disable / remove 共用一份）。 */
const ERROR_REASONS = {
  'bad-name': '技能名只能用 a-z、0-9、连字符',
  'no-description': 'SKILL.md 的 frontmatter 缺少非空的 description',
  'no-source': '来源目录不存在',
  'no-skill': '来源目录里没有 SKILL.md',
  'inside-pool': '来源就在池子里，不用再拷一次',
  exists: '池子里已经有同名技能；要覆盖加 --force',
  'too-large': '超过体积或文件数上限',
  ambiguous: '声明名对应多个池内目录，请改用目录名（池子里的文件夹名）',
  'not-found': '池子里没有这个技能',
  'outside-pool': '目标不在池子目录内，拒绝删除',
  'manifest-corrupt': '登记表 MANIFEST.json 已损坏，请先手工修复（本次未改动它）',
  'manifest-unreadable': '登记表 MANIFEST.json 读不出来，请检查权限（本次未改动它）',
  'pool-lock-timeout': '池子登记表正被占用，等待超时，请稍后重试',
}

const reasonOf = (code) => ERROR_REASONS[code] ?? code

function printList() {
  const { root, entries } = readPool(dshHome)
  console.log(`池子：${root}`)
  if (entries.length === 0) {
    console.log('（空）把技能放进来：node scripts/pool.mjs add <技能名>')
    return
  }
  // 声明名与目录名不同、或两条声明名重复时把目录 id 也打印出来，
  // 否则用户看到重名条目 / 想按目录名操作时无从下手。
  const nameCounts = new Map()
  for (const entry of entries) nameCounts.set(entry.name, (nameCounts.get(entry.name) ?? 0) + 1)
  for (const entry of entries) {
    const state = entry.enabled ? '已启用' : '未启用'
    const tags = [state, entry.version && `v${entry.version}`, entry.license, entry.source].filter(Boolean).join(' · ')
    const idNote = entry.id !== entry.name || (nameCounts.get(entry.name) ?? 0) > 1 ? `（id: ${entry.id}）` : ''
    console.log(`- ${entry.name}${idNote}  [${tags}]`)
    if (entry.description !== '') console.log(`  ${entry.description}`)
  }
}

if (command === 'list') {
  printList()
} else if (command === 'add') {
  if (names.length === 0) {
    console.error('用法：node scripts/pool.mjs add <技能名> [--from <目录>] [--license MIT] [--license-file <文件>] [--source owner/repo]')
    process.exit(2)
  }
  let failed = 0
  for (const name of names) {
    const from = expand(flag('from')) || defaultPoolSource(name, dshHome)
    if (from === '' || !existsSync(from)) {
      console.error(`✗ ${name}：找不到来源目录（试过 $DSH_HOME/skills/${name} 与 ~/.agents/skills/${name}）；用 --from 指定`)
      failed += 1
      continue
    }
    const result = addToPool({
      name,
      sourcePath: from,
      dshHome,
      license: flag('license'),
      // 许可证正文单给：上游通常把 LICENSE 放在仓库根，不跟技能目录走。
      licenseFile: expand(flag('license-file')),
      source: flag('source'),
      force: has('force'),
    })
    if (result.error !== undefined) {
      console.error(`✗ ${name}：${reasonOf(result.error)}`)
      failed += 1
      continue
    }
    console.log(`✓ ${name}：拷贝 ${result.copied} 个文件 → ${poolRoot(dshHome)}`)
  }
  process.exit(failed === 0 ? 0 : 1)
} else if (command === 'enable' || command === 'disable') {
  if (names.length === 0) {
    console.error(`用法：node scripts/pool.mjs ${command} <技能名>`)
    process.exit(2)
  }
  const enabled = command === 'enable'
  let failed = 0
  for (const name of names) {
    const result = setPoolEnabled({ name, enabled, dshHome })
    if (result.error !== undefined) {
      console.error(`✗ ${name}：${reasonOf(result.error)}`)
      failed += 1
      continue
    }
    console.log(`✓ ${name}：${enabled ? '已接进技能目录（重启会话或下一轮即可见）' : '已从技能目录撤出'}`)
  }
  // 插件在下次读目录前会重新 list()：这里只提示一句，不承诺「已生效」这种我们看不到的状态。
  console.log('提示：技能目录的刷新由运行中的 DSH 负责；工作台里的开关会即时刷新目录，命令行改完在宿主下一次读取时生效。')
  process.exit(failed === 0 ? 0 : 1)
} else if (command === 'remove') {
  if (names.length === 0) {
    console.error('用法：node scripts/pool.mjs remove <技能名>')
    process.exit(2)
  }
  let failed = 0
  for (const name of names) {
    const result = removeFromPool(name, dshHome)
    if (result.error !== undefined) {
      console.error(`✗ ${name}：${reasonOf(result.error)}`)
      failed += 1
    } else {
      console.log(`✓ ${name}：已从池子删除（只动池子里的副本）`)
    }
  }
  process.exit(failed === 0 ? 0 : 1)
} else if (command === 'check') {
  const { checked, bad } = verifyPool(dshHome)
  if (bad.length === 0) {
    console.log(`✓ ${checked} 个文件与登记表一致`)
  } else {
    for (const item of bad) {
      console.error(`✗ ${item.name}：${item.reason}${item.file === undefined ? '' : `（${item.file}）`}`)
    }
    process.exit(1)
  }
} else {
  console.error(`未知命令：${command}\n可用：list / add / enable / disable / remove / check`)
  process.exit(2)
}
