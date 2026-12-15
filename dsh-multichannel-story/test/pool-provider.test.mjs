/**
 * pool-provider.js 的单元测试：自持技能池作为 skill provider 的行为。
 *
 * 这里守的是「插拔」的语义边界：
 *   - 只有 enabled 的条目才进候选（拔掉 = 模型看不到）；
 *   - 候选带着 rank 550 与目录型 resourceBase（全局同名技能优先，池子是兜底）；
 *   - 正文现读 SKILL.md，读不到就返回 undefined，不抛错、不编内容。
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'

import { POOL_MANIFEST, poolRoot, readPool } from '../pool.js'
import { POOL_PROVIDER_NAME, POOL_RANK, createPoolSkillProvider, splitSkillFile } from '../pool-provider.js'

function tempDir(t, prefix = 'mcs-pp-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** 造一个池内条目（形状与 pool.js 的 readPool 一致，只保留 provider 会读到的字段）。 */
function entry(dir, { name = 'demo', description = '说明', enabled = true } = {}) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\n\n# 正文\n\n照做。\n`, 'utf8')
  return { name, description, path: join(dir, 'SKILL.md'), enabled }
}

test('只把已启用的条目交出去', async (t) => {
  const dir = tempDir(t)
  const on = entry(join(dir, 'on'), { name: 'on-skill' })
  const off = entry(join(dir, 'off'), { name: 'off-skill', enabled: false })
  const provider = createPoolSkillProvider({ read: () => ({ entries: [on, off] }) })

  const list = await provider.list()
  assert.deepEqual(list.map((item) => item.name), ['on-skill'])
  assert.equal(provider.name, POOL_PROVIDER_NAME)
})

test('一次 list() 只读一遍池子（不重复文件 I/O）', async (t) => {
  const dir = tempDir(t)
  let reads = 0
  const item = entry(dir, { name: 'a' })
  const provider = createPoolSkillProvider({
    read: () => {
      reads += 1
      return { entries: [item] }
    },
  })
  await provider.list()
  assert.equal(reads, 1, 'list 只读一次')
  await provider.get({ name: 'a' })
  assert.equal(reads, 2, 'get 再读一次（开关要能即时反映）')
})

test('候选带 rank 550 与目录型 resourceBase：全局同名技能优先，池子兜底', async (t) => {
  const dir = tempDir(t)
  const item = entry(join(dir, 'a'), { name: 'a' })
  const [candidate] = await createPoolSkillProvider({ read: () => ({ entries: [item] }) }).list()
  assert.equal(candidate.rank, POOL_RANK)
  assert.equal(POOL_RANK > 500, true, '要排在两个用户根之后')
  assert.equal(POOL_RANK < 600, true, '要排在随包根之前')
  assert.equal(candidate.provider, POOL_PROVIDER_NAME)
  assert.equal(candidate.source, 'custom')
  assert.deepEqual(candidate.invocation, { modelInvocable: true, userInvocable: true })
  assert.equal(candidate.resourceBase.kind, 'directory')
  assert.equal(candidate.resourceBase.path, dirname(item.path))
  assert.equal(candidate.path, item.path)
})

test('同名条目只留第一条：get() 的匹配不留歧义', async (t) => {
  const dir = tempDir(t)
  const first = entry(join(dir, 'first'), { name: 'dup' })
  const second = entry(join(dir, 'second'), { name: 'dup' })
  const provider = createPoolSkillProvider({ read: () => ({ entries: [first, second] }) })
  const list = await provider.list()
  assert.equal(list.length, 1, '同名只交出一条')
  assert.equal(list[0].path, first.path, '保留前一条')
})

test('get 现读正文；关闭或认不出的候选返回 undefined', async (t) => {
  const dir = tempDir(t)
  const item = entry(join(dir, 'a'), { name: 'a', description: '一句说明' })
  const provider = createPoolSkillProvider({ read: () => ({ entries: [item] }) })

  const definition = await provider.get({ name: 'a', locator: dirname(item.path) })
  assert.equal(definition.name, 'a')
  assert.equal(definition.description, '一句说明')
  assert.ok(definition.content.includes('# 正文'))
  assert.equal(definition.content.includes('---'), false, '正文不含 frontmatter')
  assert.equal('rank' in definition, false, 'definition 不带 rank')

  assert.equal(await provider.get({ name: 'nope' }), undefined)
  // 关掉之后再取：候选没了，返回 undefined（而不是还在内存里）。
  const off = createPoolSkillProvider({ read: () => ({ entries: [{ ...item, enabled: false }] }) })
  assert.equal(await off.get({ name: 'a' }), undefined)
})

