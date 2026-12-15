/**
 * scripts/pool.mjs 的测试：argv 解析与三条命令的真实行为。
 *
 * 解析这块单独测，是因为它出过一个实际 bug：`add --force <名字>` 会被当成「没给名字」，
 * 直接打用法。e2e 部分用临时 DSH_HOME 起真实进程，不碰本机真实池子。
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { parseArgs } from '../scripts/pool.mjs'

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'pool.mjs')

function tempDir(t, prefix = 'mcs-cli-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** 建一个可被拷贝的技能目录。 */
function makeSkill(dshHome, name) {
  const dir = join(dshHome, 'skills', name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: 说明\n---\n\n# 正文\n`, 'utf8')
  return dir
}

/** 用临时 DSH_HOME 跑一次 CLI。 */
function run(dshHome, args) {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: 'utf8',
    env: { ...process.env, DSH_HOME: dshHome },
  })
  return { code: result.status, out: `${result.stdout}${result.stderr}` }
}

// ---------------------------------------------------------------- argv

test('argv：带值 flag 后面的 token 不算名字', () => {
  const { names, flags } = parseArgs(['khazix-writer', '--from', '/tmp/x', '--license', 'MIT'])
  assert.deepEqual(names, ['khazix-writer'])
  assert.equal(flags.get('from'), '/tmp/x')
  assert.equal(flags.get('license'), 'MIT')
})

test('argv：布尔 flag 放在名字前面，名字不会被吞掉（回归）', () => {
  assert.deepEqual(parseArgs(['--force', 'khazix-writer']).names, ['khazix-writer'])
  assert.deepEqual(parseArgs(['a', '--force', 'b']).names, ['a', 'b'])
  assert.equal(parseArgs(['--force']).flags.get('force'), true)
})

test('argv：flag 缺值时不吞下一个 flag，只记空串', () => {
  const { names, flags } = parseArgs(['add', '--from', '--license', 'MIT'])
  assert.deepEqual(names, ['add'])
  assert.equal(flags.get('from'), '')
  assert.equal(flags.get('license'), 'MIT')
})

test('argv：只有位置参数时全是名字', () => {
  assert.deepEqual(parseArgs(['a', 'b']).names, ['a', 'b'])
  assert.deepEqual(parseArgs([]).names, [])
})

// ---------------------------------------------------------------- 命令

test('add → enable → list → disable 走一遍真实进程', (t) => {
  const dshHome = tempDir(t, 'mcs-cli-dsh-')
  makeSkill(dshHome, 'demo-skill')

  const added = run(dshHome, ['add', 'demo-skill', '--license', 'MIT', '--force'])
  assert.equal(added.code, 0, added.out)
  const manifest = JSON.parse(readFileSync(join(dshHome, 'multichannel-story', 'skills', 'MANIFEST.json'), 'utf8'))
  assert.equal(manifest.skills['demo-skill'].license, 'MIT')
  assert.equal(manifest.skills['demo-skill'].enabled, undefined, '拷进来默认不写 enabled')

  const enabled = run(dshHome, ['enable', 'demo-skill'])
  assert.equal(enabled.code, 0, enabled.out)
  assert.match(run(dshHome, ['list']).out, /已启用/u)

  const disabled = run(dshHome, ['disable', 'demo-skill'])
  assert.equal(disabled.code, 0, disabled.out)
  assert.match(run(dshHome, ['list']).out, /未启用/u)

  const removed = run(dshHome, ['remove', 'demo-skill'])
  assert.equal(removed.code, 0, removed.out)
  assert.equal(existsSync(join(dshHome, 'multichannel-story', 'skills', 'demo-skill')), false)
})

test('add：来源找不到时退出码 1 并说明怎么指定', (t) => {
  const dshHome = tempDir(t, 'mcs-cli-dsh-')
  const result = run(dshHome, ['add', 'does-not-exist'])
  assert.equal(result.code, 1, result.out)
  assert.match(result.out, /--from/u)
})

