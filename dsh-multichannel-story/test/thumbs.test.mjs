/**
 * 网页作品落盘缩略图（thumbs.js）：缓存键、按需生成、并发合并、不可用退回与路径边界。
 * 浏览器渲染本身不在这里启动真实 Chromium（注入 render），只验证服务与降级逻辑。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'

import { createThumbService, renderThumbnailWithPlaywright } from '../thumbs.js'
import { createWorksStore } from '../works.js'

function tempDir(t, prefix = 'mcs-thumb-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const put = (file, content = '') => {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, content, 'utf8')
}

function fixture(t, works = { page: { 'index.html': '<html>one</html>' } }) {
  const home = tempDir(t, 'mcs-thumb-home-')
  const dshHome = tempDir(t, 'mcs-thumb-dsh-')
  const store = createWorksStore({ dshHome, home })
  const root = store.info().root
  for (const [id, files] of Object.entries(works)) {
    for (const [name, content] of Object.entries(files)) put(join(root, id, name), content)
  }
  const dir = tempDir(t, 'mcs-thumb-cache-')
  return { store, root, dir }
}

test('按需生成并落盘：第一次渲染、之后命中缓存；渲染器失败回 ok:false', async (t) => {
  const { store, dir } = fixture(t)
  const renders = []
  const service = createThumbService({
    store,
    dir,
    render: async ({ entryFile, outFile }) => {
      renders.push({ entryFile, outFile })
      writeFileSync(outFile, Buffer.from([0xff, 0xd8, 0xff, 0xd9]))
      return true
    },
  })
  assert.equal(service.has('page'), false)
  assert.equal(service.fileOf('page'), null)
  const first = await service.ensure('page')
  assert.deepEqual(first, { ok: true, cached: false })
  assert.equal(renders.length, 1)
  assert.equal(renders[0].entryFile.endsWith(join('page', 'index.html')), true)
  assert.equal(service.has('page'), true)
  assert.equal(readFileSync(service.fileOf('page'))[0], 0xff)
  const again = await service.ensure('page')
  assert.deepEqual(again, { ok: true, cached: true })
  assert.equal(renders.length, 1, '缓存命中不重新起浏览器')
})

test('缓存按入口 HTML 的改动失效，旧图不再命中', async (t) => {
  const { store, root, dir } = fixture(t)
  let renders = 0
  const service = createThumbService({
    store,
    dir,
    render: async ({ outFile }) => {
      renders += 1
      writeFileSync(outFile, Buffer.from([0xff, 0xd8, renders]))
      return true
    },
  })
  await service.ensure('page')
  const oldFile = service.fileOf('page')
  // 入口改内容（大小变化会进缓存键）；sleep 确保 mtime 变化
  await new Promise((resolve) => setTimeout(resolve, 8))
  put(join(root, 'page', 'index.html'), '<html>second version</html>')
  assert.equal(service.has('page'), false, '改了入口 HTML 旧缓存不认')
  await service.ensure('page')
  assert.equal(renders, 2)
  assert.notEqual(service.fileOf('page'), oldFile)
  assert.equal(existsSync(oldFile), true, '旧缓存文件不删除（不同 key 不互相覆盖），由后续清理')
})

test('并发合并、串行队列与失败冷却：不会同时起多个截图，也不会每次都重试坏渲染器', async (t) => {
  const { store, dir } = fixture(t, {
    a: { 'index.html': '<html>a</html>' },
    b: { 'index.html': '<html>b</html>' },
  })
  let active = 0
  let maxActive = 0
  const releases = []
  let now = 1000
  const service = createThumbService({
    store,
    dir,
    now: () => now,
    render: ({ outFile }) => new Promise((resolve) => {
      active += 1
      maxActive = Math.max(maxActive, active)
      releases.push(() => {
        active -= 1
        writeFileSync(outFile, Buffer.from([0xff, 0xd8, 0xff]))
        resolve(true)
      })
    }),
  })
  const p1 = service.ensure('a')
  const p2 = service.ensure('a')
  const p3 = service.ensure('b')
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(releases.length, 1, '同一作品并发只渲染一次')
  assert.equal(maxActive, 1)
  releases[0]()
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(releases.length, 2, '另一份作品排在队列后面，不并行起浏览器')
  releases[1]()
  const [r1, r2, r3] = await Promise.all([p1, p2, p3])
  assert.deepEqual(r1, { ok: true, cached: false })
  assert.deepEqual(r2, r1)
  assert.deepEqual(r3, { ok: true, cached: false })
  assert.equal(maxActive, 1)

  // 失败后 5 分钟内不再反复起渲染器
  let calls = 0
  const cooling = createThumbService({
    store,
    dir: tempDir(t),
    now: () => now,
    render: async () => {
      calls += 1
      return false
    },
  })
  await cooling.ensure('a')
  assert.equal(calls, 1)
  now += 1000
  const second = await cooling.ensure('a')
  assert.deepEqual(second, { ok: false, reason: 'renderer-unavailable' })
  assert.equal(calls, 1)
  now += 5 * 60_000
  await cooling.ensure('a')
  assert.equal(calls, 2, '冷却结束允许再试')
})

test('边界：非网页作品、非法 id、越界路径不触发渲染；渲染抛错也回 ok:false', async (t) => {
  const { store, root, dir } = fixture(t, { cards: { 'index.html': '<html>x</html>' } })
  put(join(root, 'cards', 'out.pdf'), 'pdf')
  put(join(root, 'not-page', 'notes.txt'), 'x')
  let renders = 0
  const service = createThumbService({
    store,
    dir,
    render: async () => {
      renders += 1
      throw new Error('browser crash')
    },
  })
  assert.deepEqual(await service.ensure('missing'), { ok: false, reason: 'not-a-page' })
  assert.deepEqual(await service.ensure('../outside'), { ok: false, reason: 'not-a-page' })
  assert.deepEqual(await service.ensure('not-page'), { ok: false, reason: 'not-a-page' })
  assert.equal(service.has('../outside'), false)
  assert.equal(service.fileOf('nope'), null)
  const crashed = await service.ensure('cards')
  assert.deepEqual(crashed, { ok: false, reason: 'render-failed' })
  assert.equal(renders, 1, '渲染抛错只算一次失败，并进入冷却')
  assert.equal(readdirSync(dir).length, 0, '失败不留下半张图')
})

test('截图实现：加载不到 Playwright / 启动失败都安静返回 false，不抛', async () => {
  assert.equal(await renderThumbnailWithPlaywright({
    entryFile: '/nonexistent.html',
    outFile: '/tmp/never.jpg',
    load: async () => null,
  }), false)
  assert.equal(await renderThumbnailWithPlaywright({
    entryFile: '/nonexistent.html',
    outFile: '/tmp/never.jpg',
    load: async () => ({ chromium: { launch: async () => { throw new Error('no browser') } } }),
  }), false)
})

test('截图实现：禁用页面 JavaScript、只允许静态渲染，并拦截 http(s) 资源请求', async (t) => {
  const dir = tempDir(t)
  const outFile = join(dir, 'out.jpg')
  const entryFile = join(dir, 'index.html')
  writeFileSync(entryFile, '<html></html>')
  let pageOptions = null
  let routedPattern = null
  let gone = 0
  const page = {
    route: async (pattern) => {
      routedPattern = pattern
    },
    goto: async () => {},
    waitForTimeout: async () => {},
    screenshot: async ({ path }) => {
      writeFileSync(path, Buffer.from('fake-jpeg'))
    },
  }
  const module = {
    chromium: {
      launch: async () => ({
        newPage: async (options) => {
          pageOptions = options
          return page
        },
        close: async () => {
          gone += 1
        },
      }),
    },
  }
  const ok = await renderThumbnailWithPlaywright({ entryFile, outFile, load: async () => module })
  assert.equal(ok, true)
  assert.equal(pageOptions.javaScriptEnabled, false, '渲染缩略图不能执行作品页面里的脚本')
  assert.equal(pageOptions.viewport.width, 1440)
  assert.equal(pageOptions.viewport.height, 1080)
  assert.ok(routedPattern instanceof RegExp)
  assert.equal(routedPattern.test('https://evil.example/a.js'), true)
  assert.equal(routedPattern.test('http://evil.example/a'), true)
  assert.equal(routedPattern.test('file:///local/index.html'), false)
  assert.equal(readFileSync(outFile, 'utf8'), 'fake-jpeg')
  assert.equal(gone, 1, '无论成功失败都要关闭浏览器')
})

test('截图实现：goto 失败不截空白图、不落缓存，并通知页面级失败；启动失败不算页面级', async (t) => {
  const dir = tempDir(t)
  const entryFile = join(dir, 'index.html')
  const outFile = join(dir, 'out.jpg')
  writeFileSync(entryFile, '<html></html>')
  let shots = 0
  let closed = 0
  const page = {
    route: async () => {},
    goto: async () => {
      const error = new Error('net::ERR_FILE_NOT_FOUND')
      error.code = 'ERR_FILE_NOT_FOUND'
      throw error
    },
    waitForTimeout: async () => {},
    screenshot: async () => {
      shots += 1
    },
  }
  const module = {
    chromium: {
      launch: async () => ({
        newPage: async () => page,
        close: async () => {
          closed += 1
        },
      }),
    },
  }
  let pageFailures = 0
  const ok = await renderThumbnailWithPlaywright({
    entryFile,
    outFile,
    load: async () => module,
    onPageFailure: () => {
      pageFailures += 1
    },
  })
  assert.equal(ok, false)
  assert.equal(shots, 0, '导航失败不能继续截图')
  assert.equal(existsSync(outFile), false, '导航失败不能写缓存图')
  assert.equal(pageFailures, 1, '页面级失败要通知服务只冷却这一份')
  assert.equal(closed, 1)

  let launchFailures = 0
  const launchFailed = await renderThumbnailWithPlaywright({
    entryFile,
    outFile,
    load: async () => ({ chromium: { launch: async () => { throw new Error('no browser') } } }),
    onPageFailure: () => {
      launchFailures += 1
    },
  })
  assert.equal(launchFailed, false)
  assert.equal(launchFailures, 0, '启动失败属于渲染器不可用，不是单页失败')
})

test('页面级失败只冷却该作品，不阻断其它作品；成功或冷却结束后按缓存键恢复', async (t) => {
  const { store, dir } = fixture(t, {
    a: { 'index.html': '<html>a</html>' },
    b: { 'index.html': '<html>b</html>' },
  })
  let now = 1_000
  const attempts = []
  const service = createThumbService({
    store,
    dir,
    now: () => now,
    render: async ({ entryFile, outFile, onPageFailure }) => {
      attempts.push(entryFile)
      if (entryFile.endsWith(join('a', 'index.html'))) {
        onPageFailure()
        return false
      }
      writeFileSync(outFile, Buffer.from([0xff, 0xd8, 0xff]))
      return true
    },
  })
  assert.deepEqual(await service.ensure('a'), { ok: false, reason: 'render-failed' })
  assert.equal(attempts.length, 1)
  // 坏的是 a 的页面，但 b 不能被全局冷却挡住
  assert.deepEqual(await service.ensure('b'), { ok: true, cached: false })
  assert.equal(attempts.length, 2)
  // a 自己按缓存键冷却 5 分钟，不反复重试
  assert.deepEqual(await service.ensure('a'), { ok: false, reason: 'render-failed' })
  assert.equal(attempts.length, 2)
  now += 5 * 60_000 + 1
  assert.deepEqual(await service.ensure('a'), { ok: false, reason: 'render-failed' })
  assert.equal(attempts.length, 3, '冷却结束后允许再试这一份')
})

test('dispose：中止在途截图并返回 disposed，排队中的任务不再启动，之后拒绝生成', async (t) => {
  const { store, dir } = fixture(t, {
    a: { 'index.html': '<html>a</html>' },
    b: { 'index.html': '<html>b</html>' },
    c: { 'index.html': '<html>c</html>' },
  })
  const started = []
  const signals = []
  let release
  const service = createThumbService({
    store,
    dir,
    render: ({ entryFile, outFile, signal }) => {
      started.push(entryFile)
      signals.push(signal)
      if (!entryFile.endsWith(join('a', 'index.html'))) {
        writeFileSync(outFile, Buffer.from([0xff, 0xd8, 0xff]))
        return Promise.resolve(true)
      }
      return new Promise((resolve) => {
        release = () => {
          try {
            writeFileSync(outFile, Buffer.from([0xff, 0xd8, 0xff]))
          } catch {
            // 目录可能已被清理
          }
          resolve(true)
        }
      })
    },
  })
  const first = service.ensure('a')
  await new Promise((resolve) => setTimeout(resolve, 5))
  const queuedB = service.ensure('b')
  const queuedC = service.ensure('c')
  await new Promise((resolve) => setTimeout(resolve, 5))
  assert.equal(started.length, 1, '浏览器截图串行：第一张没完，后面排队')
  service.dispose()
  assert.equal(signals[0].aborted, true, '在途渲染要收到中止信号')
  release()
  const [ra, rb, rc] = await Promise.all([first, queuedB, queuedC])
  assert.deepEqual(ra, { ok: false, reason: 'disposed' })
  assert.deepEqual(rb, { ok: false, reason: 'disposed' })
  assert.deepEqual(rc, { ok: false, reason: 'disposed' })
  assert.equal(started.length, 1, 'dispose 后排队任务不再启动浏览器')
  assert.deepEqual(await service.ensure('a'), { ok: false, reason: 'disposed' })
})
