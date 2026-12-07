/**
 * pool.js 的单元测试：自持技能池的拷贝、登记、校验与前端可见的清单。
 *
 * 全部在临时 DSH_HOME 里跑，不碰真实家目录；也不联网——池子只做本机文件操作。
 * 这里最要紧的两条是「只动池子」与「拷贝来源、许可证、哈希都要落下」：
 * 池子存在的意义就是一份能独立生存的副本，登记表丢了就说不清它从哪来。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'

import {
  MAX_BYTES,
  POOL_MANIFEST,
  addToPool,
  defaultPoolSource,
  poolRoot,
  readFrontmatter,
  readPool,
  removeFromPool,
  setPoolEnabled,
  verifyPool,
} from '../pool.js'

/** 一个用完就删的临时目录。 */
function tempDir(t, prefix = 'mcs-pool-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

/**
 * 这些错误码代表「这个平台/权限建不了符号链接」，可以跳过用例；
 * 其它错误（ENOENT / EINVAL 之类）说明是测试自己的 setup 坏了，必须照抛，别让用例变成永久静默跳过。
 */
const SYMLINK_UNSUPPORTED = new Set(['EPERM', 'EACCES', 'ENOTSUP'])

const put = (file, content = '') => {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, content, 'utf8')
}

/** 造一个像样的技能目录：SKILL.md + 一个 references 文件。 */
function makeSkill(dir, { name = 'demo-skill', description = '一句说明', body = '# 正文\n' } = {}) {
  put(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}`)
  put(join(dir, 'references', 'notes.md'), 'notes\n')
  return dir
}

// ---------------------------------------------------------------- frontmatter

test('frontmatter：单行、折叠块 `|` 与 `>-` 都读得出说明', (t) => {
  const dir = tempDir(t)
  const inline = join(dir, 'a.md')
  put(inline, '---\nname: a\ndescription: 一行说明\n---\n')
  assert.deepEqual(readFrontmatter(inline), { name: 'a', description: '一行说明' })

  const block = join(dir, 'b.md')
  put(block, '---\nname: b\ndescription: |\n  第一行。\n  第二行。\n---\n')
  assert.deepEqual(readFrontmatter(block), { name: 'b', description: '第一行。 第二行。' })

  const folded = join(dir, 'c.md')
  put(folded, '---\nname: c\ndescription: >-\n  折起来的\n  说明\n---\n')
  assert.equal(readFrontmatter(folded).description, '折起来的 说明')
})

test('frontmatter：没有 frontmatter / 缺字段都回空串，不抛错', (t) => {
  const dir = tempDir(t)
  const plain = join(dir, 'plain.md')
  put(plain, '# 没有 frontmatter\n')
  assert.deepEqual(readFrontmatter(plain), { name: '', description: '' })
  const partial = join(dir, 'partial.md')
  put(partial, '---\nname: only-name\n---\n')
  assert.deepEqual(readFrontmatter(partial), { name: 'only-name', description: '' })
})

// ---------------------------------------------------------------- 拷贝

test('拷贝：文件进池子，来源/许可证/逐个哈希记进 MANIFEST', (t) => {
  const dshHome = tempDir(t, 'mcs-dsh-')
  const source = makeSkill(join(tempDir(t, 'mcs-src-'), 'demo-skill'), { description: '演示技能' })

  const result = addToPool({ name: 'demo-skill', sourcePath: source, dshHome, license: 'MIT', source: 'owner/repo' })
  assert.equal(result.error, undefined)
  assert.equal(result.copied, 2)

  const target = join(poolRoot(dshHome), 'demo-skill')
  assert.ok(existsSync(join(target, 'SKILL.md')))
  assert.ok(existsSync(join(target, 'references', 'notes.md')))

  const manifest = JSON.parse(readFileSync(join(poolRoot(dshHome), POOL_MANIFEST), 'utf8'))
  const record = manifest.skills['demo-skill']
  assert.equal(record.license, 'MIT')
  assert.equal(record.source, 'owner/repo')
  assert.equal(record.description, '演示技能')
  assert.deepEqual(Object.keys(record.files).sort(), ['SKILL.md', 'references/notes.md'])
  assert.match(record.files['SKILL.md'], /^[a-f0-9]{64}$/u)
})

test('拷贝：给了许可证正文就拷进副本，登记表记下文件名', (t) => {
  const dshHome = tempDir(t, 'mcs-dsh-')
  const source = makeSkill(join(tempDir(t, 'mcs-src-'), 'demo-skill'))
  const licenseFile = join(tempDir(t, 'mcs-lic-'), 'LICENSE')
  put(licenseFile, 'MIT License\n\nCopyright (c) 2026 Someone\n')

  addToPool({ name: 'demo-skill', sourcePath: source, dshHome, license: 'MIT', licenseFile })
  const copied = join(poolRoot(dshHome), 'demo-skill', 'LICENSE')
  assert.ok(existsSync(copied), '许可证正文要跟着副本走，池子才自洽')
  const record = JSON.parse(readFileSync(join(poolRoot(dshHome), POOL_MANIFEST), 'utf8')).skills['demo-skill']
  assert.equal(record.licenseFile, 'LICENSE')
  assert.ok('LICENSE' in record.files, '许可证正文也要进哈希表')

  // 没给正文时留空：不假装授权文本在池子里。
  const other = makeSkill(join(tempDir(t, 'mcs-src2-'), 'other-skill'), { name: 'other-skill' })
  addToPool({ name: 'other-skill', sourcePath: other, dshHome, license: 'Apache-2.0' })
  const otherRecord = JSON.parse(readFileSync(join(poolRoot(dshHome), POOL_MANIFEST), 'utf8')).skills['other-skill']
  assert.equal(otherRecord.licenseFile, '')
})

test('拷贝：符号链接与 node_modules 不进池子', (t) => {
  const dshHome = tempDir(t, 'mcs-dsh-')
  const source = makeSkill(join(tempDir(t, 'mcs-src-'), 'demo-skill'))
  put(join(source, 'node_modules', 'x', 'index.js'), 'module.exports = 1\n')

  // 先拷一次、先断言 node_modules：这条与符号链接无关，不能因为建不了链接被一起跳过。
  addToPool({ name: 'demo-skill', sourcePath: source, dshHome })
  assert.equal(existsSync(join(poolRoot(dshHome), 'demo-skill', 'node_modules')), false, 'node_modules 不该被拷进来')

  // 指到池子外面的链接：跟进去会把别人的文件拷进来。
  // Windows 默认不允许建**文件**符号链接（要开发者模式或管理员）；只有这类能力错误才跳过。
  try {
    symlinkSync(join(source, 'SKILL.md'), join(source, 'link.md'))
  } catch (error) {
    if (!SYMLINK_UNSUPPORTED.has(error?.code)) throw error
    t.skip('当前环境不能创建文件符号链接（Windows 需开发者模式/管理员），node_modules 那条已单独断言')
    return
  }

  // 链接就位后再覆盖拷一次：这次才谈得上链接有没有被带进来。
  addToPool({ name: 'demo-skill', sourcePath: source, dshHome, force: true })
  assert.equal(existsSync(join(poolRoot(dshHome), 'demo-skill', 'link.md')), false, '符号链接不该被拷进来')
})

test('拷贝：SKILL.md 是符号链接时判 no-skill，不崩、不留半个目录', (t) => {
  const dshHome = tempDir(t, 'mcs-dsh-')
  const source = join(tempDir(t, 'mcs-src-'), 'linked-skill')
  mkdirSync(source, { recursive: true })
  // 真文件放别处，SKILL.md 只放一个链接指过去：拷贝逻辑会跳过链接，副本里就没有 SKILL.md。
  const real = join(source, 'real.md')
  put(real, '---\nname: linked-skill\ndescription: 链接\n---\n')
  try {
    symlinkSync(real, join(source, 'SKILL.md'))
  } catch (error) {
    if (!SYMLINK_UNSUPPORTED.has(error?.code)) throw error
    t.skip('当前环境不能创建文件符号链接（Windows 需开发者模式/管理员）')
    return
  }

  const result = addToPool({ name: 'linked-skill', sourcePath: source, dshHome })
  assert.equal(result.error, 'no-skill')
  assert.equal(existsSync(join(poolRoot(dshHome), 'linked-skill')), false, '不能留下半个副本')
})

test('拷贝：名字不合规 / 来源不对 / 没有 SKILL.md 都给出明确错误码', (t) => {
  const dshHome = tempDir(t, 'mcs-dsh-')
  const source = makeSkill(join(tempDir(t, 'mcs-src-'), 'demo-skill'))
  const empty = tempDir(t, 'mcs-empty-')

  assert.equal(addToPool({ name: 'Bad Name', sourcePath: source, dshHome }).error, 'bad-name')
  assert.equal(addToPool({ name: 'demo-skill', sourcePath: join(empty, 'nope'), dshHome }).error, 'no-source')
  assert.equal(addToPool({ name: 'demo-skill', sourcePath: empty, dshHome }).error, 'no-skill')
  assert.equal(addToPool({ name: 'demo-skill', sourcePath: source, dshHome }).error, undefined)
  // 同名再来一次：默认不覆盖，加 force 才覆盖。
  assert.equal(addToPool({ name: 'demo-skill', sourcePath: source, dshHome }).error, 'exists')
  assert.equal(addToPool({ name: 'demo-skill', sourcePath: source, dshHome, force: true }).error, undefined)
})

test('拷贝：来源就在池子里时拒绝（不是拷贝，是套娃）', (t) => {
  const dshHome = tempDir(t, 'mcs-dsh-')
  const source = makeSkill(join(tempDir(t, 'mcs-src-'), 'demo-skill'))
  addToPool({ name: 'demo-skill', sourcePath: source, dshHome })
  const inside = join(poolRoot(dshHome), 'demo-skill')
  assert.equal(addToPool({ name: 'demo-2', sourcePath: inside, dshHome }).error, 'inside-pool')
})

test('拷贝：超过体积上限时拒绝，不写半个技能', (t) => {
  const dshHome = tempDir(t, 'mcs-dsh-')
  const source = join(tempDir(t, 'mcs-src-'), 'huge-skill')
  put(join(source, 'SKILL.md'), '---\nname: huge-skill\ndescription: 大\n---\n')
  // 稀疏写一个大文件：内容很小也能有巨大 size。
  writeFileSync(join(source, 'huge.bin'), Buffer.alloc(MAX_BYTES + 1))
  assert.equal(addToPool({ name: 'huge-skill', sourcePath: source, dshHome }).error, 'too-large')
  assert.equal(existsSync(join(poolRoot(dshHome), 'huge-skill')), false)
})

// ---------------------------------------------------------------- 读 / 删 / 校验

test('读池子：描述、许可证与文件数都来自池内副本', (t) => {
  const dshHome = tempDir(t, 'mcs-dsh-')
  const source = makeSkill(join(tempDir(t, 'mcs-src-'), 'demo-skill'), { description: '演示技能' })
  addToPool({ name: 'demo-skill', sourcePath: source, dshHome, license: 'Apache-2.0', source: 'a/b' })

  const { root, entries } = readPool(dshHome)
  assert.equal(root, poolRoot(dshHome))
  assert.equal(entries.length, 1)
  assert.equal(entries[0].name, 'demo-skill')
  assert.equal(entries[0].description, '演示技能')
  assert.equal(entries[0].license, 'Apache-2.0')
  assert.equal(entries[0].source, 'a/b')
  assert.equal(entries[0].files, 2)
  assert.equal(entries[0].path, join(poolRoot(dshHome), 'demo-skill', 'SKILL.md'))
})

test('读池子：没有目录 / 坏目录都不抛错', (t) => {
  const dshHome = tempDir(t, 'mcs-dsh-')
  assert.deepEqual(readPool(dshHome).entries, [])
  // 有目录但没有 SKILL.md：跳过，不当成条目。
  mkdirSync(join(poolRoot(dshHome), 'half-skill'), { recursive: true })
  assert.deepEqual(readPool(dshHome).entries, [])
})

test('删除：只动池子里的副本，登记表也跟着清', (t) => {
  const dshHome = tempDir(t, 'mcs-dsh-')
  const source = makeSkill(join(tempDir(t, 'mcs-src-'), 'demo-skill'))
  addToPool({ name: 'demo-skill', sourcePath: source, dshHome })

  assert.deepEqual(removeFromPool('demo-skill', dshHome), { removed: true })
  assert.equal(existsSync(join(poolRoot(dshHome), 'demo-skill')), false)
  // 源目录还在：删的是副本，不是别人的技能。
  assert.ok(existsSync(join(source, 'SKILL.md')))
  const manifest = JSON.parse(readFileSync(join(poolRoot(dshHome), POOL_MANIFEST), 'utf8'))
  assert.equal(manifest.skills['demo-skill'], undefined)

  assert.equal(removeFromPool('demo-skill', dshHome).error, 'not-found')
  assert.equal(removeFromPool('../etc', dshHome).error, 'bad-name')
})

test('校验：改动过的文件被点名，缺失与未登记也各自报出来', (t) => {
  const dshHome = tempDir(t, 'mcs-dsh-')
  const source = makeSkill(join(tempDir(t, 'mcs-src-'), 'demo-skill'))
  addToPool({ name: 'demo-skill', sourcePath: source, dshHome })
  assert.deepEqual(verifyPool(dshHome).bad, [])

  // 手改一个文件：哈希对不上。
  put(join(poolRoot(dshHome), 'demo-skill', 'references', 'notes.md'), '改过了\n')
  const changed = verifyPool(dshHome)
  assert.ok(changed.bad.some((item) => item.reason === 'changed' && item.file === 'references/notes.md'))

  // 删一个登记过的文件。
  rmSync(join(poolRoot(dshHome), 'demo-skill', 'references', 'notes.md'))
  assert.ok(verifyPool(dshHome).bad.some((item) => item.reason === 'missing-file'))
})

test('默认来源：先找 $DSH_HOME/skills，再找 agents home（两个根都可注入，不碰真实家目录）', (t) => {
  const dshHome = tempDir(t, 'mcs-dsh-')
  // agents home 与 DSH_HOME 无关：这里显式传一个临时目录进来，测试不写共享的 $TMPDIR/.agents。
  const agentsHome = tempDir(t, 'mcs-agents-')
  assert.equal(defaultPoolSource('nope', dshHome, agentsHome), '')
  makeSkill(join(dshHome, 'skills', 'global-skill'), { name: 'global-skill' })
  assert.equal(defaultPoolSource('global-skill', dshHome, agentsHome), join(dshHome, 'skills', 'global-skill'))
  makeSkill(join(agentsHome, 'skills', 'agents-skill'), { name: 'agents-skill' })
  assert.equal(defaultPoolSource('agents-skill', dshHome, agentsHome), join(agentsHome, 'skills', 'agents-skill'))
  // 两边都有时 DSH 全局目录优先。
  makeSkill(join(agentsHome, 'skills', 'both-skill'), { name: 'both-skill' })
  makeSkill(join(dshHome, 'skills', 'both-skill'), { name: 'both-skill' })
  assert.equal(defaultPoolSource('both-skill', dshHome, agentsHome), join(dshHome, 'skills', 'both-skill'))
})

// ---------------------------------------------------------------- 开关

test('开关：打开/关闭只写登记表，默认关闭', (t) => {
  const dshHome = tempDir(t, 'mcs-dsh-')
  const source = makeSkill(join(tempDir(t, 'mcs-src-'), 'demo-skill'))
  addToPool({ name: 'demo-skill', sourcePath: source, dshHome })
  assert.equal(readPool(dshHome).entries[0].enabled, false, '拷进来默认不启用')

  const on = setPoolEnabled({ name: 'demo-skill', enabled: true, dshHome })
  assert.equal(on.error, undefined)
  assert.equal(on.entry.enabled, true)
  assert.equal(readPool(dshHome).entries[0].enabled, true, '状态要真的落盘')

  setPoolEnabled({ name: 'demo-skill', enabled: false, dshHome })
  assert.equal(readPool(dshHome).entries[0].enabled, false)
  // 非布尔值一律当关闭，不猜意图。
  setPoolEnabled({ name: 'demo-skill', enabled: 'yes', dshHome })
  assert.equal(readPool(dshHome).entries[0].enabled, false)
})

test('开关：名字不合规或不存在的技能给明确错误码', (t) => {
  const dshHome = tempDir(t, 'mcs-dsh-')
  assert.equal(setPoolEnabled({ name: '../etc', enabled: true, dshHome }).error, 'bad-name')
  assert.equal(setPoolEnabled({ name: 'nope', enabled: true, dshHome }).error, 'not-found')
})