test('enable：池子里没有这个名字时退出码 1', (t) => {
  const dshHome = tempDir(t, 'mcs-cli-dsh-')
  const result = run(dshHome, ['enable', 'nope'])
  assert.equal(result.code, 1, result.out)
  assert.match(result.out, /池子里没有/u)
})

test('未知命令：退出码 2 并列出可用命令', (t) => {
  const dshHome = tempDir(t, 'mcs-cli-dsh-')
  const result = run(dshHome, ['nonsense'])
  assert.equal(result.code, 2, result.out)
  assert.match(result.out, /list \/ add \/ enable \/ disable \/ remove \/ check/u)
})

test('list：目录 id 与声明名不同 / 声明名重名时把目录 id 也显示出来', (t) => {
  const dshHome = tempDir(t, 'mcs-cli-dsh-')
  const writeSource = (id, declaredName, description) => {
    const dir = join(dshHome, 'skills', id)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${declaredName}\ndescription: ${description}\n---\n\n# 正文\n`, 'utf8')
  }
  writeSource('dir-one', 'declared-shared', '第一条')
  writeSource('dir-two', 'declared-shared', '第二条')
  writeSource('plain-skill', 'plain-skill', '第三条')
  assert.equal(run(dshHome, ['add', 'dir-one']).code, 0)
  assert.equal(run(dshHome, ['add', 'dir-two']).code, 0)
  assert.equal(run(dshHome, ['add', 'plain-skill']).code, 0)

  const listed = run(dshHome, ['list'])
  assert.equal(listed.code, 0, listed.out)
  assert.match(listed.out, /declared-shared（id: dir-one）/u)
  assert.match(listed.out, /declared-shared（id: dir-two）/u)
  assert.match(listed.out, /- plain-skill {2}\[/u, 'id 与展示名一致且不重名时不额外加 id 标注')
})

test('remove：复用中文错误映射（bad-name / not-found / outside-pool / manifest-corrupt）', (t) => {
  const dshHome = tempDir(t, 'mcs-cli-dsh-')
  const badName = run(dshHome, ['remove', 'Bad Name'])
  assert.equal(badName.code, 1, badName.out)
  assert.match(badName.out, /技能名只能用/u)

  const missing = run(dshHome, ['remove', 'nope'])
  assert.equal(missing.code, 1, missing.out)
  assert.match(missing.out, /池子里没有这个技能/u)
  assert.equal(missing.out.includes('not-found'), false)

  const poolDir = join(dshHome, 'multichannel-story', 'skills')
  mkdirSync(poolDir, { recursive: true })
  const outside = join(tempDir(t, 'mcs-cli-out-'), 'real-skill')
  mkdirSync(outside, { recursive: true })
  try {
    symlinkSync(outside, join(poolDir, 'linked-out'), process.platform === 'win32' ? 'junction' : 'dir')
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOTSUP'].includes(error?.code)) {
      t.skip('这个平台/权限不允许建目录链接')
      return
    }
    throw error
  }
  const outsideResult = run(dshHome, ['remove', 'linked-out'])
  assert.equal(outsideResult.code, 1, outsideResult.out)
  assert.match(outsideResult.out, /目标不在池子目录内/u)
  assert.equal(outsideResult.out.includes('outside-pool'), false)
  assert.equal(existsSync(outside), true, '越界链接目标不能被删')

  const corruptHome = tempDir(t, 'mcs-cli-corrupt-')
  const corruptPool = join(corruptHome, 'multichannel-story', 'skills')
  mkdirSync(corruptPool, { recursive: true })
  writeFileSync(join(corruptPool, 'MANIFEST.json'), '[]', 'utf8')
  const corrupt = run(corruptHome, ['remove', 'whatever'])
  assert.equal(corrupt.code, 1, corrupt.out)
  assert.match(corrupt.out, /登记表 MANIFEST\.json 已损坏/u)
})
