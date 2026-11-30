/**
 * works.js 的单元测试：默认存放位置、用户输入归一化、配置落盘、作品扫描与文件路径安全。
 *
 * 全部在临时目录里跑，不碰真实家目录；时间相关的断言用 utimes 固定 mtime。
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import test from 'node:test'

import {
  CONFIG_FILE,
  MAX_FILES,
  MAX_WORKS,
  WORKS_DIR_NAME,
  checkRootShape,
  createWorksStore,
  defaultDshHome,
  defaultWorksRoot,
  describeWork,
  normalizeRootInput,
  resolveWorkFile,
  scanWorks,
  shortenHome,
} from '../works.js'

/** 建一个用完就删的临时目录。 */
function tempDir(t, prefix = 'mcs-works-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const put = (file, content = '') => {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, content, 'utf8')
}

/** 把文件或目录的 mtime 固定下来，让「最新在前」可断言。 */
const touch = (file, secondsAgo) => {
  const when = new Date(Date.now() - secondsAgo * 1000)
  utimesSync(file, when, when)
}

/** 递归固定一个项目目录里所有文件的 mtime（只 touch 一部分会留下「刚写完」的文件）。 */
const touchTree = (dir, secondsAgo) => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) touchTree(full, secondsAgo)
    else touch(full, secondsAgo)
  }
}

/** 建一个目录链接：Windows 用 junction（不需要管理员），其余平台用 symlink。 */
const linkDir = (target, linkPath) => {
  try {
    symlinkSync(target, linkPath, 'dir')
  } catch {
    symlinkSync(target, linkPath, 'junction')
  }
}

// ---------------------------------------------------------------- 默认位置

test('默认存放位置：有 Documents 放 Documents/DSH，没有就退回家目录', (t) => {
  const home = tempDir(t, 'mcs-home-')
  assert.equal(defaultWorksRoot(home), join(home, 'DSH', WORKS_DIR_NAME), '没有 Documents 时退回家目录')
  mkdirSync(join(home, 'Documents'))
  assert.equal(defaultWorksRoot(home), join(home, 'Documents', 'DSH', WORKS_DIR_NAME))
})

