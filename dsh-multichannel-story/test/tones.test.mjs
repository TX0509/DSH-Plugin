/**
 * tones.js（文字语气库）的单元测试：内置文件读取、个人条目落盘与校验、id 命名空间、
 * 坏数据只丢一条而不是整份消失。
 *
 * 全部在临时目录里跑，不碰真实 `$DSH_HOME`，也不依赖任何网络或当前时间
 * （涉及时间的地方只断言「是个合法 ISO 串」，不比对具体时刻）。
 */
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'

import {
  BODY_MAX,
  BODY_MIN,
  BUILTIN_FILE,
  HINT_MAX,
  MAX_FILE_BYTES,
  MAX_PERSONAL_TONES,
  MAX_STORE_ENTRIES,
  NAME_MAX,
  PERSONAL_FILE,
  builtinTonesPath,
  createToneStore,
  loadBuiltinTones,
  validateToneInput,
} from '../tones.js'

/** 建一个用完就删的临时目录。 */
function tempDir(t, prefix = 'mcs-tones-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const put = (file, content) => {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, content, 'utf8')
}

/** 正文补到 BODY_MIN 以上：内置条目也要过正文长度校验（和内置那份随包文件同一套规则）。 */
const pad = (text = '') => `${text}${'语'.repeat(80)}`
const builtinBody = (id) => pad(`## 声音\n正文-${id}`)

/** 一条合法内置条目的形状（测试里只关心字段校验，不关心文案好坏）。 */
const builtinEntry = (id, extra = {}) => ({
  id,
  name: { zh: `名称-${id}`, en: `Name ${id}` },
  hint: { zh: `适合某类内容的说明-${id}`, en: `What it suits ${id}` },
  body: builtinBody(id),
  ...extra,
})

/** 写出一个只含给定条目的内置库目录。 */
function builtinDir(t, entries) {
  const dir = tempDir(t, 'mcs-tones-builtin-')
  put(join(dir, BUILTIN_FILE), JSON.stringify(entries))
  return dir
}

/** 个人库的 store（白名单以内），内置目录另给。 */
function storeFor(t, { builtin = [] } = {}) {
  const dshHome = tempDir(t, 'mcs-tones-home-')
  const dir = builtinDir(t, builtin)
  return { dshHome, store: createToneStore({ dshHome, builtinDir: dir }) }
}

/** 长度落在 BODY_MIN / BODY_MAX 之间的合法正文。 */
const goodBody = (n = BODY_MIN + 20) => '语'.repeat(n)

// ---------------------------------------------------------------- 内置库读取

test('内置库：正常条目读成 builtIn:true，中英叶子保留', (t) => {
  const dir = builtinDir(t, [builtinEntry('restrained')])
  const tones = loadBuiltinTones(dir)
  assert.equal(tones.length, 1)
  assert.equal(tones[0].id, 'restrained')
  assert.equal(tones[0].builtIn, true)
  assert.deepEqual(tones[0].name, { zh: '名称-restrained', en: 'Name restrained' })
  assert.equal(tones[0].body, builtinBody('restrained'))
})

test('内置库：文件不存在 / 坏 JSON / 不是数组都回空数组，不抛', (t) => {
  const empty = tempDir(t, 'mcs-tones-missing-')
  assert.deepEqual(loadBuiltinTones(empty), [])

  const broken = tempDir(t, 'mcs-tones-broken-')
  put(join(broken, BUILTIN_FILE), '{ not json')
  assert.deepEqual(loadBuiltinTones(broken), [])

  const notArray = tempDir(t, 'mcs-tones-object-')
  put(join(notArray, BUILTIN_FILE), JSON.stringify({ tones: [] }))
  assert.deepEqual(loadBuiltinTones(notArray), [])
})

test('内置库：坏条目只丢自己，其余照常读出', (t) => {
  const dir = builtinDir(t, [
    builtinEntry('good-one'),
    null,
    { id: 'no-name', hint: { zh: 'x', en: 'x' }, body: 'y' },
    { id: 'Bad_Id', ...builtinEntry('Bad_Id') },
    { ...builtinEntry('no-hint'), hint: { zh: '', en: '' } },
    { ...builtinEntry('no-body'), body: '   ' },
    builtinEntry('good-two'),
  ])
  assert.deepEqual(loadBuiltinTones(dir).map((tone) => tone.id), ['good-one', 'good-two'])
})