test('池子读挂了 / 文件被删：返回空候选与 undefined，不抛错', async () => {
  const broken = createPoolSkillProvider({
    read: () => {
      throw new Error('boom')
    },
  })
  assert.deepEqual(await broken.list(), [])

  const gone = createPoolSkillProvider({ read: () => ({ entries: [{ name: 'x', description: '说明', path: '/nope/SKILL.md', enabled: true }] }) })
  assert.equal((await gone.list()).length, 1, '候选仍按登记表给出')
  assert.equal(await gone.get({ name: 'x' }), undefined, '但正文读不到就不给内容')
})

test('过滤不合格候选：非严格 kebab 名 / 空说明 / 缺路径都不进 list()，也不拖垮其他条目', async (t) => {
  const dir = tempDir(t)
  const good = entry(join(dir, 'good'), { name: 'good-skill', description: '合格说明' })
  const badNames = ['Bad Name', 'bad--name', 'bad-', '-bad', 'bad_name', 'bad.name', 'bad/slash', '']
  const badNamed = badNames.map((name, index) => entry(join(dir, `bad-${index}`), { name, description: '有说明' }))
  const empty = entry(join(dir, 'empty'), { name: 'empty-desc', description: '' })
  const spaces = entry(join(dir, 'spaces'), { name: 'spaces-desc', description: '   ' })
  const noPath = { name: 'no-path', description: '有说明', enabled: true }
  const badPath = { name: 'bad-path', description: '有说明', path: '', enabled: true }
  const provider = createPoolSkillProvider({
    read: () => ({ entries: [...badNamed, empty, spaces, noPath, badPath, good] }),
  })

  const list = await provider.list()
  assert.deepEqual(list.map((item) => item.name), ['good-skill'], '只交出名字与说明都合格的候选')
  assert.equal(await provider.get({ name: 'Bad Name' }), undefined)
  assert.equal(await provider.get({ name: 'bad--name' }), undefined)
  assert.equal(await provider.get({ name: 'empty-desc' }), undefined)
  assert.equal(await provider.get({ name: 'spaces-desc' }), undefined)
  const goodDef = await provider.get({ name: 'good-skill' })
  assert.equal(goodDef.name, 'good-skill')
  assert.ok(goodDef.content.includes('# 正文'))
})

test('集成 readPool：非法声明名不能被目录名回退洗白，启用中的坏条目也被 provider 滤掉', async (t) => {
  const dshHome = tempDir(t, 'mcs-pp-dsh-')
  const root = poolRoot(dshHome)
  const putSkill = (id, frontmatter) => {
    const dir = join(root, id)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'SKILL.md'), `---\n${frontmatter}\n---\n\n# 正文\n`, 'utf8')
  }
  putSkill('good-dir', 'name: good-skill\ndescription: 合格说明')
  putSkill('bad-declared', 'name: Bad Name\ndescription: 有说明')
  putSkill('empty-desc', 'name: empty-desk\ndescription:')
  // 模拟旧版本 / 手工改登记表后这些坏条目都处于 enabled。
  writeFileSync(join(root, POOL_MANIFEST), JSON.stringify({
    skills: {
      'good-dir': { enabled: true },
      'bad-declared': { enabled: true },
      'empty-desc': { enabled: true },
    },
  }), 'utf8')

  const entries = readPool(dshHome).entries
  assert.equal(entries.find((item) => item.id === 'good-dir').name, 'good-skill')
  assert.equal(entries.find((item) => item.id === 'bad-declared').name, 'bad-declared', '展示名退回目录名')
  assert.equal(entries.find((item) => item.id === 'bad-declared').declaredName, 'Bad Name', '原始声明留给 provider 校验')

  const provider = createPoolSkillProvider({ read: () => readPool(dshHome) })
  const list = await provider.list()
  assert.deepEqual(list.map((item) => item.name), ['good-skill'])
  assert.equal(await provider.get({ name: 'Bad Name' }), undefined)
  assert.equal(await provider.get({ name: 'bad-declared' }), undefined, '回退目录名也不能绕过校验')
  assert.equal(await provider.get({ name: 'empty-desk' }), undefined)
  assert.ok((await provider.get({ name: 'good-skill' })).content.includes('# 正文'))
})

test('splitSkillFile：有/没有 frontmatter 都拆得对，BOM 不影响', () => {
  const withFm = splitSkillFile('\uFEFF---\nname: a\n---\n\n# 正文\n')
  assert.equal(withFm.frontmatter, 'name: a')
  assert.equal(withFm.body, '# 正文')
  const plain = splitSkillFile('# 只有正文\n')
  assert.equal(plain.frontmatter, '')
  assert.equal(plain.body, '# 只有正文')
})
