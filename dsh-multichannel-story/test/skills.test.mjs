/**
 * skills.js 与 `/api/skills` 的单元测试。
 *
 * 这一层的职责只有两件：把「注册表返回的各种形状」收敛成一份稳定清单，以及
 * **不把路径之类的宿主内部信息发出去**。两件都靠断言守住——技能清单是界面上
 * 一处随时可能被别的插件安装/卸载影响的东西，形状猜错时宁可空表，也不要崩。
 */
import assert from 'node:assert/strict'
import { Writable } from 'node:stream'
import test from 'node:test'

import { WORKS_BASE, createWorksRouter } from '../index.js'
import {
  CURATED,
  EMPTY_INVENTORY,
  MAX_OTHERS,
  describeSkills,
  normalizeSkillList,
  createSkillInventory,
} from '../skills.js'

// ---------------------------------------------------------------- 假 req / res

function fakeRes() {
  const chunks = []
  const res = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(Buffer.from(chunk))
      callback()
    },
  })
  res.status = 0
  res.headers = {}
  res.writeHead = (status, headers) => {
    res.status = status
    res.headers = headers ?? {}
    return res
  }
  res.text = () => Buffer.concat(chunks).toString('utf8')
  res.json = () => JSON.parse(res.text())
  return res
}

function fakeReq({ method = 'GET', url = '/', headers = {}, body } = {}) {
  // 与 readJson 的用法对齐：注册 data/end 监听后，在下个微任务把 body 推一次。
  const handlers = {}
  let scheduled = false
  const req = {
    method,
    url,
    headers,
    on(event, handler) {
      handlers[event] = [...(handlers[event] ?? []), handler]
      if (!scheduled) {
        scheduled = true
        queueMicrotask(() => {
          const chunk = Buffer.from(body ?? '')
          if (chunk.length > 0) for (const listener of handlers.data ?? []) listener(chunk)
          for (const listener of handlers.end ?? []) listener()
        })
      }
      return req
    },
    destroy() {},
  }
  return req
}

/** POST 一个 JSON body 的请求。 */
const postJson = (url, body) => fakeReq({
  method: 'POST',
  url,
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
})

/** 技能路由不碰作品配置：store 只需要在作品分支上被用到，这里给一个不会被执行到的桩。 */
const noStore = {
  resolveRoot: () => '/tmp/never-used',
  info: () => ({ root: '/tmp/never-used' }),
}

// ---------------------------------------------------------------- 归一化

test('归一化：数组 / {skills} / {items} 三种形状都认', () => {
  const one = [{ name: 'a', description: 'x' }]
  for (const raw of [one, { skills: one }, { items: one }]) {
    assert.deepEqual(normalizeSkillList(raw), [{ name: 'a', description: 'x', source: 'installed' }])
  }
})

test('归一化：认不出来的输入当空表，不抛错', () => {
  for (const raw of [null, undefined, 42, 'skills', {}, { skills: 'x' }, [null, 1, 'a', {}]]) {
    assert.deepEqual(normalizeSkillList(raw), [])
  }
})

test('归一化：没有名字的条目丢掉，同名只留一个', () => {
  const raw = [
    { description: '没有名字' },
    { name: '   ' },
    { name: 'dup', description: 'first' },
    { name: 'dup', description: 'second' },
  ]
  assert.deepEqual(normalizeSkillList(raw), [{ name: 'dup', description: 'first', source: 'installed' }])
})

test('归一化：说明压成一行并截断，控制字符不进界面', () => {
  const flat = normalizeSkillList([{ name: 'a', description: '一\n\n二\t三' }])[0]
  assert.equal(flat.description, '一 二 三')
  const long = normalizeSkillList([{ name: 'b', description: 'x'.repeat(400) }])[0]
  assert.equal(long.description.length, 200)
  assert.ok(long.description.endsWith('…'))
})

test('归一化：来源只放行已知类别，其余（可能带路径）一律记成 installed', () => {
  assert.equal(normalizeSkillList([{ name: 'a', source: 'bundled' }])[0].source, 'bundled')
  assert.equal(normalizeSkillList([{ name: 'a', source: 'global' }])[0].source, 'global')
  assert.equal(normalizeSkillList([{ name: 'a', source: '/Users/someone/.dsh/skills' }])[0].source, 'installed')
  assert.equal(normalizeSkillList([{ name: 'a', source: 42 }])[0].source, 'installed')
})

// ---------------------------------------------------------------- 分类