test('内置库：重复 id 只留第一条（客户端按 id 选中，两条同 id 会选中一个、写进另一个）', (t) => {
  const dir = builtinDir(t, [
    builtinEntry('dup', { body: pad('第一份') }),
    builtinEntry('dup', { body: pad('第二份') }),
  ])
  const tones = loadBuiltinTones(dir)
  assert.equal(tones.length, 1)
  assert.equal(tones[0].body, pad('第一份'))
})

test('内置库：`p-` 前缀是个人命名空间，内置文件里出现就丢掉', (t) => {
  const dir = builtinDir(t, [builtinEntry('p-12345678'), builtinEntry('ok')])
  assert.deepEqual(loadBuiltinTones(dir).map((tone) => tone.id), ['ok'])
})

test('内置库：名称/说明任一侧超长就丢这条', (t) => {
  const dir = builtinDir(t, [
    builtinEntry('long-name', { name: { zh: 'x', en: 'y'.repeat(NAME_MAX + 1) } }),
    builtinEntry('long-hint', { hint: { zh: 'x'.repeat(HINT_MAX + 1), en: 'y' } }),
    builtinEntry('fine'),
  ])
  assert.deepEqual(loadBuiltinTones(dir).map((tone) => tone.id), ['fine'])
})

test('内置库：控制字符被清掉，正文的换行与 Markdown 标记保留', (t) => {
  const dir = builtinDir(t, [{
    id: 'ctl',
    name: { zh: '名\u0000称', en: 'N\u0007ame' },
    hint: { zh: '说\u001b明', en: 'H\u0001int' },
    body: `## 声音\n\n第一段\u0000\n## 句式\n第二段${'语'.repeat(80)}`,
  }])
  const [tone] = loadBuiltinTones(dir)
  assert.deepEqual(tone.name, { zh: '名称', en: 'Name' })
  assert.deepEqual(tone.hint, { zh: '说明', en: 'Hint' })
  assert.equal(tone.body, `## 声音\n\n第一段\n## 句式\n第二段${'语'.repeat(80)}`)
})

test('内置库：只有一个语言时退化成单语字符串，不画空标签', (t) => {
  const dir = builtinDir(t, [{
    id: 'zh-only',
    name: { zh: '只有中文' },
    hint: { en: 'English only' },
    body: pad('正文'),
  }])
  const [tone] = loadBuiltinTones(dir)
  assert.equal(tone.name, '只有中文')
  assert.equal(tone.hint, 'English only')
})

test('builtinTonesPath 指向包目录里的内置文件', () => {
  assert.ok(builtinTonesPath().endsWith(BUILTIN_FILE))
})

// ---------------------------------------------------------------- 字段校验

test('validateToneInput：接受合法输入并做单行折叠', () => {
  const result = validateToneInput({
    name: '  克制   陈述 ',
    hint: '适合调查\n与辟谣',
    body: `  ${goodBody()}\r\n## 句式\r\n短句  `,
  })
  assert.equal(result.error, undefined)
  assert.equal(result.tone.name, '克制 陈述')
  assert.equal(result.tone.hint, '适合调查 与辟谣')
  // CRLF 归一成 LF、两侧空白收掉，内部结构不动。
  assert.equal(result.tone.body.startsWith('语'), true)
  assert.equal(result.tone.body.includes('\r'), false)
  assert.equal(result.tone.body.endsWith('短句'), true)
})

