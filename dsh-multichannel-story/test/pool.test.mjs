/**
 * pool.js 的单元测试：自持技能池的拷贝、登记、校验与前端可见的清单。
 *
 * 全部在临时 DSH_HOME 里跑，不碰真实家目录；也不联网——池子只做本机文件操作。
 * 这里最要紧的两条是「只动池子」与「拷贝来源、许可证、哈希都要落下」：
 * 池子存在的意义就是一份能独立生存的副本，登记表丢了就说不清它从哪来。
 */
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import {
  MAX_BYTES,
  POOL_MANIFEST,
  addToPool,
  defaultPoolSource,
  poolRoot,
  readFrontmatter,
  readManifest,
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

const POOL_MODULE = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), '..', 'pool.js')).href

/** 池根目录里不该留下的临时 / 锁 / 换位目录。 */
function leftovers(dshHome) {
  try {
    return readdirSync(poolRoot(dshHome)).filter((name) =>
      name === `${POOL_MANIFEST}.lock`
      || name.startsWith(`${POOL_MANIFEST}.lock.`)
      || name.includes('.tmp-')
      || name.includes('.staging-')
      || name.includes('.backup-'))
  } catch {
    return []
  }
}

/** 在测试里临时拦 node:fs 的某个导出，结束后一定还原（syncBuiltinESMExports 让 ESM 命名导入也生效）。 */
function patchFs(t, overrides) {
  const originals = {}
  for (const [key, value] of Object.entries(overrides)) {
    originals[key] = fs[key]
    fs[key] = value(originals[key])
  }
  syncBuiltinESMExports()
  let restored = false
  const restore = () => {
    if (restored) return
    restored = true
    for (const [key, value] of Object.entries(originals)) fs[key] = value
    syncBuiltinESMExports()
  }
  t.after(restore)
  return restore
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

// ---------------------------------------------------------------- 条目校验

test('拷贝：frontmatter 名字不严格 kebab / 缺说明都拒绝，不落目录也不写登记表', (t) => {
  const dshHome = tempDir(t, 'mcs-dsh-')
  const srcRoot = tempDir(t, 'mcs-src-')

  const badDeclared = makeSkill(join(srcRoot, 'bad-declared'), { name: 'Bad Name', description: '有说明' })
  assert.equal(addToPool({ name: 'bad-declared', sourcePath: badDeclared, dshHome }).error, 'bad-name')
  const emptyDesc = makeSkill(join(srcRoot, 'empty-desc'), { name: 'empty-desc', description: '' })
  assert.equal(addToPool({ name: 'empty-desc', sourcePath: emptyDesc, dshHome }).error, 'no-description')
  const spacesDesc = makeSkill(join(srcRoot, 'spaces-desc'), { name: 'spaces-desc', description: '   ' })
  assert.equal(addToPool({ name: 'spaces-desc', sourcePath: spacesDesc, dshHome }).error, 'no-description')
  const missingName = join(srcRoot, 'missing-name')
  put(join(missingName, 'SKILL.md'), '---\ndescription: 只有说明\n---\n\n# 正文\n')
  assert.equal(addToPool({ name: 'missing-name', sourcePath: missingName, dshHome }).error, 'bad-name')

  // 新目录名也必须是严格 kebab：尾随连字符 / 连续连字符不再允许。
  const valid = makeSkill(join(srcRoot, 'valid-skill'), { name: 'valid-skill', description: '合格' })
  assert.equal(addToPool({ name: 'bad--name', sourcePath: valid, dshHome }).error, 'bad-name')
  assert.equal(addToPool({ name: 'trailing-', sourcePath: valid, dshHome }).error, 'bad-name')

  assert.equal(existsSync(join(poolRoot(dshHome), 'bad-declared')), false)
  assert.equal(existsSync(join(poolRoot(dshHome), 'empty-desc')), false)
  assert.equal(existsSync(join(poolRoot(dshHome), POOL_MANIFEST)), false)
  assert.deepEqual(leftovers(dshHome), [])
})

test('开关：手工放进池子的坏条目不给启用，也不改登记表；好条目照常补登记', (t) => {
  const dshHome = tempDir(t, 'mcs-dsh-')
  const root = poolRoot(dshHome)
  put(join(root, 'good-dir', 'SKILL.md'), '---\nname: Bad Name\ndescription: 有说明\n---\n\n# 正文\n')
  put(join(root, 'empty-desc', 'SKILL.md'), '---\nname: empty-desc\ndescription:\n---\n\n# 正文\n')

  assert.equal(setPoolEnabled({ name: 'good-dir', enabled: true, dshHome }).error, 'bad-name')
  assert.equal(setPoolEnabled({ name: 'empty-desc', enabled: true, dshHome }).error, 'no-description')
  const entries = readPool(dshHome).entries
  // 展示名仍按旧语义：声明名不合规就退回目录名；原始声明留给 provider 校验。
  assert.equal(entries.find((item) => item.id === 'good-dir').name, 'good-dir')
  assert.equal(entries.find((item) => item.id === 'good-dir').declaredName, 'Bad Name')
  assert.equal(entries.every((item) => item.enabled === false), true)
  assert.equal(existsSync(join(root, POOL_MANIFEST)), false, '坏条目不写登记表')
  assert.deepEqual(leftovers(dshHome), [])

  put(join(root, 'manual-skill', 'SKILL.md'), '---\nname: manual-skill\ndescription: 手工拷进来的\n---\n\n# 正文\n')
  const enabled = setPoolEnabled({ name: 'manual-skill', enabled: true, dshHome })
  assert.equal(enabled.error, undefined)
  assert.equal(enabled.entry.id, 'manual-skill')
  assert.equal(enabled.entry.enabled, true)
  assert.deepEqual(leftovers(dshHome), [])
})

// ---------------------------------------------------------------- 身份（目录 id vs 声明名）

test('身份：readPool 返回目录 id，name 保持声明展示名；开关按 id 操作并兼容唯一声明名', (t) => {
  const dshHome = tempDir(t, 'mcs-dsh-')
  const source = makeSkill(join(tempDir(t, 'mcs-src-'), 'whatever'), { name: 'declared-skill', description: '声明名与目录不同' })
  const added = addToPool({ name: 'dir-id', sourcePath: source, dshHome })
  assert.equal(added.error, undefined)
  assert.equal(added.entry.id, 'dir-id', 'addToPool 返回的 entry 要按目录 id 找得到')
  assert.equal(added.entry.name, 'declared-skill')

  const before = readPool(dshHome).entries
  assert.equal(before.length, 1)
  assert.equal(before[0].id, 'dir-id')
  assert.equal(before[0].name, 'declared-skill')

  const byId = setPoolEnabled({ name: 'dir-id', enabled: true, dshHome })
  assert.equal(byId.error, undefined)
  assert.equal(byId.entry.id, 'dir-id')
  assert.equal(byId.entry.name, 'declared-skill')
  assert.equal(byId.entry.enabled, true)
  assert.equal(readPool(dshHome).entries.find((item) => item.id === 'dir-id')?.enabled, true)

  // 旧调用按声明名：唯一匹配时映射到目录。
  const byDeclared = setPoolEnabled({ name: 'declared-skill', enabled: false, dshHome })
  assert.equal(byDeclared.error, undefined)
  assert.equal(byDeclared.entry.id, 'dir-id')
  assert.equal(byDeclared.entry.name, 'declared-skill')
  assert.equal(byDeclared.entry.enabled, false)
  assert.equal(readPool(dshHome).entries.find((item) => item.id === 'dir-id')?.enabled, false)

  assert.equal(setPoolEnabled({ name: 'no-such-skill', enabled: true, dshHome }).error, 'not-found')
  assert.deepEqual(leftovers(dshHome), [])
})

test('身份：声明名重名时旧调用报歧义；目录 id 永远优先且各改各的', (t) => {
  const dshHome = tempDir(t, 'mcs-dsh-')
  const srcRoot = tempDir(t, 'mcs-src-')
  const sharedA = makeSkill(join(srcRoot, 'one'), { name: 'shared-name', description: '第一条' })
  const sharedB = makeSkill(join(srcRoot, 'two'), { name: 'shared-name', description: '第二条' })
  addToPool({ name: 'first-dir', sourcePath: sharedA, dshHome })
  addToPool({ name: 'second-dir', sourcePath: sharedB, dshHome })

  assert.equal(setPoolEnabled({ name: 'shared-name', enabled: true, dshHome }).error, 'ambiguous')
  assert.equal(readPool(dshHome).entries.every((item) => item.enabled === false), true, '歧义时哪一条都不改')
  const first = setPoolEnabled({ name: 'first-dir', enabled: true, dshHome })
  assert.equal(first.entry.id, 'first-dir')
  const states = Object.fromEntries(readPool(dshHome).entries.map((item) => [item.id, item.enabled]))
  assert.deepEqual(states, { 'first-dir': true, 'second-dir': false })

  // 目录 id 与另一条的声明名撞上时：按 id 精确匹配优先。
  const alias = makeSkill(join(srcRoot, 'alias'), { name: 'second-dir', description: '声明名撞目录 id' })
  addToPool({ name: 'alpha-dir', sourcePath: alias, dshHome })
  setPoolEnabled({ name: 'second-dir', enabled: false, dshHome })
  setPoolEnabled({ name: 'second-dir', enabled: true, dshHome })
  const after = readPool(dshHome).entries
  assert.equal(after.find((item) => item.id === 'second-dir').enabled, true)
  assert.equal(after.find((item) => item.id === 'alpha-dir').enabled, false, '不能误改声明名相同的另一条')
})

// ---------------------------------------------------------------- MANIFEST 原子写 / 跨进程锁

test('登记表：先写临时文件、fsync 后再 rename 覆盖；失败时清掉临时文件并释放锁', (t) => {
  const dshHome = tempDir(t, 'mcs-dsh-')
  const source = makeSkill(join(tempDir(t, 'mcs-src-'), 'demo-skill'))
  addToPool({ name: 'demo-skill', sourcePath: source, dshHome })
  const manifestFile = join(poolRoot(dshHome), POOL_MANIFEST)

  const events = []
  const restoreSpy = patchFs(t, {
    fsyncSync: (original) => (handle) => {
      events.push('fsync')
      return original(handle)
    },
    renameSync: (original) => (from, to) => {
      if (to === manifestFile) events.push({ from, to })
      return original(from, to)
    },
  })
  assert.equal(setPoolEnabled({ name: 'demo-skill', enabled: true, dshHome }).error, undefined)
  const renameEvent = events.find((item) => typeof item === 'object')
  assert.ok(renameEvent !== undefined, '登记表要通过 rename 原子替换')
  assert.ok(renameEvent.from.startsWith(`${manifestFile}.tmp-`), 'rename 的来源应是同目录临时文件')
  assert.ok(events.indexOf('fsync') !== -1 && events.indexOf('fsync') < events.indexOf(renameEvent), '先 fsync 内容再 rename')
  assert.deepEqual(leftovers(dshHome), [])
  restoreSpy()

  // 换位 rename 失败：旧登记表保持可读，临时文件与锁都不能留下。
  patchFs(t, {
    renameSync: (original) => (from, to) => {
      if (to === manifestFile) throw Object.assign(new Error('injected manifest rename failure'), { code: 'EIO' })
      return original(from, to)
    },
  })
  assert.throws(
    () => setPoolEnabled({ name: 'demo-skill', enabled: false, dshHome }),
    /injected manifest rename failure/u,
  )
  const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'))
  assert.equal(manifest.skills['demo-skill'].enabled, true, '失败的写入不能破坏旧登记表')
  assert.equal(readPool(dshHome).entries[0].enabled, true)
  assert.deepEqual(leftovers(dshHome), [], '临时文件与锁都要清理')
})

test('锁：死进程留下的旧锁会被清理；操作出错也不留锁', (t) => {
  const dshHome = tempDir(t, 'mcs-dsh-')
  const source = makeSkill(join(tempDir(t, 'mcs-src-'), 'demo-skill'))
  addToPool({ name: 'demo-skill', sourcePath: source, dshHome })
  const lockFile = join(poolRoot(dshHome), `${POOL_MANIFEST}.lock`)

  // 起一个马上退出的子进程，拿到一个确定已经死亡的 pid。
  const dead = spawnSync(process.execPath, ['-e', 'process.exit(0)'])
  assert.equal(dead.status, 0)
  writeFileSync(lockFile, `${dead.pid}-${Date.now()}-dead\n`, { flag: 'wx' })
  const result = setPoolEnabled({ name: 'demo-skill', enabled: true, dshHome })
  assert.equal(result.error, undefined)
  assert.equal(result.entry.enabled, true)
  assert.equal(existsSync(lockFile), false, '死进程的锁要被清掉')

  assert.equal(setPoolEnabled({ name: 'missing', enabled: true, dshHome }).error, 'not-found')
  assert.equal(existsSync(lockFile), false, 'not-found 路径也要释放锁')
  assert.deepEqual(leftovers(dshHome), [])
})

test('锁：别的进程正持锁时等待释放，不抢锁也不留下锁', async (t) => {
  const dshHome = tempDir(t, 'mcs-dsh-')
  const source = makeSkill(join(tempDir(t, 'mcs-src-'), 'demo-skill'))
  addToPool({ name: 'demo-skill', sourcePath: source, dshHome })
  const lockFile = join(poolRoot(dshHome), `${POOL_MANIFEST}.lock`)
  const holderScript = [
    "const fs = require('node:fs')",
    'const file = process.argv[1]',
    "fs.writeFileSync(file, `${process.pid}-${Date.now()}-holder\\n`, { flag: 'wx' })",
    "process.stdout.write('locked\\n')",
    'setTimeout(() => { try { fs.unlinkSync(file) } catch {} }, 450)',
  ].join('\n')
  const holder = spawn(process.execPath, ['-e', holderScript, lockFile], { stdio: ['ignore', 'pipe', 'pipe'] })
  t.after(() => {
    if (holder.exitCode === null) holder.kill()
  })
  await new Promise((resolve, reject) => {
    let out = ''
    let err = ''
    holder.stdout.on('data', (chunk) => {
      out += chunk
      if (out.includes('locked')) resolve()
    })
    holder.stderr.on('data', (chunk) => {
      err += chunk
    })
    holder.on('error', reject)
    holder.on('exit', (code) => {
      if (!out.includes('locked')) reject(new Error(`holder exited early (${code}): ${err}`))
    })
  })
  const startedAt = Date.now()
  const result = setPoolEnabled({ name: 'demo-skill', enabled: true, dshHome })
  const elapsed = Date.now() - startedAt
  assert.equal(result.error, undefined)
  assert.ok(elapsed >= 250, `应等待持锁进程释放锁，实际只等了 ${elapsed}ms`)
  assert.equal(existsSync(lockFile), false)
  await new Promise((resolve) => (holder.exitCode !== null ? resolve() : holder.once('exit', resolve)))
  assert.deepEqual(leftovers(dshHome), [])
})

test('锁：检查时旧锁恰好消失/换主，不能把别的进程刚拿到的新锁删掉', async (t) => {
  const dshHome = tempDir(t, 'mcs-dsh-')
  const source = makeSkill(join(tempDir(t, 'mcs-src-'), 'demo-skill'))
  addToPool({ name: 'demo-skill', sourcePath: source, dshHome })
  const lockFile = join(poolRoot(dshHome), `${POOL_MANIFEST}.lock`)
  const holderScript = [
    "const fs = require('node:fs')",
    'const file = process.argv[1]',
    "fs.writeFileSync(file, `${process.pid}-${Date.now()}-holder\\n`, { flag: 'wx' })",
    "process.stdout.write('locked\\n')",
    'setTimeout(() => { try { fs.unlinkSync(file) } catch {} }, 350)',
  ].join('\n')
  const holder = spawn(process.execPath, ['-e', holderScript, lockFile], { stdio: ['ignore', 'pipe', 'pipe'] })
  t.after(() => {
    if (holder.exitCode === null) holder.kill()
  })
  await new Promise((resolve, reject) => {
    let out = ''
    holder.stdout.on('data', (chunk) => { out += chunk; if (out.includes('locked')) resolve() })
    holder.on('error', reject)
    holder.on('exit', (code) => { if (!out.includes('locked')) reject(new Error(`holder exited early (${code})`)) })
  })

  // 模拟竞争窗口：open 已经 EEXIST，但 lockIsStale 的 lstat 恰好撞上旧锁被释放（ENOENT）。
  // 旧实现把 ENOENT 当「陈旧」并 rmSync，可能删掉另一个进程刚创建的新锁；这里持锁者还在，
  // 必须判断为不陈旧并等它释放，而不是立刻抢进来。
  let armed = true
  patchFs(t, {
    lstatSync: (original) => (target, ...args) => {
      if (armed && target === lockFile) {
        armed = false
        throw Object.assign(new Error('ENOENT: raced release'), { code: 'ENOENT' })
      }
      return original(target, ...args)
    },
  })
  const startedAt = Date.now()
  const result = setPoolEnabled({ name: 'demo-skill', enabled: true, dshHome })
  const elapsed = Date.now() - startedAt
  assert.equal(result.error, undefined)
  assert.ok(elapsed >= 250, `持锁者尚未释放时必须等待，实际只用了 ${elapsed}ms（锁可能被误删）`)
  assert.equal(result.entry.enabled, true)
  await new Promise((resolve) => (holder.exitCode !== null ? resolve() : holder.once('exit', resolve)))
  assert.equal(existsSync(lockFile), false)
  assert.deepEqual(leftovers(dshHome), [])
})

test('并发：多个进程同时启用不同技能不丢更新，锁与临时文件全部清理', async (t) => {
  const dshHome = tempDir(t, 'mcs-dsh-')
  const names = []
  for (let index = 0; index < 8; index += 1) {
    const name = `skill-${index}`
    names.push(name)
    const source = makeSkill(join(tempDir(t, 'mcs-src-'), name), { name, description: `说明 ${index}` })
    assert.equal(addToPool({ name, sourcePath: source, dshHome }).error, undefined)
  }
  const childScript = [
    `import { setPoolEnabled } from ${JSON.stringify(POOL_MODULE)}`,
    'const [name, dshHome] = process.argv.slice(1)',
    'const result = setPoolEnabled({ name, enabled: true, dshHome })',
    'if (result.error !== undefined) { console.error(result.error); process.exit(1) }',
  ].join('\n')
  const run = (name) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', childScript, name, dshHome], { stdio: ['ignore', 'ignore', 'pipe'] })
    let stderr = ''
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    child.on('error', reject)
    child.on('exit', (code, signal) => {
      if (code === 0) resolve()
      else reject(new Error(`child ${name} exited with ${code}/${signal}: ${stderr}`))
    })
  })
  await Promise.all(names.map(run))
  const manifest = JSON.parse(readFileSync(join(poolRoot(dshHome), POOL_MANIFEST), 'utf8'))
  for (const name of names) assert.equal(manifest.skills[name]?.enabled, true, `${name} 的启用状态不能丢`)
  assert.equal(readPool(dshHome).entries.every((item) => item.enabled === true), true)
  assert.deepEqual(leftovers(dshHome), [])
})