test('分类：认领的技能带 present 标记，缺的就是没装', () => {
  const payload = describeSkills([
    { name: 'khazix-writer', description: '长文' },
    { name: 'multichannel-story', description: '技能本体' },
  ])
  const byName = new Map(payload.curated.map((item) => [item.name, item]))
  assert.equal(payload.curated.length, CURATED.length)
  assert.equal(byName.get('khazix-writer').present, true)
  assert.equal(byName.get('khazix-writer').stage, 'writing')
  assert.equal(byName.get('khazix-writer').description, '长文', '装了的带一句说明')
  assert.equal(byName.get('guizang-page-skill').present, false)
  assert.equal(byName.get('guizang-page-skill').description, '', '没装的不带说明')
  // 我们自己的技能不在认领表里，落在「其余已装」。
  assert.equal(byName.has('multichannel-story'), false)
  assert.deepEqual(payload.others.map((item) => item.name), ['multichannel-story'])
  assert.equal(payload.total, 2)
  assert.equal(payload.othersTotal, 1)
})

test('分类：其余已装截断到上限，但数量照实报', () => {
  const many = Array.from({ length: MAX_OTHERS + 12 }, (_, index) => ({ name: `skill-${index}` }))
  const payload = describeSkills(many)
  assert.equal(payload.others.length, MAX_OTHERS)
  assert.equal(payload.othersTotal, MAX_OTHERS + 12)
  assert.equal(payload.total, MAX_OTHERS + 12)
  // 一个都没装时，认领表里每条都是 present: false，界面据此整组不渲染。
  assert.ok(payload.curated.every((item) => item.present === false))
})

test('分类：空注册表也回得出完整结构（界面不用做形状判断）', () => {
  const payload = describeSkills([])
  assert.deepEqual(Object.keys(payload).sort(), ['curated', 'others', 'othersTotal', 'total'])
  assert.equal(payload.total, 0)
  assert.equal(payload.others.length, 0)
  assert.ok(payload.curated.every((item) => item.present === false))
})

// ---------------------------------------------------------------- 读取口

test('读取口：没有 list() / 自己抛错，都收敛成空清单并标 unavailable', async () => {
  assert.deepEqual(await createSkillInventory(undefined)(), { ...EMPTY_INVENTORY })
  assert.deepEqual(await createSkillInventory({})(), { ...EMPTY_INVENTORY })
  const throwing = createSkillInventory({
    list: () => {
      throw new Error('boom')
    },
  })
  assert.deepEqual(await throwing(), { ...EMPTY_INVENTORY })
  const rejecting = createSkillInventory({ list: () => Promise.reject(new Error('boom')) })
  assert.deepEqual(await rejecting(), { ...EMPTY_INVENTORY })
})

test('形状自证：认不出来的返回值记一条 warn，只记形状不记取值', async () => {
  const warnings = []
  const logger = { warn: (message) => warnings.push(message) }
  // 一个既不认得像数组、也不带 skills/items 的对象：这是「形状没对上」的典型。
  const inventory = createSkillInventory({ list: async () => ({ entries: [{ name: 'a' }] }) }, { logger })
  const payload = await inventory()
  assert.equal(payload.total, 0)
  assert.equal(warnings.length, 1)
  assert.ok(warnings[0].includes('entries'), '要记下真实键名，排障才知道该认哪个字段')
  assert.ok(!warnings[0].includes('/'), '只记形状，不带路径之类的取值')

  // 空数组 / {skills: []} / {items: []} 都是合法空结果：不该刷日志。
  const quiet = []
  const quietLogger = { logger: { warn: (m) => quiet.push(m) } }
  await createSkillInventory({ list: async () => [] }, quietLogger)()
  await createSkillInventory({ list: async () => ({ skills: [] }) }, quietLogger)()
  await createSkillInventory({ list: async () => ({ items: [] }) }, quietLogger)()
  assert.deepEqual(quiet, [])

  // 只报一次：面板反复请求不该把日志刷满。
  let count = 0
  const once = createSkillInventory({ list: async () => ({ nope: 1 }) }, { logger: { warn: () => { count += 1 } } })
  await once()
  await once()
  await once()
  assert.equal(count, 1)
})

// ---------------------------------------------------------------- 路由

test('路由：GET /api/skills 回清单', async () => {
  const router = createWorksRouter({
    store: noStore,
    skills: async () => describeSkills([{ name: 'khazix-writer', description: '长文' }]),
  })
  const res = fakeRes()
  await router(fakeReq({ url: `${WORKS_BASE}/api/skills` }), res)
  assert.equal(res.status, 200)
  const body = res.json()
  assert.equal(body.total, 1)
  assert.ok(body.curated.find((item) => item.name === 'khazix-writer').present)
})