test('validateToneInput：逐条错误码', () => {
  const base = { name: '名字', hint: '说明', body: goodBody() }
  assert.equal(validateToneInput(null).error, 'bad-request')
  assert.equal(validateToneInput('x').error, 'bad-request')
  assert.equal(validateToneInput({ ...base, name: '   ' }).error, 'bad-name')
  assert.equal(validateToneInput({ ...base, name: 'x'.repeat(NAME_MAX + 1) }).error, 'name-too-long')
  assert.equal(validateToneInput({ ...base, hint: 'x'.repeat(HINT_MAX + 1) }).error, 'hint-too-long')
  assert.equal(validateToneInput({ ...base, body: '' }).error, 'bad-body')
  assert.equal(validateToneInput({ ...base, body: '语'.repeat(BODY_MIN - 1) }).error, 'body-too-short')
  assert.equal(validateToneInput({ ...base, body: '语'.repeat(BODY_MAX + 1) }).error, 'body-too-long')
  // 边界值本身必须放行：卡在正好 BODY_MIN / BODY_MAX 上是合法输入。
  assert.equal(validateToneInput({ ...base, body: '语'.repeat(BODY_MIN) }).error, undefined)
  assert.equal(validateToneInput({ ...base, body: '语'.repeat(BODY_MAX) }).error, undefined)
})

test('validateToneInput：hint 允许为空（不是每条说法都需要一句适用说明）', () => {
  const result = validateToneInput({ name: '名字', hint: '', body: goodBody() })
  assert.equal(result.error, undefined)
  assert.equal(result.tone.hint, '')
})

// ---------------------------------------------------------------- 个人库读写

test('list：内置 + 个人两份一起给，空的个人库也是合法状态', (t) => {
  const { store } = storeFor(t, { builtin: [builtinEntry('restrained')] })
  const first = store.list()
  assert.deepEqual(first.builtin.map((tone) => tone.id), ['restrained'])
  assert.deepEqual(first.personal, [])
  // 没有个人文件时不应该顺手建一个目录/文件（只装不用不该落盘）。
  assert.equal(existsSync(store.file), false)
})

test('save：新建分配 p- 前缀 id，落盘 0600，读回来字段一致', (t) => {
  const { store } = storeFor(t)
  const result = store.save({ name: '我的语气', hint: '自用', body: goodBody() })
  assert.equal(result.error, undefined)
  assert.match(result.tone.id, /^p-[a-z0-9]{8}$/u)
  assert.equal(result.tone.builtIn, undefined)
  assert.match(result.tone.updatedAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u)
  // 写入后的返回里已经带着最新清单，客户端不用再发一次 GET。
  assert.equal(result.personal.length, 1)
  assert.equal(result.builtin.length, 0)

  assert.equal(existsSync(store.file), true)
  if (process.platform !== 'win32') assert.equal(statSync(store.file).mode & 0o777, 0o600)

  const listed = store.list().personal
  assert.equal(listed.length, 1)
  assert.equal(listed[0].name, '我的语气')
  assert.equal(listed[0].builtIn, false)
  assert.equal(listed[0].body, goodBody())
})

test('save：给 id 就是更新，同一 id 不会多出一条', (t) => {
  const { store } = storeFor(t)
  const { tone } = store.save({ name: '旧名', body: goodBody() })
  const result = store.save({ id: tone.id, name: '新名', body: goodBody(200) })
  assert.equal(result.error, undefined)
  assert.equal(result.tone.id, tone.id)
  assert.equal(result.tone.name, '新名')
  assert.equal(result.personal.length, 1)
  assert.equal(store.list().personal[0].body.length, 200)
})

test('save：拒绝改内置条目（id 不在个人库里就是 not-found，不会把内置 id 写进个人文件）', (t) => {
  const { store } = storeFor(t, { builtin: [builtinEntry('restrained')] })
  assert.equal(store.save({ id: 'restrained', name: 'x', body: goodBody() }).error, 'bad-id')
  assert.equal(store.save({ id: 'p-00000000', name: 'x', body: goodBody() }).error, 'not-found')
  assert.equal(existsSync(store.file), false)
})

test('save：校验失败一个字节都不写', (t) => {
  const { store } = storeFor(t)
  assert.equal(store.save({ name: '', body: goodBody() }).error, 'bad-name')
  assert.equal(store.save({ name: 'x', body: '太短' }).error, 'body-too-short')
  assert.equal(existsSync(store.file), false)
})