// ---------------------------------------------------------------- --force 换位失败

test('覆盖：新副本换位失败且旧副本回滚也失败时保留 backup，不删唯一的旧副本', (t) => {
  const dshHome = tempDir(t, 'mcs-dsh-')
  const source = makeSkill(join(tempDir(t, 'mcs-src-'), 'demo-skill'), { description: '旧说明', body: '# 旧正文\n' })
  assert.equal(addToPool({ name: 'demo-skill', sourcePath: source, dshHome }).error, undefined)
  const target = join(poolRoot(dshHome), 'demo-skill')
  writeFileSync(join(source, 'SKILL.md'), '---\nname: demo-skill\ndescription: 新说明\n---\n\n# 新正文\n', 'utf8')

  patchFs(t, {
    renameSync: (original) => (from, to) => {
      if (to === target && from !== target) throw Object.assign(new Error('injected swap failure'), { code: 'EIO' })
      return original(from, to)
    },
  })
  let thrown
  assert.throws(
    () => addToPool({ name: 'demo-skill', sourcePath: source, dshHome, force: true }),
    (error) => {
      thrown = error
      return error.code === 'EIO'
    },
  )
  const backups = readdirSync(poolRoot(dshHome)).filter((name) => name.startsWith('demo-skill.backup-'))
  assert.equal(backups.length, 1, '回滚失败时 backup 必须保留')
  const backup = join(poolRoot(dshHome), backups[0])
  assert.equal(thrown.backup, backup, '错误里给出旧副本位置，便于手工恢复')
  assert.match(readFileSync(join(backup, 'SKILL.md'), 'utf8'), /# 旧正文/u, 'backup 里是完整的旧副本')
  assert.equal(existsSync(target), false, '新副本没有就位，旧副本留在 backup，不假装成功')
  assert.deepEqual(leftovers(dshHome).filter((name) => name.includes('.staging-')), [], 'staging 要清掉')
})

test('覆盖：新副本换位失败但旧副本能挪回时恢复原位并清理 backup', (t) => {
  const dshHome = tempDir(t, 'mcs-dsh-')
  const source = makeSkill(join(tempDir(t, 'mcs-src-'), 'demo-skill'), { description: '旧说明', body: '# 旧正文\n' })
  assert.equal(addToPool({ name: 'demo-skill', sourcePath: source, dshHome }).error, undefined)
  const target = join(poolRoot(dshHome), 'demo-skill')
  writeFileSync(join(source, 'SKILL.md'), '---\nname: demo-skill\ndescription: 新说明\n---\n\n# 新正文\n', 'utf8')

  patchFs(t, {
    renameSync: (original) => (from, to) => {
      if (to === target && from.includes('.staging-')) throw Object.assign(new Error('injected swap failure'), { code: 'EIO' })
      return original(from, to)
    },
  })
  assert.throws(() => addToPool({ name: 'demo-skill', sourcePath: source, dshHome, force: true }), /injected swap failure/u)
  assert.match(readFileSync(join(target, 'SKILL.md'), 'utf8'), /# 旧正文/u, '回滚成功后旧副本回到原处')
  assert.deepEqual(leftovers(dshHome), [], 'backup / staging 都清理')
})

// ---------------------------------------------------------------- 新锁协议回归

test('锁：活着的持锁者即使锁龄超过 30s 也不被抢，必须等它释放', async (t) => {
  const dshHome = tempDir(t, 'mcs-dsh-')
  const source = makeSkill(join(tempDir(t, 'mcs-src-'), 'demo-skill'))
  addToPool({ name: 'demo-skill', sourcePath: source, dshHome })
  const lockFile = join(poolRoot(dshHome), `${POOL_MANIFEST}.lock`)
  const holderScript = [
    "const fs = require('node:fs')",
    'const file = process.argv[1]',
    "const token = 'live-holder-' + process.pid + '-' + Date.now()",
    "fs.writeFileSync(file, JSON.stringify({ pid: process.pid, token, createdAt: Date.now() }) + '\\n', { flag: 'wx' })",
    'const old = new Date(Date.now() - 120000)',
    'fs.utimesSync(file, old, old)',
    "process.stdout.write('locked\\n')",
    'setTimeout(() => { try { fs.unlinkSync(file) } catch {} }, 550)',
  ].join('\n')
  const holder = spawn(process.execPath, ['-e', holderScript, lockFile], { stdio: ['ignore', 'pipe', 'pipe'] })
  t.after(() => {
    if (holder.exitCode === null) holder.kill()
  })
  await new Promise((resolve, reject) => {
    let out = ''
    let err = ''
    holder.stdout.on('data', (chunk) => {
      out += chunk
      if (out.includes('locked')) resolve()
    })
    holder.stderr.on('data', (chunk) => {
      err += chunk
    })
    holder.on('error', reject)
    holder.on('exit', (code) => {
      if (!out.includes('locked')) reject(new Error(`holder exited early (${code}): ${err}`))
    })
  })
  const startedAt = Date.now()
  const result = setPoolEnabled({ name: 'demo-skill', enabled: true, dshHome })
  const elapsed = Date.now() - startedAt
  assert.equal(result.error, undefined)
  assert.equal(result.entry.enabled, true)
  assert.ok(elapsed >= 350, `活锁达 120s 也不能因 age 被抢，实际只等了 ${elapsed}ms`)
  await new Promise((resolve) => (holder.exitCode !== null ? resolve() : holder.once('exit', resolve)))
  assert.deepEqual(leftovers(dshHome), [])
})

test('锁：空锁等过宽限后被回收（宽限小于等待超时），不会一直等到超时', (t) => {
  const dshHome = tempDir(t, 'mcs-dsh-')
  const source = makeSkill(join(tempDir(t, 'mcs-src-'), 'demo-skill'))
  addToPool({ name: 'demo-skill', sourcePath: source, dshHome })
  const lockFile = join(poolRoot(dshHome), `${POOL_MANIFEST}.lock`)
  writeFileSync(lockFile, '', { flag: 'wx' })
  const startedAt = Date.now()
  const result = setPoolEnabled({ name: 'demo-skill', enabled: true, dshHome })
  const elapsed = Date.now() - startedAt
  assert.equal(result.error, undefined, '空锁应在超时前被宽限回收')
  assert.equal(result.entry.enabled, true)
  assert.ok(elapsed >= 500, `刚出现的空锁不能立刻被抢，实际只等了 ${elapsed}ms`)
  assert.ok(elapsed < 5000, `空锁恢复不能拖到等待超时，实际用了 ${elapsed}ms`)
  assert.deepEqual(leftovers(dshHome), [])
})

test('锁：损坏 / 半截锁过了宽限可回收，回收后不留锁与临时文件', (t) => {
  const dshHome = tempDir(t, 'mcs-dsh-')
  const source = makeSkill(join(tempDir(t, 'mcs-src-'), 'demo-skill'))
  addToPool({ name: 'demo-skill', sourcePath: source, dshHome })
  const lockFile = join(poolRoot(dshHome), `${POOL_MANIFEST}.lock`)
  writeFileSync(lockFile, '{"pid": 123, "token": "half', { flag: 'wx' })
  const old = new Date(Date.now() - 60_000)
  utimesSync(lockFile, old, old)
  const startedAt = Date.now()
  const result = setPoolEnabled({ name: 'demo-skill', enabled: true, dshHome })
  const elapsed = Date.now() - startedAt
  assert.equal(result.error, undefined)
  assert.equal(result.entry.enabled, true)
  assert.ok(elapsed < 1000, `过了宽限的坏锁应尽快回收，实际用了 ${elapsed}ms`)
  assert.deepEqual(leftovers(dshHome), [])
})

test('锁：陈旧锁的 reap claim 被别人占住时退避并正常超时，不忙等绕过', (t) => {
  const dshHome = tempDir(t, 'mcs-dsh-')
  const source = makeSkill(join(tempDir(t, 'mcs-src-'), 'demo-skill'))
  addToPool({ name: 'demo-skill', sourcePath: source, dshHome })
  const lockFile = join(poolRoot(dshHome), `${POOL_MANIFEST}.lock`)
  const dead = spawnSync(process.execPath, ['-e', 'process.exit(0)'])
  assert.equal(dead.status, 0)
  const token = 'dead-token-reap-stuck'
  writeFileSync(lockFile, `${JSON.stringify({ pid: dead.pid, token, createdAt: Date.now() })}\n`, { flag: 'wx' })
  const claimKey = createHash('sha256').update(`token:${token}`).digest('hex').slice(0, 24)
  const stuckClaim = `${lockFile}.reap-${claimKey}`
  mkdirSync(stuckClaim)

  const realNow = Date.now
  let shifted = false
  Date.now = () => realNow() + (shifted ? 60_000 : 0)
  try {
    patchFs(t, {
      mkdirSync: (original) => (target, ...args) => {
        if (target === stuckClaim) shifted = true
        return original(target, ...args)
      },
    })
    const startedAt = process.hrtime.bigint()
    let thrown
    assert.throws(
      () => setPoolEnabled({ name: 'demo-skill', enabled: true, dshHome }),
      (error) => {
        thrown = error
        return error.code === 'pool-lock-timeout'
      },
    )
    const wallMs = Number(process.hrtime.bigint() - startedAt) / 1e6
    assert.ok(wallMs < 2000, `claim 被占住时不能无限忙等，实际 ${wallMs}ms`)
    assert.equal(thrown.code, 'pool-lock-timeout')
    assert.equal(existsSync(lockFile), true, '超时不能删别人的锁路径')
    assert.equal(existsSync(stuckClaim), true, '不能删别人的 reap claim')
  } finally {
    Date.now = realNow
  }
})

// ---------------------------------------------------------------- MANIFEST 校验与损坏保护

test('登记表读取：只接受普通对象 skills/record，数组 / 标量 / 原型键不污染也不抛错', (t) => {
  const dshHome = tempDir(t, 'mcs-dsh-')
  const file = join(poolRoot(dshHome), POOL_MANIFEST)
  mkdirSync(dirname(file), { recursive: true })
  const cases = [
    '[]',
    'null',
    'true',
    '42',
    '"text"',
    '{bad json',
    '{"skills":[]}',
    '{"skills":true}',
    '{"skills":null}',
    '{"skills":{"demo-skill":true}}',
    '{"skills":{"demo-skill":[]}}',
    '{"skills":{"__proto__":{"enabled":true,"polluted":true},"constructor":{"enabled":true},"prototype":{"enabled":true}}}',
  ]
  for (const text of cases) {
    writeFileSync(file, text, 'utf8')
    let manifest
    assert.doesNotThrow(() => {
      manifest = readManifest(dshHome)
    })
    assert.equal(typeof manifest, 'object')
    assert.ok(manifest !== null)
    assert.equal(Array.isArray(manifest.skills), false)
    assert.equal(typeof manifest.skills, 'object')
    assert.deepEqual(Object.keys(manifest.skills), [], `坏表应该被拒绝：${text}`)
    assert.equal(Object.hasOwn(manifest.skills, '__proto__'), false)
    assert.equal(Object.hasOwn(manifest.skills, 'constructor'), false)
    assert.equal(({}).polluted, undefined)
  }
  // 坏 record 被丢弃，好 record 仍可只读看到；写路径看到任何坏 record 会拒绝写回。
  writeFileSync(file, '{"skills":{"good-skill":{"enabled":true},"bad-skill":["x"],"another-bad":false,"__proto__":{"enabled":true},"constructor":{"enabled":true}}}', 'utf8')
  const partial = readManifest(dshHome)
  assert.deepEqual(Object.keys(partial.skills), ['good-skill'])
  assert.equal(partial.skills['good-skill'].enabled, true)
  assert.equal(({}).polluted, undefined)
})

test('登记表写路径：损坏表不静默覆盖，set / add / add --force / remove 都报错且保持原字节', (t) => {
  const corruptTables = [
    'not json',
    '[]',
    '{"skills":[]}',
    '{"skills":{"demo-skill":true}}',
    '{"skills":{"demo-skill":[]}}',
    '{"skills":{"__proto__":{"enabled":true}}}',
    '{"skills":{"good-skill":{"enabled":true},"bad-skill":false}}',
  ]
  for (const corrupt of corruptTables) {
    const dshHome = tempDir(t, 'mcs-dsh-')
    const source = makeSkill(join(tempDir(t, 'mcs-src-'), 'demo-skill'), { description: '新说明', body: '# 新正文\n' })
    const fresh = makeSkill(join(tempDir(t, 'mcs-src-new-'), 'new-skill'), { name: 'new-skill', description: '新技能' })
    const root = poolRoot(dshHome)
    const target = join(root, 'demo-skill')
    put(join(target, 'SKILL.md'), '---\nname: demo-skill\ndescription: 旧说明\n---\n\n# 旧正文\n')
    const manifestFile = join(root, POOL_MANIFEST)
    writeFileSync(manifestFile, corrupt, 'utf8')
    const before = readFileSync(manifestFile, 'utf8')

    assert.equal(setPoolEnabled({ name: 'demo-skill', enabled: true, dshHome }).error, 'manifest-corrupt')
    assert.equal(addToPool({ name: 'demo-skill', sourcePath: source, dshHome, force: true }).error, 'manifest-corrupt')
    assert.equal(addToPool({ name: 'new-skill', sourcePath: fresh, dshHome }).error, 'manifest-corrupt')
    assert.equal(removeFromPool('demo-skill', dshHome).error, 'manifest-corrupt')

    assert.equal(readFileSync(manifestFile, 'utf8'), before, `损坏表不能被静默覆盖：${corrupt}`)
    assert.equal(existsSync(target), true, '坏表时不能先删目录或换掉旧副本')
    assert.match(readFileSync(join(target, 'SKILL.md'), 'utf8'), /旧正文/u)
    assert.equal(existsSync(join(root, 'new-skill')), false, '坏表时 add 不能留下半个新目录')
    assert.deepEqual(leftovers(dshHome), [], '坏表错误路径也要清锁 / 临时文件')
  }
})

// ---------------------------------------------------------------- add --force 与开关

test('覆盖：--force 换源保留已启用的状态与新内容', (t) => {
  const dshHome = tempDir(t, 'mcs-dsh-')
  const source = makeSkill(join(tempDir(t, 'mcs-src-'), 'demo-skill'), { description: '旧说明', body: '# 旧正文\n' })
  addToPool({ name: 'demo-skill', sourcePath: source, dshHome })
  assert.equal(setPoolEnabled({ name: 'demo-skill', enabled: true, dshHome }).entry.enabled, true)
  writeFileSync(join(source, 'SKILL.md'), '---\nname: demo-skill\ndescription: 新说明\n---\n\n# 新正文\n', 'utf8')

  const forced = addToPool({ name: 'demo-skill', sourcePath: source, dshHome, force: true })
  assert.equal(forced.error, undefined)
  assert.equal(forced.entry.enabled, true, '强制换源要保留用户已打开的开关')
  assert.match(readFileSync(join(poolRoot(dshHome), 'demo-skill', 'SKILL.md'), 'utf8'), /# 新正文/u)
  const manifest = JSON.parse(readFileSync(join(poolRoot(dshHome), POOL_MANIFEST), 'utf8'))
  assert.equal(manifest.skills['demo-skill'].enabled, true)
  assert.equal(manifest.skills['demo-skill'].description, '新说明')
  assert.equal(readPool(dshHome).entries[0].enabled, true)
  assert.deepEqual(leftovers(dshHome), [])
})

test('并发：addToPool --force 换位期间 setPoolEnabled 被同一把锁挡住，不丢新内容也不丢 enabled', async (t) => {
  const dshHome = tempDir(t, 'mcs-dsh-')
  const source = makeSkill(join(tempDir(t, 'mcs-src-'), 'demo-skill'), { description: '旧说明', body: '# 旧正文\n' })
  addToPool({ name: 'demo-skill', sourcePath: source, dshHome })
  assert.equal(setPoolEnabled({ name: 'demo-skill', enabled: true, dshHome }).entry.enabled, true)
  writeFileSync(join(source, 'SKILL.md'), '---\nname: demo-skill\ndescription: 新说明\n---\n\n# 新正文\n', 'utf8')

  const target = join(poolRoot(dshHome), 'demo-skill')
  const triggerDir = tempDir(t, 'mcs-trigger-')
  const trigger = join(triggerDir, 'go')
  const childScript = [
    "import { existsSync } from 'node:fs'",
    `import { setPoolEnabled } from ${JSON.stringify(POOL_MODULE)}`,
    'const [trigger, dshHome] = process.argv.slice(1)',
    'const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))',
    "process.stdout.write('ready\\n')",
    'while (!existsSync(trigger)) await sleep(5)',
    "const result = setPoolEnabled({ name: 'demo-skill', enabled: true, dshHome })",
    "process.stdout.write(JSON.stringify(result) + '\\n')",
  ].join('\n')
  const child = spawn(process.execPath, ['--input-type=module', '-e', childScript, trigger, dshHome], { stdio: ['ignore', 'pipe', 'pipe'] })
  t.after(() => {
    if (child.exitCode === null) child.kill()
  })
  let out = ''
  let err = ''
  child.stdout.on('data', (chunk) => {
    out += chunk
  })
  child.stderr.on('data', (chunk) => {
    err += chunk
  })
  await new Promise((resolve, reject) => {
    const timer = setInterval(() => {
      if (out.includes('ready')) {
        clearInterval(timer)
        resolve()
      }
    }, 5)
    child.on('error', reject)
    child.on('exit', (code) => {
      if (!out.includes('ready')) {
        clearInterval(timer)
        reject(new Error(`child exited before ready (${code}): ${err}`))
      }
    })
  })

  let triggered = false
  patchFs(t, {
    renameSync: (original) => (from, to) => {
      const result = original(from, to)
      if (!triggered && from === target && typeof to === 'string' && to.includes('.backup-')) {
        triggered = true
        writeFileSync(trigger, 'go', 'utf8')
        // 父进程此时已持有登记表锁，并在「旧副本已挪走、新副本未就位」的窗口里停一下；
        // 子进程看到 trigger 会尝试 setPoolEnabled，必须被锁挡住直到换位与登记表更新完成。
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 350)
      }
      return result
    },
  })
  let forced
  try {
    forced = addToPool({ name: 'demo-skill', sourcePath: source, dshHome, force: true })
  } finally {
    if (!existsSync(trigger)) writeFileSync(trigger, 'go', 'utf8')
  }
  assert.equal(forced.error, undefined)
  assert.equal(forced.entry.enabled, true)
  await new Promise((resolve, reject) => {
    if (child.exitCode !== null) resolve()
    else child.once('exit', resolve)
    child.once('error', reject)
  })
  const lines = out.trim().split(/\r?\n/u)
  const childResult = JSON.parse(lines[lines.length - 1])
  assert.equal(childResult.error, undefined, `子进程 setPoolEnabled 不该在换位窗口里 not-found：${err}`)
  assert.equal(childResult.entry.enabled, true)
  assert.match(readFileSync(join(target, 'SKILL.md'), 'utf8'), /# 新正文/u, '换位必须完成到新副本')
  const manifest = JSON.parse(readFileSync(join(poolRoot(dshHome), POOL_MANIFEST), 'utf8'))
  assert.equal(manifest.skills['demo-skill'].enabled, true, '并发 add + enable 不能丢 enabled')
  assert.equal(manifest.skills['demo-skill'].description, '新说明')
  assert.deepEqual(leftovers(dshHome), [])
})