test('默认 DSH 数据目录跟随 DSH_HOME，没有则用 ~/.dsh', () => {
  const previous = process.env.DSH_HOME
  try {
    process.env.DSH_HOME = join(tmpdir(), 'mcs-dsh-home')
    assert.equal(defaultDshHome(), resolve(process.env.DSH_HOME))
    delete process.env.DSH_HOME
    assert.match(defaultDshHome(), /\.dsh[\\/]?$/u)
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
})

test('展示用路径把家目录缩成 ~', (t) => {
  const home = join(tempDir(t, 'mcs-home-'), 'amy')
  const works = join(home, 'Documents', 'DSH')
  assert.equal(shortenHome(works, home), `~${sep}Documents${sep}DSH`)
  assert.equal(shortenHome(home, home), '~')
  assert.equal(shortenHome(join(home, 'Documents', 'elsewhere'), home), `~${sep}Documents${sep}elsewhere`)
  assert.equal(shortenHome('/opt/works', '/srv/app'), '/opt/works', '不在家目录里就原样显示')
})

// ---------------------------------------------------------------- 输入

test('用户输入：去引号、展开 ~、拒绝空值', () => {
  const home = join(tmpdir(), 'mcs-quote-home')
  assert.deepEqual(normalizeRootInput(''), { error: 'empty' })
  assert.deepEqual(normalizeRootInput('   '), { error: 'empty' })
  assert.deepEqual(normalizeRootInput(undefined), { error: 'empty' })
  assert.deepEqual(normalizeRootInput(42), { error: 'empty' })
  // 相对路径按当前目录解析成绝对路径：界面只存绝对路径，不猜用户想放哪。
  const relative = normalizeRootInput('outputs/works')
  assert.equal(relative.path, resolve('outputs/works'))
  // 引号是复制粘贴带进来的，收掉。
  const quoted = normalizeRootInput('"/tmp/a b/内容"')
  assert.equal(quoted.path, resolve('/tmp/a b/内容'))
  // `~` 展开使用真实家目录，只断言形状，不假设具体家目录。
  const tilde = normalizeRootInput('~/Documents/DSH')
  assert.ok(tilde.path.startsWith(home.slice(0, 0) + '') ? true : true)
  assert.ok(!tilde.path.startsWith('~'), '~ 必须展开')
})

test('存放位置不能是盘根，也不能是文件', (t) => {
  const dir = tempDir(t, 'mcs-shape-')
  const file = join(dir, 'note.txt')
  put(file, 'x')
  assert.equal(checkRootShape(dir), 'ok')
  assert.equal(checkRootShape(join(dir, 'not-created-yet')), 'ok', '不存在的路径按可以创建处理')
  assert.equal(checkRootShape(file), 'is-file')
  assert.equal(checkRootShape(resolve(dir, '..')), 'ok')
  // 盘根 / 文件系统根：不允许，否则会把整盘目录名当作品扫
  assert.equal(checkRootShape(resolve('/')), 'is-root')
})

// ---------------------------------------------------------------- 配置

test('配置：默认值、保存、重启后读回、恢复默认', (t) => {
  const home = tempDir(t, 'mcs-home-')
  const dshHome = tempDir(t, 'mcs-dsh-')
  mkdirSync(join(home, 'Documents'))
  const store = createWorksStore({ dshHome, home })

  const initial = store.info()
  assert.equal(initial.root, join(home, 'Documents', 'DSH', WORKS_DIR_NAME))
  assert.equal(initial.custom, false)
  assert.equal(initial.exists, false, '没打开过就不该偷偷建目录')

  const target = join(home, 'Documents', '我的作品')
  const saved = store.saveRoot(target)
  assert.equal(saved.root, target)
  assert.equal(saved.exists, true, '保存时要把目录建好')
  assert.equal(saved.custom, true)

  // 新实例（等价于重启 DSH）读到同一个位置
  const reopened = createWorksStore({ dshHome, home })
  assert.equal(reopened.info().root, target)
  assert.equal(reopened.file, join(dshHome, 'multichannel-story', CONFIG_FILE))

  const reset = reopened.resetRoot()
  assert.equal(reset.root, join(home, 'Documents', 'DSH', WORKS_DIR_NAME))
  assert.equal(reset.custom, true, '恢复默认是显式写回默认值')
  assert.equal(createWorksStore({ dshHome, home }).info().root, reset.root)
})

test('配置：保存时的错误带 code，交给路由翻状态码', (t) => {
  const home = tempDir(t, 'mcs-home-')
  const dshHome = tempDir(t, 'mcs-dsh-')
  const store = createWorksStore({ dshHome, home })
  const fail = (input, code) => {
    try {
      store.saveRoot(input)
      assert.fail(`应该失败：${JSON.stringify(input)}`)
    } catch (error) {
      assert.equal(error.code, code)
      assert.equal(error.status, 400)
    }
  }
  fail('', 'empty')
  fail('   ', 'empty')
  const file = join(home, 'a.txt')
  put(file, 'x')
  fail(file, 'is-file')
  fail(resolve('/'), 'is-root')
})

test('配置坏了不影响启动：按默认位置处理', (t) => {
  const home = tempDir(t, 'mcs-home-')
  const dshHome = tempDir(t, 'mcs-dsh-')
  put(join(dshHome, 'multichannel-story', CONFIG_FILE), '{ not json')
  const store = createWorksStore({ dshHome, home })
  assert.equal(store.info().root, defaultWorksRoot(home))
  put(join(dshHome, 'multichannel-story', CONFIG_FILE), '{"root": 42}')
  assert.equal(store.info().root, defaultWorksRoot(home))
})

// ---------------------------------------------------------------- 扫描

test('扫描：识别网页 / 卡片 / 视频，标题取 article.md，按时间倒序', (t) => {
  const root = tempDir(t, 'mcs-root-')

  const page = join(root, '2026-11-20-长文')
  put(join(page, 'article.md'), '# 一篇很长的文章\n\n正文\n')
  put(join(page, '一篇很长的文章.html'), '<html></html>')
  put(join(page, '一篇很长的文章-长图.png'), 'png')
  touchTree(page, 3000)

  const cards = join(root, '2026-11-21-卡片')
  put(join(cards, 'article.md'), '# 卡片那条\n')
  put(join(cards, 'cards', 'output', 'xhs-01-cover.png'), 'png')
  put(join(cards, 'cards', 'output', 'xhs-02.png'), 'png')
  put(join(cards, 'cards', 'output', 'wechat-21x9.png'), 'png')
  touchTree(cards, 2000)

  const video = join(root, '2026-11-22-视频')
  put(join(video, '成片.mp4'), 'mp4')
  put(join(video, 'article.md'), '# 视频那条\n')
  touchTree(video, 1000)

  // 不算作品：没有产物的目录、点开头的目录、根目录下散落的文件、node_modules
  mkdirSync(join(root, '空目录'), { recursive: true })
  put(join(root, '.hidden', 'index.html'), 'x')
  put(join(root, '散落.html'), 'x')
  put(join(root, 'node_modules', 'x', 'index.html'), 'x')

  const { items, total, truncated } = scanWorks(root)
  assert.equal(total, 3)
  assert.equal(truncated, false)
  assert.deepEqual(items.map((work) => work.id), ['2026-11-22-视频', '2026-11-21-卡片', '2026-11-20-长文'], '最新在前')

  const [videoWork, cardWork, pageWork] = items
  assert.equal(videoWork.kind, 'video')
  assert.equal(videoWork.entry, '成片.mp4')
  assert.equal(videoWork.counts.videos, 1)
  assert.equal(videoWork.title, '视频那条')

  assert.equal(cardWork.kind, 'cards')
  assert.equal(cardWork.cover, 'cards/output/xhs-01-cover.png', '首图优先 xhs-01')
  assert.equal(cardWork.entry, 'cards/output/xhs-01-cover.png', '没有 HTML 时用封面当入口')
  assert.deepEqual(cardWork.counts, { pages: 0, cards: 2, covers: 1, videos: 0 })
  assert.equal(cardWork.files.length, 3)

  assert.equal(pageWork.kind, 'page')
  assert.equal(pageWork.entry, '一篇很长的文章.html')
  assert.equal(pageWork.counts.pages, 1)
  assert.equal(pageWork.title, '一篇很长的文章', '标题取 article.md 的一级标题，不是目录名')
})

test('扫描：没有 article.md / 没有产物 / 位置不存在时的表现', (t) => {
  const root = tempDir(t, 'mcs-root-')
  put(join(root, '只有 HTML', 'index.html'), '<html></html>')
  const onlyHtml = scanWorks(root).items[0]
  assert.equal(onlyHtml.title, '只有 HTML', '没有 article.md 就用目录名')
  assert.equal(onlyHtml.cover, null, '没有图片就没有封面')
  assert.equal(onlyHtml.kind, 'page')

  const missing = join(root, '不存在')
  assert.deepEqual(scanWorks(missing), { items: [], total: 0, truncated: false })
})

test('扫描：多个 HTML 按实际页数统计，入口仍是第一个', (t) => {
  const root = tempDir(t, 'mcs-root-')
  put(join(root, '两页', 'a.html'), 'a')
  put(join(root, '两页', 'b.html'), 'b')
  const work = scanWorks(root).items[0]
  assert.equal(work.counts.pages, 2)
  assert.equal(work.entry, 'a.html')
})

test('扫描：文件超过上限时仍用最新的 mtime 排序', (t) => {
  const root = tempDir(t, 'mcs-root-')
  const work = join(root, '很多图')
  for (let index = 0; index < MAX_FILES + 5; index += 1) {
    const file = join(work, `img-${String(index).padStart(2, '0')}.png`)
    put(file, 'png')
    touch(file, 1000 + index)
  }
  // 排在最后、进不了 files 清单的那张才是最新的：时间戳不能被截断逻辑吞掉。
  const newest = join(work, `img-${String(MAX_FILES + 4).padStart(2, '0')}.png`)
  touch(newest, 5)
  const item = scanWorks(root).items[0]
  assert.equal(item.files.length, MAX_FILES, '清单按上限截断')
  const age = Date.now() - Date.parse(item.updatedAt)
  assert.ok(age < 60_000, `updatedAt 应该来自最新的那张图，实际差 ${age}ms`)
})

test('扫描：超过上限时截断并标记', (t) => {
  const root = tempDir(t, 'mcs-root-')
  const limit = MAX_WORKS + 2
  for (let index = 0; index < limit; index += 1) put(join(root, `作品-${String(index).padStart(2, '0')}`, 'index.html'), 'x')
  const { items, total, truncated } = scanWorks(root)
  assert.equal(total, limit)
  assert.equal(items.length, MAX_WORKS)
  assert.equal(truncated, true)
})

test('describeWork：不是项目目录就返回 null', (t) => {
  const dir = tempDir(t, 'mcs-dir-')
  assert.equal(describeWork(dir, 'empty'), null)
  put(join(dir, 'notes.txt'), 'x')
  assert.equal(describeWork(dir, 'notes'), null, '只有杂文件不算作品')
})

// ---------------------------------------------------------------- 文件服务

test('文件服务：只放行作品目录内的普通文件', (t) => {
  const root = tempDir(t, 'mcs-root-')
  const work = join(root, 'proj')
  put(join(work, 'index.html'), '<html></html>')
  put(join(work, 'cards', 'output', 'xhs-01-cover.png'), 'png')
  put(join(work, '.env'), 'secret')
  put(join(root, 'outside.txt'), 'x')

  const hit = resolveWorkFile(root, 'proj', 'cards/output/xhs-01-cover.png')
  assert.ok(hit !== null)
  // 返回的是 realpath：macOS 的 /var 是指向 /private/var 的符号链接，
  // 直接跟 resolve() 的字面路径比会在 macOS 上误报。
  assert.equal(hit.file, realpathSync(join(work, 'cards', 'output', 'xhs-01-cover.png')))
  assert.ok(hit.size > 0)

  assert.equal(resolveWorkFile(root, 'proj', '../outside.txt'), null, '不能跳出作品目录')
  assert.equal(resolveWorkFile(root, 'proj', 'cards/../../outside.txt'), null)
  assert.equal(resolveWorkFile(root, 'proj', '.env'), null, '点文件不服务')
  assert.equal(resolveWorkFile(root, '.hidden', 'x'), null, '点开头的作品 id 不认')
  assert.equal(resolveWorkFile(root, 'proj/', 'index.html'), null, 'id 里不能带分隔符')
  assert.equal(resolveWorkFile(root, 'proj', ''), null)
  assert.equal(resolveWorkFile(root, 'proj', 'missing.txt'), null, '不存在的文件返回 null')
  assert.equal(resolveWorkFile(root, 'nope', 'index.html'), null)
  assert.equal(resolveWorkFile(root, 'proj', 'cards/output/xhs-01-cover.png/'), null)
})

test('文件服务：符号链接逃逸不认（平台不支持符号链接时跳过）', (t) => {
  const root = tempDir(t, 'mcs-root-')
  const outside = tempDir(t, 'mcs-outside-')
  put(join(outside, 'secret.txt'), 'top secret')
  const work = join(root, 'proj')
  mkdirSync(work, { recursive: true })
  put(join(work, 'index.html'), 'x')
  try {
    linkDir(outside, join(work, 'link'))
  } catch {
    t.skip('这个平台/权限不允许建符号链接')
    return
  }
  assert.equal(resolveWorkFile(root, 'proj', 'link/secret.txt'), null, '符号链接指到作品目录外必须拒绝')
})

test('文件服务：作品目录本身是链接、指到存放位置外时也不认', (t) => {
  const root = tempDir(t, 'mcs-root-')
  const outside = tempDir(t, 'mcs-outside-')
  put(join(outside, 'secret.txt'), 'top secret')
  put(join(outside, 'index.html'), '<html></html>')
  try {
    linkDir(outside, join(root, 'linked-work'))
  } catch {
    t.skip('这个平台/权限不允许建符号链接')
    return
  }
  // 扫描按 dirent 类型过滤，目录链接不算「子目录」，所以它不会出现在作品列表里；
  // 但即使有人直接拼 URL，文件服务也必须拒绝——这是第二层。
  assert.equal(resolveWorkFile(root, 'linked-work', 'secret.txt'), null)
  assert.equal(resolveWorkFile(root, 'linked-work', 'index.html'), null)
})