test('save：超过 MAX_PERSONAL_TONES 条后拒绝新增（改已有那条仍然放行）', (t) => {
  const { store } = storeFor(t)
  const ids = []
  for (let i = 0; i < MAX_PERSONAL_TONES; i += 1) {
    const result = store.save({ name: `第 ${i} 条`, body: goodBody() })
    assert.equal(result.error, undefined)
    ids.push(result.tone.id)
  }
  assert.equal(store.save({ name: '多出来的一条', body: goodBody() }).error, 'too-many')
  // 满了不影响改已有的：上限管的是条数，不是写入次数。
  assert.equal(store.save({ id: ids[0], name: '改个名', body: goodBody() }).error, undefined)
})

test('save：id 不重复（连续新建 30 条）', (t) => {
  const { store } = storeFor(t)
  const ids = new Set()
  for (let i = 0; i < 30; i += 1) ids.add(store.save({ name: `n${i}`, body: goodBody() }).tone.id)
  assert.equal(ids.size, 30)
})

test('remove：删一条，其余不动；删不存在的 / 内置 id / 坏 id 分别报错', (t) => {
  const { store } = storeFor(t, { builtin: [builtinEntry('restrained')] })
  const a = store.save({ name: 'A', body: goodBody() }).tone
  store.save({ name: 'B', body: goodBody() })
  const removed = store.remove(a.id)
  assert.equal(removed.error, undefined)
  assert.equal(removed.removed, a.id)
  assert.deepEqual(removed.personal.map((tone) => tone.name), ['B'])
  // 内置那份不受影响。
  assert.deepEqual(removed.builtin.map((tone) => tone.id), ['restrained'])

  assert.equal(store.remove(a.id).error, 'not-found')
  assert.equal(store.remove('restrained').error, 'bad-id')
  assert.equal(store.remove('../etc').error, 'bad-id')
  assert.equal(store.remove('').error, 'bad-id')
})

test('读侧：手改坏的个人文件只丢坏条目，好条目照常列出', (t) => {
  const { store } = storeFor(t)
  const good = store.save({ name: '好的', body: goodBody() }).tone
  // 手改文件：塞进一堆坏形状，模拟旧版本 / 半截同步 / 人手动编辑。
  writeFileSync(store.file, JSON.stringify({
    version: 1,
    tones: [
      null,
      'string',
      { id: 'not-a-personal-id', name: 'x', body: goodBody() },
      { id: 'p-00000000', name: '', body: goodBody() },
      { id: 'p-00000001', name: '好的', body: '太短' },
      { id: 'p-00000002', name: '夹带超长', body: '语'.repeat(BODY_MAX + 1) },
      { id: 'p-00000003', name: '内层控制字符\u0000', hint: 'x', body: goodBody() },
      good,
    ],
  }), 'utf8')
  const personal = store.list().personal
  assert.deepEqual(personal.map((tone) => tone.id), ['p-00000003', good.id])
  assert.equal(personal[0].name, '内层控制字符')
})

test('读侧：坏 JSON / 超大文件都回空个人库，不抛', (t) => {
  const { store } = storeFor(t)
  mkdirSync(dirname(store.file), { recursive: true })
  writeFileSync(store.file, '{ 坏掉了', 'utf8')
  assert.deepEqual(store.list().personal, [])

  writeFileSync(store.file, 'x'.repeat(1024 * 1024 + 1), 'utf8')
  assert.deepEqual(store.list().personal, [])
})

test('读侧：重复的个人 id 只留第一条', (t) => {
  const { store } = storeFor(t)
  mkdirSync(dirname(store.file), { recursive: true })
  writeFileSync(store.file, JSON.stringify({
    version: 1,
    tones: [
      { id: 'p-aaaaaaaa', name: '第一', body: goodBody() },
      { id: 'p-aaaaaaaa', name: '第二', body: goodBody() },
    ],
  }), 'utf8')
  assert.deepEqual(store.list().personal.map((tone) => tone.name), ['第一'])
})

