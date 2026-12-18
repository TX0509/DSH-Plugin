/**
 * 开跑前环境就绪度（readiness.js）：只读自检、按档位查、进程内缓存与并发单飞。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { READINESS_PRESETS, createReadinessService, parseReadiness } from '../readiness.js'

const report = (missing = []) => JSON.stringify({
  ok: 3 - missing.length,
  missing: missing.length,
  ready: missing.length === 0,
  items: [
    { section: '基础运行时', status: 'ok', label: 'node', detail: 'v20' },
    ...missing.map((label) => ({ section: '视频链路', status: 'missing', label, detail: '先安装它' })),
    { section: '基础运行时', status: 'info', label: '提示', detail: '只是提示' },
  ],
})

test('parseReadiness：只认真正的缺失条目，认不出 / 空列表返回 null 而不是假绿', () => {
  const parsed = parseReadiness(report(['ffmpeg']))
  assert.equal(parsed.missing, 1)
  assert.equal(parsed.ready, false)
  assert.equal(parsed.items.length, 3)
  assert.equal(parsed.items.find((item) => item.label === 'ffmpeg').detail, '先安装它')
  assert.equal(parsed.items.filter((item) => item.status === 'info').length, 1)

  const ready = parseReadiness(report())
  assert.equal(ready.ready, true)
  assert.equal(ready.missing, 0)

  // 非 JSON、没有 items、空 items、非法条目不编一份全绿
  assert.equal(parseReadiness('not json'), null)
  assert.equal(parseReadiness('{}'), null)
  assert.equal(parseReadiness(JSON.stringify({ items: [] })), null)
  assert.equal(parseReadiness(JSON.stringify({ items: [{ status: 'ok' }] })), null)
  const partial = parseReadiness(JSON.stringify({ items: [{ label: 'x', status: 'weird', detail: 7 }] }))
  assert.deepEqual(partial, { ok: 0, missing: 0, ready: true, items: [{ section: '', status: 'info', label: 'x', detail: '' }] })
})

test('按档位只查需要的开关，结果按档位缓存 30 秒', async () => {
  let now = 1_000_000
  const calls = []
  let missing = ['edge-tts']
  const service = createReadinessService({
    now: () => now,
    run: async ({ preset, flags }) => {
      calls.push({ preset, flags })
      return { stdout: report(missing), code: 1 }
    },
  })
  const deck = await service.check({ preset: 'deck' })
  assert.equal(deck.ready, false)
  assert.equal(deck.cached, false)
  assert.deepEqual(calls, [{ preset: 'deck', flags: ['--page', '--cards'] }])

  // 同一档位 30 秒内命中缓存，不重跑脚本
  now += 10_000
  const second = await service.check({ preset: 'deck' })
  assert.equal(second.cached, true)
  assert.equal(second.missing, 1)
  assert.equal(calls.length, 1)

  // 另一个档位各查各的，不能用 deck 的缓存
  await service.check({ preset: 'video' })
  assert.deepEqual(calls[1], { preset: 'video', flags: ['--page', '--cards', '--video'] })
  await service.check({ preset: 'page' })
  assert.deepEqual(calls[2], { preset: 'page', flags: ['--page'] })

  // force 绕缓存并刷新缓存；修好依赖后能变绿
  missing = []
  const forced = await service.check({ preset: 'video', force: true })
  assert.equal(forced.ready, true)
  assert.equal(forced.cached, false)
  assert.equal(calls.length, 4)
  const cachedGreen = await service.check({ preset: 'video' })
  assert.equal(cachedGreen.cached, true)
  assert.equal(cachedGreen.ready, true)

  // 过了 TTL 重新查
  now += 30_001
  await service.check({ preset: 'video' })
  assert.equal(calls.length, 5)

  // 不认识的档位不发命令
  await assert.rejects(() => service.check({ preset: 'unknown' }), (error) => error.code === 'bad-preset')
  assert.equal(calls.length, 5)
})

test('并发检查同一档位合并成一次；失败不入缓存，下次可以重来', async () => {
  let release
  let calls = 0
  let failNext = false
  const service = createReadinessService({
    run: () => {
      calls += 1
      if (failNext) {
        failNext = false
        return Promise.resolve({ timedOut: true, stdout: '' })
      }
      if (calls === 1) {
        return new Promise((resolve) => {
          release = () => resolve({ stdout: report(), code: 0 })
        })
      }
      return Promise.resolve({ stdout: report(['ffmpeg']), code: 1 })
    },
  })
  const first = service.check({ preset: 'deck' })
  const second = service.check({ preset: 'deck' })
  await Promise.resolve()
  assert.equal(calls, 1, '并发的相同检查只起一个进程')
  release()
  const [a, b] = await Promise.all([first, second])
  assert.equal(a.ready, true)
  assert.equal(b.ready, true)
  assert.equal(calls, 1)

  // 失败：超时归一为 timeout，不缓存
  failNext = true
  // 先把缓存打掉（用 force）
  await assert.rejects(() => service.check({ preset: 'deck', force: true }), (error) => error.code === 'timeout')
  const retried = await service.check({ preset: 'deck' })
  assert.equal(retried.ready, false, '失败后下一次真的重新检查')
  assert.equal(calls, 3)

  // 输出读不懂 / 进程起不来：都不缓存成「就绪」
  const broken = createReadinessService({ run: async () => ({ stdout: 'oops', code: 0 }) })
  await assert.rejects(() => broken.check({ preset: 'deck' }), (error) => error.code === 'preflight-failed')
  const missing = createReadinessService({ run: async () => ({ missing: true, stdout: '' }) })
  await assert.rejects(() => missing.check({ preset: 'deck' }), (error) => error.code === 'preflight-failed')
  assert.deepEqual(READINESS_PRESETS, ['deck', 'video', 'page'])
})

test('登记表与开始页三档一致：视频档查视频链路，单页档不查卡片', async () => {
  const seen = {}
  const service = createReadinessService({
    run: async ({ preset, flags }) => {
      seen[preset] = flags
      return { stdout: report(), code: 0 }
    },
  })
  for (const preset of READINESS_PRESETS) await service.check({ preset })
  assert.deepEqual(seen, {
    deck: ['--page', '--cards'],
    video: ['--page', '--cards', '--video'],
    page: ['--page'],
  })
})

test('在途检查期间点「重新检查」：排在旧检查后面真的再跑一次，不端回旧结果', async () => {
  let releaseFirst
  let missing = ['old-dependency']
  const firstReport = report(missing)
  const calls = []
  const service = createReadinessService({
    run: ({ preset }) => {
      calls.push(preset)
      if (calls.length === 1) {
        return new Promise((resolve) => {
          releaseFirst = () => resolve({ stdout: firstReport, code: 1 })
        })
      }
      return Promise.resolve({ stdout: report(missing), code: missing.length > 0 ? 1 : 0 })
    },
  })
  const first = service.check({ preset: 'deck' })
  await Promise.resolve()
  assert.equal(calls.length, 1, '第一次检查已经启动并挂起')
  missing = []
  const forced = service.check({ preset: 'deck', force: true })
  assert.equal(calls.length, 1, '旧检查还没结束，新检查排在它后面')
  releaseFirst()
  const [before, after] = await Promise.all([first, forced])
  assert.equal(before.ready, false)
  assert.equal(after.ready, true, '强制重检必须重新跑并读到修好后的结果')
  assert.equal(calls.length, 2)
  const cached = await service.check({ preset: 'deck' })
  assert.equal(cached.cached, true)
  assert.equal(cached.ready, true)
})

test('dispose：终止在途自检进程，之后拒绝新的检查', async () => {
  let killed = 0
  let settleRun
  let service
  service = createReadinessService({
    run: ({ onChild }) => new Promise((resolve) => {
      const child = {
        kill: () => {
          killed += 1
          resolve({ stdout: '', code: -1 })
        },
        once: () => {},
      }
      onChild(child)
      settleRun = () => resolve({ stdout: '', code: -1 })
    }),
  })
  const running = service.check({ preset: 'deck' })
  await Promise.resolve()
  service.dispose()
  assert.equal(killed, 1, '在途子进程要被杀掉')
  await assert.rejects(() => running, (error) => error.code === 'preflight-failed')
  await assert.rejects(() => service.check({ preset: 'deck' }), (error) => error.code === 'disposed')
  settleRun?.()
  service.dispose()
  assert.equal(killed, 1, '重复 dispose 不重复杀进程')
})