test('路由：不发路径、不发文件名，只发名字与说明', async () => {
  const router = createWorksRouter({
    store: noStore,
    skills: async () => describeSkills([
      // 注册表可能带 path：这里刻意塞一份真实形状的路径，断言它不出现在响应里。
      { name: 'a', description: 'x', path: '/Users/someone/.dsh/skills/a/SKILL.md', source: 'global' },
    ]),
  })
  const res = fakeRes()
  await router(fakeReq({ url: `${WORKS_BASE}/api/skills` }), res)
  const text = res.text()
  assert.doesNotMatch(text, /\/Users\//u)
  assert.doesNotMatch(text, /SKILL\.md/u)
})

test('路由：读取口抛错时仍回 200 空清单，不是 500', async () => {
  const router = createWorksRouter({
    store: noStore,
    skills: () => Promise.reject(new Error('boom')),
  })
  const res = fakeRes()
  await router(fakeReq({ url: `${WORKS_BASE}/api/skills` }), res)
  assert.equal(res.status, 200)
  assert.equal(res.json().error, 'unavailable')
  assert.equal(res.json().total, 0)
})

test('路由：没有注入读取口时回空清单', async () => {
  const res = fakeRes()
  await createWorksRouter({ store: noStore })(fakeReq({ url: `${WORKS_BASE}/api/skills` }), res)
  assert.equal(res.status, 200)
  assert.equal(res.json().total, 0)
})

test('路由：只接 GET', async () => {
  const router = createWorksRouter({ store: noStore, skills: async () => describeSkills([]) })
  const res = fakeRes()
  await router(fakeReq({ method: 'POST', url: `${WORKS_BASE}/api/skills` }), res)
  assert.equal(res.status, 405)
})


// ---------------------------------------------------------------- 池内技能开关

test('开关：POST /api/pool/toggle 成功后回一份最新清单', async () => {
  const calls = []
  const router = createWorksRouter({
    store: noStore,
    togglePool: async (name, enabled) => {
      calls.push([name, enabled])
      return {}
    },
    skills: async () => ({
      ...describeSkills([]),
      pool: { root: '/tmp/pool', entries: [{ name: 'khazix-writer', enabled: true }] },
    }),
  })
  const res = fakeRes()
  await router(postJson(`${WORKS_BASE}/api/pool/toggle`, { name: 'khazix-writer', enabled: true }), res)
  assert.equal(res.status, 200)
  assert.deepEqual(calls, [['khazix-writer', true]])
  assert.equal(res.json().pool.entries[0].enabled, true, '回的是刚写完的状态')
})

test('开关：参数不合法回 400，不调用写入', async () => {
  const calls = []
  const router = createWorksRouter({
    store: noStore,
    togglePool: async (...args) => {
      calls.push(args)
      return {}
    },
  })
  for (const body of [{ name: 'a' }, { enabled: true }, { name: '', enabled: true }, { name: 'a', enabled: 'yes' }]) {
    const res = fakeRes()
    await router(postJson(`${WORKS_BASE}/api/pool/toggle`, body), res)
    assert.equal(res.status, 400, `${JSON.stringify(body)} 应被拒绝`)
  }
  assert.deepEqual(calls, [])
})

test('开关：不认识的名字回 404，写入失败回 500', async () => {
  const notFound = fakeRes()
  await createWorksRouter({ store: noStore, togglePool: async () => ({ error: 'not-found' }) })(
    postJson(`${WORKS_BASE}/api/pool/toggle`, { name: 'x', enabled: true }), notFound)
  assert.equal(notFound.status, 404)

  const boom = fakeRes()
  await createWorksRouter({
    store: noStore,
    togglePool: async () => {
      throw new Error('boom')
    },
  })(postJson(`${WORKS_BASE}/api/pool/toggle`, { name: 'x', enabled: true }), boom)
  assert.equal(boom.status, 500)
})

test('开关：只接 POST；没有注入开关时回 unsupported', async () => {
  const router = createWorksRouter({ store: noStore })
  const get = fakeRes()
  await router(fakeReq({ url: `${WORKS_BASE}/api/pool/toggle` }), get)
  assert.equal(get.status, 405)

  const res = fakeRes()
  await router(postJson(`${WORKS_BASE}/api/pool/toggle`, { name: 'x', enabled: true }), res)
  assert.equal(res.status, 500)
  assert.equal(res.json().error, 'unsupported')
})


test('开关：非 JSON 请求体回 415，不写任何状态', async () => {
  const calls = []
  const router = createWorksRouter({ store: noStore, togglePool: async (...args) => { calls.push(args); return {} } })
  const res = fakeRes()
  const form = fakeReq({ method: 'POST', url: `${WORKS_BASE}/api/pool/toggle`, headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'name=a&enabled=true' })
  await router(form, res)
  assert.equal(res.status, 415)
  assert.deepEqual(calls, [])
})
