/**
 * scripts/prune-skills.mjs 的单元测试：裁剪全局技能目录的预览、移动与恢复。
 *
 * 这个工具会动用户的技能目录，所以测试盯的是**边界**而不是「能不能跑」：
 * 名单外的名字不许碰、保留项缺了要说、目标已存在不许覆盖、搬走能原样搬回。
 * 全部在临时 DSH_HOME 里跑。
 */
import assert from 'node:assert/strict'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'

import { apply, disabledHome, plan, restore, skillsHome } from '../scripts/prune-skills.mjs'

function tempDir(t, prefix = 'mcs-prune-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** 造一个技能目录（内容无所谓，这里只关心目录本身）。 */
function skill(dir, name) {
  mkdirSync(join(dir, name), { recursive: true })
  writeFileSync(join(dir, name, 'SKILL.md'), `---\nname: ${name}\ndescription: x\n---\n`, 'utf8')
}

/** 写一份裁剪名单。 */
function planFile(t, { keep = [], scope = [] } = {}) {
  const file = join(tempDir(t, 'mcs-plan-'), 'skills-prune.json')
  writeFileSync(file, JSON.stringify({ keep: keep.map((name) => ({ name, reason: '测试' })), scope }), 'utf8')
  return file
}

test('预览：只列 scope 里、不在 keep 里、且真的存在的名字', (t) => {
  const dshHome = tempDir(t, 'mcs-dsh-')
  for (const name of ['a', 'b', 'c']) skill(skillsHome(dshHome), name)
  const file = planFile(t, { keep: ['a'], scope: ['a', 'b', 'zzz'] })
  const result = plan(dshHome, file)
  assert.deepEqual(result.move, ['b'], '只有 b 该被建议移出')
  assert.deepEqual(result.keepPresent, ['a'])
  assert.deepEqual(result.unknown, ['c'], '名单外的名字要被单独列出来，而不是被悄悄搬走')
  assert.deepEqual(result.missingKeep, [], '保留项都在')
})

test('预览：保留项缺失要单独报出来，不当成正常情况', (t) => {
  const dshHome = tempDir(t, 'mcs-dsh-')
  skill(skillsHome(dshHome), 'a')
  const file = planFile(t, { keep: ['a', 'gone'], scope: ['a'] })
  assert.deepEqual(plan(dshHome, file).missingKeep, ['gone'])
})

test('预览：符号链接目录不算技能，不会被建议移出', (t) => {
  const dshHome = tempDir(t, 'mcs-dsh-')
  mkdirSync(skillsHome(dshHome), { recursive: true })
  const target = join(tempDir(t, 'mcs-real-'), 'real-skill')
  skill(dirname(target), 'real-skill')
  // 目录链接：Windows 用 junction（不需要管理员权限），其余平台用普通符号链接。
  const link = join(skillsHome(dshHome), 'linked')
  symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir')
  // 钉住前提：本用例测的是「链接被当成链接」。若某个平台把 junction 当普通目录，
  // 在这里先红并说明原因，好过 plan() 里莫名多出一项、看起来像产品 bug。
  assert.equal(lstatSync(link).isSymbolicLink(), true, '目录链接在当前平台上要能被 lstat 认成符号链接')
  const file = planFile(t, { keep: [], scope: ['linked'] })
  assert.deepEqual(plan(dshHome, file).move, [], '链接不是真实目录，不搬')
})

test('移动：目录真的挪过去，名单外的名字一个都不动', (t) => {
  const dshHome = tempDir(t, 'mcs-dsh-')
  for (const name of ['keep-me', 'move-me', 'not-listed']) skill(skillsHome(dshHome), name)
  const file = planFile(t, { keep: ['keep-me'], scope: ['keep-me', 'move-me'] })

  const { moved, failed } = apply(dshHome, file)
  assert.deepEqual(moved, ['move-me'])
  assert.deepEqual(failed, [])
  assert.ok(existsSync(join(disabledHome(dshHome), 'move-me', 'SKILL.md')), '副本要原样搬过去')
  assert.ok(existsSync(join(skillsHome(dshHome), 'keep-me')), '保留项不动')
  assert.ok(existsSync(join(skillsHome(dshHome), 'not-listed')), '名单外的名字不碰')
  // 搬动记录用于恢复。
  const record = JSON.parse(readFileSync(join(disabledHome(dshHome), 'moved.json'), 'utf8'))
  assert.deepEqual(record.moved, ['move-me'])
})

test('移动：目标已存在时停下，不覆盖', (t) => {
  const dshHome = tempDir(t, 'mcs-dsh-')
  skill(skillsHome(dshHome), 'dup')
  skill(disabledHome(dshHome), 'dup')
  const file = planFile(t, { keep: [], scope: ['dup'] })
  const { moved, failed } = apply(dshHome, file)
  assert.deepEqual(moved, [])
  assert.deepEqual(failed, [{ name: 'dup', reason: 'exists' }])
  assert.ok(existsSync(join(skillsHome(dshHome), 'dup')), '冲突时原目录保持原位')
})

test('恢复：搬回原处并从记录里清掉', (t) => {
  const dshHome = tempDir(t, 'mcs-dsh-')
  for (const name of ['a', 'b']) skill(skillsHome(dshHome), name)
  const file = planFile(t, { keep: [], scope: ['a', 'b'] })
  apply(dshHome, file)
  assert.deepEqual(readRecord(dshHome), ['a', 'b'])

  const { restored, failed } = restore(dshHome)
  assert.deepEqual(restored.sort(), ['a', 'b'])
  assert.deepEqual(failed, [])
  assert.ok(existsSync(join(skillsHome(dshHome), 'a', 'SKILL.md')))
  assert.ok(existsSync(join(skillsHome(dshHome), 'b', 'SKILL.md')))
  assert.deepEqual(readRecord(dshHome), [], '记录清空，不会再搬回一堆不存在的东西')
})

test('恢复：目标已有同名目录时跳过并说明，不覆盖', (t) => {
  const dshHome = tempDir(t, 'mcs-dsh-')
  skill(skillsHome(dshHome), 'a')
  apply(dshHome, planFile(t, { keep: [], scope: ['a'] }))
  skill(skillsHome(dshHome), 'a') // 搬走后又装了一个同名的
  const { restored, failed } = restore(dshHome)
  assert.deepEqual(restored, [])
  assert.deepEqual(failed, [{ name: 'a', reason: 'exists' }])
})

test('名单：不合法或带穿越的名字直接丢掉，不参与计划', (t) => {
  const dshHome = tempDir(t, 'mcs-dsh-')
  skill(skillsHome(dshHome), 'ok')
  const file = join(tempDir(t, 'mcs-plan-'), 'skills-prune.json')
  writeFileSync(file, JSON.stringify({
    keep: [{ name: '../etc' }, { name: 'ok' }],
    scope: ['../etc', 'a/b', 'ok', '.hidden', 'OK'],
  }), 'utf8')
  const result = plan(dshHome, file)
  assert.deepEqual(result.keepPresent, ['ok'], '穿越名不当保留项')
  assert.deepEqual(result.move, [], '不合法名字不进移动计划')
})

test('恢复：记录丢了也能按盘上的目录搬回来；已经搬回的不算失败', (t) => {
  const dshHome = tempDir(t, 'mcs-dsh-')
  for (const name of ['a', 'b']) skill(skillsHome(dshHome), name)
  apply(dshHome, planFile(t, { keep: [], scope: ['a', 'b'] }))
  // 模拟「搬到一半进程被杀」：记录只剩 a，b 在盘上没有记录。
  writeFileSync(join(disabledHome(dshHome), 'moved.json'), JSON.stringify({ moved: ['a'] }), 'utf8')

  const { restored, failed } = restore(dshHome)
  assert.deepEqual(restored.sort(), ['a', 'b'], '盘上的副本也要搬回来')
  assert.deepEqual(failed, [])

  // 再跑一次：都已在 skills 里，既不报错也不重复搬。
  const again = restore(dshHome)
  assert.deepEqual(again.restored, [])
  assert.deepEqual(again.failed, [])
})

/** 读搬动记录。 */
function readRecord(dshHome) {
  return JSON.parse(readFileSync(join(disabledHome(dshHome), 'moved.json'), 'utf8')).moved
}