test('写回：只换目标文件，不留临时文件', (t) => {
  const { store } = storeFor(t)
  store.save({ name: 'A', body: goodBody() })
  store.save({ name: 'B', body: goodBody() })
  // 临时名是 `<file>.<pid>-<rand>`，rename 之后就没了：目录里只该剩 tones.json 一个文件。
  assert.deepEqual(readdirSync(dirname(store.file)), [PERSONAL_FILE])
})

test('文件权限：已经是只读的父目录写入会抛错，而不是静默成功', { skip: process.platform === 'win32' }, (t) => {
  const { store } = storeFor(t)
  const dir = dirname(store.file)
  mkdirSync(dir, { recursive: true })
  chmodSync(dir, 0o500)
  try {
    assert.throws(() => store.save({ name: 'x', body: goodBody() }))
  } finally {
    // 自己在 finally 里恢复权限：临时目录的清理是另一个 after 钩子，
    // 两者都挂在 t.after 上时执行顺序不可依赖，只读目录会让清理时删不掉。
    chmodSync(dir, 0o700)
  }
})


// ---------------------------------------------------------------- 读侧不丢数据（回归）

/** 直接写一份原始 tones.json（绕过 store，模拟手改 / 导入 / 旧版本文件）。 */
function writeRawFile(store, entries) {
  mkdirSync(dirname(store.file), { recursive: true })
  writeFileSync(store.file, JSON.stringify({ version: 1, tones: entries }), 'utf8')
}

const rawTone = (id, extra = {}) => ({ id, name: `条 ${id}`, hint: 'h', body: goodBody(), ...extra })

test('读侧不按创建上限截断：文件里 42 条就列 42 条', (t) => {
  const { store } = storeFor(t)
  const entries = Array.from({ length: 42 }, (_, index) => rawTone(`p-${String(index).padStart(8, '0')}`))
  writeRawFile(store, entries)
  assert.equal(store.list().personal.length, 42, '超量的文件要照原样列出来')
  // 超量只挡「新建」，不挡删除。
  assert.equal(store.save({ name: '再来一条', body: goodBody() }).error, 'too-many')
})

test('删一条只摘掉那一条：42 条的文件删完还剩 41 条（以前会连带丢掉截断部分）', (t) => {
  const { store } = storeFor(t)
  const entries = Array.from({ length: 42 }, (_, index) => rawTone(`p-${String(index).padStart(8, '0')}`))
  writeRawFile(store, entries)
  const result = store.remove('p-00000000')
  assert.equal(result.error, undefined)
  assert.equal(JSON.parse(readFileSync(store.file, 'utf8')).tones.length, 41)
  assert.equal(store.list().personal.length, 41)
})

test('认不出来的条目：界面上不显示，但写回时原样保留', (t) => {
  const { store } = storeFor(t)
  const keep = rawTone('p-11111111')
  const weird = { id: 'p-22222222', name: '正文超长的那条', body: '语'.repeat(5000) }
  const noId = { name: '没有 id' }
  writeRawFile(store, [keep, weird, noId])

  // 只列得出那一条，其余报成 dropped（提示，不是丢失）。
  const listed = store.list()
  assert.deepEqual(listed.personal.map((tone) => tone.id), ['p-11111111'])
  assert.equal(listed.dropped, 2)

  // 保存一条新的：两条认不出来的必须原样还在文件里。
  const saved = store.save({ name: '新的', body: goodBody() })
  assert.equal(saved.error, undefined)
  const after = JSON.parse(readFileSync(store.file, 'utf8')).tones
  assert.equal(after.length, 4, '原来 3 条 + 新建 1 条')
  assert.deepEqual(after[1], weird)
  assert.deepEqual(after[2], noId)

  // 删一条：同样不能在写回时把它们冲掉。
  assert.equal(store.remove(keep.id).error, undefined)
  const rest = JSON.parse(readFileSync(store.file, 'utf8')).tones
  assert.deepEqual(rest[0], weird)
  assert.deepEqual(rest[1], noId)
})

test('更新自己那条不会把派生字段（builtIn）写进用户文件', (t) => {
  const { store } = storeFor(t)
  const created = store.save({ name: 'A', body: goodBody() }).tone
  store.save({ id: created.id, name: 'B', body: goodBody() })
  const onDisk = JSON.parse(readFileSync(store.file, 'utf8')).tones[0]
  assert.equal('builtIn' in onDisk, false, 'builtIn 是读侧补的展示字段，不该落盘')
  assert.deepEqual(Object.keys(onDisk).sort(), ['body', 'hint', 'id', 'name', 'updatedAt'])
})

test('读不出来的文件：list 报错误码，save / remove 一律拒绝且一个字节都不改', (t) => {
  const cases = [
    ['坏 JSON', '{ 坏掉了', 'file-unreadable'],
    ['形状不对', JSON.stringify({ version: 1, tones: 'nope' }), 'file-unreadable'],
    ['条数超硬上限', JSON.stringify({ version: 1, tones: Array.from({ length: MAX_STORE_ENTRIES + 1 }, (_, i) => rawTone(`p-${String(i).padStart(8, '0')}`)) }), 'file-too-large'],
    ['文件超大', 'x'.repeat(MAX_FILE_BYTES + 1), 'file-too-large'],
  ]
  for (const [label, content, code] of cases) {
    const { store } = storeFor(t)
    mkdirSync(dirname(store.file), { recursive: true })
    writeFileSync(store.file, content, 'utf8')
    const before = readFileSync(store.file, 'utf8')

    const listed = store.list()
    assert.deepEqual(listed.personal, [], label)
    assert.equal(listed.error, code, label)

    assert.equal(store.save({ name: 'x', body: goodBody() }).error, code, `${label}：保存要拒绝`)
    assert.equal(store.remove('p-00000000').error, code, `${label}：删除要拒绝`)
    assert.equal(readFileSync(store.file, 'utf8'), before, `${label}：文件不能被改动`)
  }
})

test('空文件当空库：不算读不出来，能正常新建', (t) => {
  const { store } = storeFor(t)
  mkdirSync(dirname(store.file), { recursive: true })
  writeFileSync(store.file, '', 'utf8')
  assert.deepEqual(store.list(), { builtin: store.list().builtin, personal: [] })
  const saved = store.save({ name: 'A', body: goodBody() })
  assert.equal(saved.error, undefined)
  assert.equal(JSON.parse(readFileSync(store.file, 'utf8')).tones.length, 1)
})

test('内置条目同样过正文长度校验：太短或太长的丢掉，不整份失效', (t) => {
  const dir = builtinDir(t, [
    builtinEntry('too-short', { body: '太短' }),
    builtinEntry('too-long', { body: '语'.repeat(2001) }),
    builtinEntry('fine'),
  ])
  assert.deepEqual(loadBuiltinTones(dir).map((tone) => tone.id), ['fine'])
})

test('个人库里更新一条：保留原有 updatedAt 之外的字段以本次提交为准', (t) => {
  const { store } = storeFor(t)
  const created = store.save({ name: 'A', hint: '旧说明', body: goodBody() }).tone
  const updated = store.save({ id: created.id, name: 'A2', hint: '新说明', body: goodBody(300) }).tone
  assert.equal(updated.id, created.id)
  assert.equal(updated.hint, '新说明')
  assert.equal(updated.body.length, 300)
  assert.notEqual(updated.updatedAt, '')
})

// ---------------------------------------------------------------- 边界与并发（回归）

test('BOM：Windows 记事本另存的合法库能读、也能继续写', (t) => {
  const { store } = storeFor(t)
  put(store.file, `\uFEFF${JSON.stringify({ version: 1, tones: [rawTone('p-00000000', { name: '带 BOM 的' })] })}`)
  const listed = store.list()
  assert.equal(listed.error, undefined)
  assert.deepEqual(listed.personal.map((tone) => tone.id), ['p-00000000'])
  // 能写：否则用户只能按界面提示把文件删掉，等于丢数据
  const saved = store.save({ name: '新的一条', body: goodBody() })
  assert.equal(saved.error, undefined)
  assert.equal(JSON.parse(readFileSync(store.file, 'utf8')).tones.length, 2)
})

test('控制字符：一个字段里的多个都要删掉，不是只删第一个', (t) => {
  const parsed = validateToneInput({
    name: 'a\u0001b\u0002c\u007fd',
    hint: 'x\u0003y\u0004z',
    body: `${'语'.repeat(40)}\u0005${'语'.repeat(40)}\u0006`,
  })
  assert.equal(parsed.error, undefined)
  assert.equal(parsed.tone.name, 'abcd')
  assert.equal(parsed.tone.hint, 'xyz')
  assert.equal(parsed.tone.body.includes('\u0005'), false)
  assert.equal(parsed.tone.body.includes('\u0006'), false)
})

test('写回保留信封里不认识的顶层键，也不会把 version 改回 1', (t) => {
  const { store } = storeFor(t)
  put(store.file, JSON.stringify({ version: 2, note: 'keep-me', deleted: [], tones: [] }, null, 2))
  store.save({ name: 'A', body: goodBody() })
  const onDisk = JSON.parse(readFileSync(store.file, 'utf8'))
  assert.equal(onDisk.version, 2)
  assert.equal(onDisk.note, 'keep-me')
  assert.deepEqual(onDisk.deleted, [])
  assert.equal(onDisk.tones.length, 1)
})

test('并发写：读完之后文件被别处改过，保存/删除都拒绝写并回 conflict', (t) => {
  const dshHome = tempDir(t, 'mcs-tones-home-')
  const dir = builtinDir(t, [])
  const seed = createToneStore({ dshHome, builtinDir: dir })
  const mine = seed.save({ name: 'A', body: goodBody() }).tone
  // 模拟另一个实例在本次「读」与「写」之间落了盘：beforeWrite 正好落在这个窗口里。
  let fired = 0
  const store = createToneStore({
    dshHome,
    builtinDir: dir,
    beforeWrite: (file) => {
      if (fired > 0) return
      fired += 1
      const parsed = JSON.parse(readFileSync(file, 'utf8'))
      parsed.tones.push(rawTone('p-deadbeef', { name: '别处写的' }))
      writeFileSync(file, JSON.stringify(parsed), 'utf8')
    },
  })

  const saved = store.save({ name: 'B', body: goodBody() })
  assert.equal(saved.error, 'conflict')
  const afterSave = JSON.parse(readFileSync(store.file, 'utf8')).tones
  // 别处那条要还在，本进程那条不能以「整份写回」的形式把它压掉
  assert.deepEqual(afterSave.map((tone) => tone.id).sort(), [mine.id, 'p-deadbeef'].sort())
  assert.equal(afterSave.some((tone) => tone.name === 'B'), false)

  fired = 0
  const removed = store.remove(mine.id)
  assert.equal(removed.error, 'conflict')
  // 冲突时一个字节都不改：要删的那条还在（外部刚加的那条也在）
  assert.equal(
    JSON.parse(readFileSync(store.file, 'utf8')).tones.some((tone) => tone.id === mine.id),
    true,
  )

  // 冲突是一次性的：重读之后（没有新的外部改动）就该成功
  fired = 1
  const retried = store.save({ name: 'C', body: goodBody() })
  assert.equal(retried.error, undefined)
  assert.equal(
    JSON.parse(readFileSync(store.file, 'utf8')).tones.some((tone) => tone.name === 'C'),
    true,
  )
})

// ---------------------------------------------------------------- 写入边界：不能把自己写成读不出来的文件（回归）

test('新建：原始条数到达 MAX_STORE_ENTRIES 时拒绝新增，不改盘也不让 list 自锁', (t) => {
  const { store } = storeFor(t)
  // 199 条原始条目，其中只有 1 条界面认得出：只看可见条数（远少于 40）会误以为还能新建。
  const visible = rawTone('p-11111111', { name: '看得见的一条' })
  const hidden = Array.from({ length: MAX_STORE_ENTRIES - 2 }, (_, index) => ({ note: `认不出来的第 ${index} 条` }))
  writeRawFile(store, [visible, ...hidden])
  assert.equal(store.list().error, undefined)
  assert.equal(store.list().personal.length, 1)

  // 第 200 条仍然合法（readRaw 只在 > MAX_STORE_ENTRIES 时拒绝），写后照常能读。
  const created = store.save({ name: '补到两百条', body: goodBody() })
  assert.equal(created.error, undefined)
  assert.ok(created.tone.id)
  assert.equal(JSON.parse(readFileSync(store.file, 'utf8')).tones.length, MAX_STORE_ENTRIES)
  const listedAtCap = store.list()
  assert.equal(listedAtCap.error, undefined)
  assert.deepEqual(listedAtCap.personal.map((tone) => tone.name).sort(), [visible.name, created.tone.name].sort())

  // 第 201 条必须在写盘前拒绝：文件字节不变、没有临时文件、list 仍能正常读出已有内容。
  const before = readFileSync(store.file)
  const filesBefore = readdirSync(dirname(store.file))
  const rejected = store.save({ name: '第二百零一条', body: goodBody() })
  assert.equal(rejected.error, 'file-too-large')
  assert.deepEqual(readFileSync(store.file), before, '超限失败不能改动文件')
  assert.deepEqual(readdirSync(dirname(store.file)), filesBefore, '不能留下临时文件')
  const listedAfter = store.list()
  assert.equal(listedAfter.error, undefined, '失败后语气库必须仍然可读')
  assert.equal(listedAfter.personal.length, 2)
})

test('新建：文件里全是认不出来的条目时，到 MAX_STORE_ENTRIES 也不允许再追加', (t) => {
  const { store } = storeFor(t)
  writeRawFile(store, Array.from({ length: MAX_STORE_ENTRIES }, (_, index) => ({ note: `nope-${index}` })))
  const before = readFileSync(store.file)
  const result = store.save({ name: '再加一条', body: goodBody() })
  assert.equal(result.error, 'file-too-large')
  assert.deepEqual(readFileSync(store.file), before)
  assert.equal(store.list().error, undefined)
  assert.deepEqual(store.list().personal, [])
})

test('写入：序列化后 UTF-8 字节数超过 MAX_FILE_BYTES 时返回错误，磁盘不动且 list 仍可读', (t) => {
  const { store } = storeFor(t)
  // 紧凑写出的原文件约 2.7 MB（< 4 MiB，可读）；但保存时会 pretty-print：
  // 中文串每项展开后的 UTF-8 字节约 4.95 MB（> MAX_FILE_BYTES），而字符数约 4.05 M（< MAX_FILE_BYTES）。
  // 这样既覆盖「保存后变超大导致自锁」，也确保校验的是字节数而不是字符串长度。
  const bulk = Array.from({ length: 450000 }, () => '语')
  const original = JSON.stringify({ version: 1, tones: [rawTone('p-00000000', { name: '原始条目' })], bulk })
  assert.ok(Buffer.byteLength(original, 'utf8') <= MAX_FILE_BYTES, '原文件必须在可读上限内')
  put(store.file, original)
  const before = readFileSync(store.file)
  const filesBefore = readdirSync(dirname(store.file))
  assert.equal(store.list().error, undefined)
  assert.equal(store.list().personal.length, 1)

  const created = store.save({ name: '新建一条', body: goodBody() })
  assert.equal(created.error, 'file-too-large')
  assert.deepEqual(readFileSync(store.file), before, '新建超限不能改动磁盘')
  assert.deepEqual(readdirSync(dirname(store.file)), filesBefore, '不能留下临时文件')

  const updated = store.save({ id: 'p-00000000', name: '改个名', body: goodBody() })
  assert.equal(updated.error, 'file-too-large')
  assert.deepEqual(readFileSync(store.file), before, '更新超限不能改动磁盘')

  const removed = store.remove('p-00000000')
  assert.equal(removed.error, 'file-too-large')
  assert.deepEqual(readFileSync(store.file), before, '删除超限不能改动磁盘')
  assert.deepEqual(readdirSync(dirname(store.file)), filesBefore, '不能留下临时文件')

  // 失败之后原文件必须仍然可读，而不是像旧实现那样写进去后 list() 自锁成 file-too-large。
  const listed = store.list()
  assert.equal(listed.error, undefined)
  assert.deepEqual(listed.personal.map((tone) => tone.id), ['p-00000000'])
})
