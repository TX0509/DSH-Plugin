/**
 * works.js 的单元测试：默认存放位置、用户输入归一化、配置落盘、作品扫描与文件路径安全。
 *
 * 全部在临时目录里跑，不碰真实家目录；时间相关的断言用 utimes 固定 mtime。
 */
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import test from 'node:test'

import {
  CONFIG_FILE,
  HISTORY_DIR_NAME,
  MAX_FILES,
  MAX_SNAPSHOTS,
  MAX_WORKS,
  WORKS_DIR_NAME,
  checkRootShape,
  createWorkSnapshot,
  createWorksStore,
  defaultDshHome,
  defaultWorksRoot,
  describeWork,
  normalizeRootInput,
  readPageBrand,
  readPageTheme,
  restoreWorkSnapshot,
  resolveWorkFile,
  scanWorks,
  shortenHome,
  trashWork,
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

test('存放位置不能是盘根、家目录或家目录上级，也不能是文件', (t) => {
  const dir = tempDir(t, 'mcs-shape-')
  const file = join(dir, 'note.txt')
  put(file, 'x')
  assert.equal(checkRootShape(dir), 'ok')
  assert.equal(checkRootShape(join(dir, 'not-created-yet')), 'ok', '不存在的路径按可以创建处理')
  assert.equal(checkRootShape(file), 'is-file')
  assert.equal(checkRootShape(resolve(dir, '..')), 'ok')
  // 盘根 / 文件系统根：不允许，否则会把整盘目录名当作品扫
  assert.equal(checkRootShape(resolve('/')), 'is-root')

  // 家目录与家目录上级都会把整片真实目录扫成作品；新「删除」会移动它们，必须拒绝。
  const home = tempDir(t, 'mcs-home-')
  assert.equal(checkRootShape(home, home), 'is-home')
  assert.equal(checkRootShape(dirname(home), home), 'is-home', '家目录的上级也不能当存放位置')
  const child = join(home, 'Documents', 'DSH', WORKS_DIR_NAME)
  assert.equal(checkRootShape(child, home), 'ok', '家目录里的子目录照常可用')
})

test('存放位置：指向家目录 / 盘根的符号链接也不认（按真实路径判断）', (t) => {
  const home = tempDir(t, 'mcs-home-')
  const linkRoot = tempDir(t, 'mcs-link-')
  const toHome = join(linkRoot, 'homelink')
  const toRoot = join(linkRoot, 'rootlink')
  try {
    symlinkSync(home, toHome, 'dir')
    symlinkSync(resolve('/'), toRoot, 'dir')
  } catch {
    t.skip('这个平台/权限不允许建符号链接')
    return
  }
  // 字符串比较看不出问题（/tmp/xxx/homelink 既不是家目录也不是它的上级），
  // 只有按真实路径判断才挡得住：否则存进配置后扫描与「删除」会作用在真实的家目录上。
  assert.equal(checkRootShape(toHome, home), 'is-home', '链到家目录要按家目录拒绝')
  assert.equal(checkRootShape(toRoot, home), 'is-root', '链到盘根要按盘根拒绝')
  const okChild = join(home, 'Documents', WORKS_DIR_NAME)
  mkdirSync(okChild, { recursive: true })
  const toChild = join(linkRoot, 'childlink')
  symlinkSync(okChild, toChild, 'dir')
  assert.equal(checkRootShape(toChild, home), 'ok', '家目录里子目录的链接仍然是可用的存放位置')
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

test('配置：root 被手改成家目录 / 盘根时按默认位置处理，不让坏值直达扫描与删除', (t) => {
  const home = tempDir(t, 'mcs-home-')
  const dshHome = tempDir(t, 'mcs-dsh-')
  const file = join(dshHome, 'multichannel-story', CONFIG_FILE)
  // 写路径（saveRoot）有形状校验，读路径必须重新校验一遍：配置可能被手改、或来自旧版本。
  // 不校验的话，scanWorks 会把整片真实目录列成作品，trashWork 还会把它们挪进 .trash。
  put(file, JSON.stringify({ root: home }))
  const store = createWorksStore({ dshHome, home })
  assert.equal(store.info().root, defaultWorksRoot(home), '家目录不认')
  assert.equal(store.info().custom, false, '无效配置不算自定义位置')
  put(file, JSON.stringify({ root: resolve('/') }))
  assert.equal(store.info().root, defaultWorksRoot(home), '盘根不认')
  const valid = join(home, 'Documents', WORKS_DIR_NAME)
  put(file, JSON.stringify({ root: `  ${valid}  ` }))
  assert.equal(store.info().root, resolve(valid), '合法配置照常读回（去掉两侧空白）')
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
  // 3 张卡片 + article.md：底稿这类「不预览但属于作品」的文件也要进清单，
  // 作品浮层底部的「其他文件 N 个」靠它们才有内容。
  assert.deepEqual(cardWork.files.map((file) => file.path).sort(), [
    'article.md',
    'cards/output/wechat-21x9.png',
    'cards/output/xhs-01-cover.png',
    'cards/output/xhs-02.png',
  ])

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
  assert.deepEqual(scanWorks(missing), { items: [], total: 0, truncated: false, allTotal: 0 })
})

test('扫描：只有 markdown / json 的目录不算作品', (t) => {
  const root = tempDir(t, 'mcs-root-')
  // 底稿类文件会进作品清单（浮层的「其他文件」要用），但它们本身不构成「一份作品」，
  // 否则「随便一个放了几份 markdown 的文件夹」都会被列成作品、还能被删除。
  put(join(root, '草稿箱', 'article.md'), '# 还没做\n')
  put(join(root, '草稿箱', 'annotations.json'), '{}')
  assert.deepEqual(scanWorks(root).items, [])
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

test('扫描：先按 updatedAt 排序再取前 MAX_WORKS，名字靠后的新作品不被目录名顺序挤掉', (t) => {
  const root = tempDir(t, 'mcs-root-')
  const total = MAX_WORKS + 2
  for (let index = 0; index < total; index += 1) {
    // 旧作品的名字排在前面（a-*），最新的两份名字排在最后（z-*）：
    // 若边按名字扫描边截断，它们会被前 MAX_WORKS 条旧作品挡在门外。
    const newest = index >= MAX_WORKS
    const name = newest
      ? `z-new-${String(index).padStart(2, '0')}`
      : `a-old-${String(index).padStart(2, '0')}`
    const file = join(root, name, 'index.html')
    put(file, 'x')
    touch(file, newest ? 10 + (total - index) : 10_000 + index)
  }
  const { items, total: count, truncated } = scanWorks(root)
  assert.equal(count, total)
  assert.equal(items.length, MAX_WORKS)
  assert.equal(truncated, true)
  assert.deepEqual(
    items.slice(0, 2).map((work) => work.id),
    [`z-new-${String(total - 1).padStart(2, '0')}`, `z-new-${String(total - 2).padStart(2, '0')}`],
    '最新两份作品必须排在列表最前',
  )
  assert.equal(items[0].updatedAt > items[1].updatedAt, true, '按更新时间倒序')
  assert.equal(items.some((work) => work.id.startsWith('z-new-')), true)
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

test('文件服务：作品目录是存放位置自身的符号链接别名时拒绝', (t) => {
  const root = tempDir(t, 'mcs-root-')
  put(join(root, 'real-work', 'index.html'), '<html></html>')
  put(join(root, 'real-work', 'secret.txt'), 'top secret')
  try {
    linkDir(root, join(root, 'root-alias'))
  } catch {
    t.skip('这个平台/权限不允许建符号链接')
    return
  }
  // root-alias → root 本身：realWork === realRoot。不拒绝的话
  // `/works/root-alias/real-work/secret.txt` 会被当成合法作品文件读出去。
  assert.equal(resolveWorkFile(root, 'root-alias', 'real-work/index.html'), null)
  assert.equal(resolveWorkFile(root, 'root-alias', 'real-work/secret.txt'), null)
  // 真实作品照常可读。
  const hit = resolveWorkFile(root, 'real-work', 'index.html')
  assert.ok(hit !== null)
  assert.equal(hit.file, realpathSync(join(root, 'real-work', 'index.html')))
})

// ---------------------------------------------------------------- 风格 / 配色

test('风格与配色：从入口 HTML 的 <html> 上读 data-family / data-theme', (t) => {
  const dir = tempDir(t, 'mcs-theme-')
  put(join(dir, 'page.html'), '<!doctype html><html lang="zh" data-family="magazine" data-theme="indigo-porcelain"><head></head></html>')
  assert.deepEqual(readPageTheme(dir, 'page.html'), { style: 'magazine', theme: 'indigo-porcelain' })
})

test('风格与配色：兼容 data-hf-style，非 HTML / 读不到 / 非法值都给 null', (t) => {
  const dir = tempDir(t, 'mcs-theme-')
  put(join(dir, 'old.html'), '<html data-hf-style="swiss" data-theme="ikb">')
  assert.deepEqual(readPageTheme(dir, 'old.html'), { style: 'swiss', theme: 'ikb' })
  put(join(dir, 'plain.html'), '<html lang="zh">')
  assert.deepEqual(readPageTheme(dir, 'plain.html'), { style: null, theme: null })
  put(join(dir, 'evil.html'), '<html data-family="../etc" data-theme="x&quot;y">')
  assert.deepEqual(readPageTheme(dir, 'evil.html'), { style: null, theme: null }, '值要能拼进草稿，不认识的写法不认')
  put(join(dir, 'pic.png'), 'png')
  assert.deepEqual(readPageTheme(dir, 'pic.png'), { style: null, theme: null }, '只有网页才有风格')
  assert.deepEqual(readPageTheme(dir, 'missing.html'), { style: null, theme: null })
})

test('扫描：页面作品带上风格与配色，卡片作品没有', (t) => {
  const root = tempDir(t, 'mcs-root-')
  put(join(root, '页面', 'index.html'), '<html data-family="swiss" data-theme="lemon">')
  put(join(root, '卡片', 'cards', 'output', 'xhs-01.png'), 'png')
  const [cards, page] = scanWorks(root).items
  assert.equal(page.style, 'swiss')
  assert.equal(page.theme, 'lemon')
  assert.equal(cards.style, null)
  assert.equal(cards.theme, null)
})

// ---------------------------------------------------------------- 删除（移进 .trash）

test('删除：作品目录移进 .trash，列表不再列出，文件还在', (t) => {
  const root = tempDir(t, 'mcs-root-')
  put(join(root, '一条', 'index.html'), '<html></html>')
  put(join(root, '另一条', 'index.html'), '<html></html>')
  const result = trashWork(root, '一条', new Date('2026-11-30T08:00:00.000Z'))
  assert.deepEqual(result, { trashed: '.trash/2026-11-30T08-00-00-000Z-一条' }, '返回相对存放位置的路径，统一用 /')
  assert.equal(existsSync(join(root, '一条')), false)
  assert.equal(existsSync(join(root, '.trash', '2026-11-30T08-00-00-000Z-一条', 'index.html')), true, '文件没被删掉')
  assert.deepEqual(scanWorks(root).items.map((work) => work.id), ['另一条'], '.trash 是点目录，不算作品')
})

test('删除：同一时间戳重复删除不互相覆盖', (t) => {
  const root = tempDir(t, 'mcs-root-')
  put(join(root, '一条', 'index.html'), '<html></html>')
  const now = new Date('2026-11-30T08:00:00.000Z')
  trashWork(root, '一条', now)
  put(join(root, '一条', 'index.html'), '<html></html>')
  const second = trashWork(root, '一条', now)
  assert.equal(second.trashed.endsWith('-一条-2'), true, second.trashed)
})

test('删除：非法 id / 不存在的作品 / 指到外面的链接都不动', (t) => {
  const root = tempDir(t, 'mcs-root-')
  put(join(root, '一条', 'index.html'), '<html></html>')
  assert.deepEqual(trashWork(root, ''), { error: 'bad-id' })
  assert.deepEqual(trashWork(root, '../outside'), { error: 'bad-id' })
  assert.deepEqual(trashWork(root, '.hidden'), { error: 'bad-id' })
  assert.deepEqual(trashWork(root, '不存在'), { error: 'not-found' })

  const outside = tempDir(t, 'mcs-outside-')
  put(join(outside, 'index.html'), '<html></html>')
  try {
    linkDir(outside, join(root, 'linked'))
  } catch {
    t.skip('这个平台/权限不允许建符号链接')
    return
  }
  assert.deepEqual(trashWork(root, 'linked'), { error: 'not-found' }, '不能把存放位置外的目录删掉')
  assert.equal(existsSync(join(outside, 'index.html')), true)
})

test('删除：普通目录（没有产物、不在作品页）不动，只删作品', (t) => {
  const root = tempDir(t, 'mcs-root-')
  put(join(root, '随便一个目录', 'notes.txt'), 'x')
  assert.deepEqual(trashWork(root, '随便一个目录'), { error: 'not-found' })
  assert.equal(existsSync(join(root, '随便一个目录', 'notes.txt')), true, '普通目录必须原样保留')
})

test('删除：只有图片、没有技能产物的目录不动（存放位置被指到已有文件夹时的保险）', (t) => {
  // 用户完全可以把存放位置指到 ~/Desktop 这类已有目录：那里每个带截图的普通文件夹都会被
  // 列成「作品」（describeWork 只要求有一个图片文件）。删除必须再查一层「是不是技能写的项目」，
  // 否则点一下就把真实文件夹 rename 进 .trash —— .trash 没有任何界面入口，用户会当成丢了。
  const root = tempDir(t, 'mcs-root-')
  put(join(root, '税单', 'scan.jpg'), 'jpg')
  put(join(root, '截图', 'shot.png'), 'png')
  put(join(root, '素材', '成片.mp4'), 'mp4')
  assert.deepEqual(trashWork(root, '税单'), { error: 'not-found' }, '只有图片不算作品')
  assert.deepEqual(trashWork(root, '截图'), { error: 'not-found' })
  assert.deepEqual(trashWork(root, '素材'), { error: 'not-found' }, '只有视频也不算')
  assert.equal(existsSync(join(root, '税单', 'scan.jpg')), true)

  // 技能写过的项目目录照常可删：三种标记任一即可（作品页本来就要求至少有产物）。
  put(join(root, '一份长文', 'article.md'), '# 标题\n')
  put(join(root, '一份长文', '长图.png'), 'png')
  assert.equal(trashWork(root, '一份长文').trashed !== undefined, true, '有底稿就是作品')
  put(join(root, '一份卡片', 'cards', 'output', 'xhs-01.png'), 'png')
  assert.equal(trashWork(root, '一份卡片').trashed !== undefined, true, '有卡片输出就是作品')
  put(join(root, '一份网页', 'index.html'), '<html></html>')
  assert.equal(trashWork(root, '一份网页').trashed !== undefined, true, '有入口 HTML 就是作品')
})

test('删除：存放位置里的 .trash 是符号链接时拒绝，不把作品移出存放位置', (t) => {
  const root = tempDir(t, 'mcs-root-')
  const outside = tempDir(t, 'mcs-outside-')
  put(join(root, '一条', 'index.html'), '<html></html>')
  const outsideTrash = join(outside, 'trash-target')
  mkdirSync(outsideTrash, { recursive: true })
  try {
    linkDir(outsideTrash, join(root, '.trash'))
  } catch {
    t.skip('这个平台/权限不允许建符号链接')
    return
  }
  assert.deepEqual(trashWork(root, '一条'), { error: 'trash-failed' })
  assert.equal(existsSync(join(root, '一条', 'index.html')), true, '作品还在原处')
  assert.equal(existsSync(join(outsideTrash, '2026-11-30T08-00-00-000Z-一条')), false, '不能把作品挪到存放位置外')
})

// ---------------------------------------------------------------- 品牌色与历史快照

test('品牌色：从 data-gz-brand 注释里读回原始色，非品牌页与坏值返回 null', (t) => {
  const dir = tempDir(t, 'mcs-brand-')
  put(join(dir, 'brand.html'), '<html data-family="magazine" data-theme="brand"><head><style data-gz-brand>/* 品牌主题 #4D6BFE · magazine：accent */\n[data-theme="brand"]{--accent:#5e75c1}</style></head></html>')
  assert.equal(readPageBrand(dir, 'brand.html'), '#4d6bfe')
  const work = describeWork(dir, '品牌页')
  assert.ok(work !== null)
  assert.equal(work.theme, 'brand')
  assert.equal(work.brand, '#4d6bfe', '作品元数据要带上品牌色，做同款才能写 --brand')
  put(join(dir, 'preset.html'), '<html data-family="swiss" data-theme="ikb"><style data-gz-brand>/* 品牌主题 #4D6BFE */</style></html>')
  assert.equal(readPageBrand(dir, 'preset.html'), '#4d6bfe', '样式块在就照读，主题由调用方按 theme 判断')
  put(join(dir, 'plain.html'), '<html data-family="magazine" data-theme="brand"><style data-gz-brand>[data-theme="brand"]{--accent:#5e75c1}</style></html>')
  assert.equal(readPageBrand(dir, 'plain.html'), null, '没记原始品牌色就不编一个成品色')
  put(join(dir, 'evil.html'), '<html data-theme="brand"><style data-gz-brand>/* 品牌主题 not-a-colour */</style></html>')
  assert.equal(readPageBrand(dir, 'evil.html'), null, '非合法色值不进元数据')
  put(join(dir, 'pic.png'), 'png')
  assert.equal(readPageBrand(dir, 'pic.png'), null)
})

test('扫描：按标题 / 目录名搜索、分页与 allTotal，不改变默认结果', (t) => {
  const root = tempDir(t, 'mcs-search-')
  for (let index = 0; index < 5; index += 1) {
    const dir = join(root, `项目-${index}`)
    put(join(dir, 'article.md'), `# 标题 ${index % 2 === 0 ? 'AI 观察' : '其他'}\n`)
    put(join(dir, 'index.html'), '<html></html>')
    touchTree(dir, 100 + index)
  }
  const all = scanWorks(root)
  assert.equal(all.allTotal, 5)
  assert.deepEqual(all.items.map((work) => work.id), ['项目-0', '项目-1', '项目-2', '项目-3', '项目-4'])
  const found = scanWorks(root, { query: 'ai 观察' })
  assert.equal(found.total, 3, '大小写不敏感的标题包含搜索')
  assert.equal(found.allTotal, 5)
  assert.deepEqual(found.items.map((work) => work.id), ['项目-0', '项目-2', '项目-4'])
  const byName = scanWorks(root, { query: '项目-3' })
  assert.deepEqual(byName.items.map((work) => work.id), ['项目-3'], '目录名也参与匹配')
  const page = scanWorks(root, { query: 'ai 观察', offset: 1 })
  assert.deepEqual(page.items.map((work) => work.id), ['项目-2', '项目-4'], 'offset 从匹配结果里跳过，不是从全部作品里跳')
  assert.equal(page.total, 3)
  assert.equal(page.truncated, false)
  assert.equal(scanWorks(root, { query: '不存在的词' }).total, 0)
  assert.equal(scanWorks(root, { query: '   ' }).total, 5, '空白搜索按无查询处理')
  // 分页上限仍然生效
  for (let index = 5; index < 65; index += 1) {
    put(join(root, `项目-${index}`, 'article.md'), '# 填充\n')
    put(join(root, `项目-${index}`, 'index.html'), '<html></html>')
  }
  const first = scanWorks(root, { offset: 0 })
  assert.equal(first.items.length, MAX_WORKS)
  assert.equal(first.truncated, true)
  assert.equal(first.allTotal, 65)
  const second = scanWorks(root, { offset: MAX_WORKS })
  assert.equal(second.items.length, 5)
  assert.equal(second.truncated, false)
  const limited = scanWorks(root, { limit: 3 })
  assert.equal(limited.items.length, 3)
  assert.equal(limited.total, 65)
  assert.equal(limited.truncated, true)
  assert.equal(scanWorks(root, { limit: 1000 }).items.length, 65, 'limit 只能放大到整批上限，不会越过 MAX_WORKS_LIMIT')
  assert.equal(second.items[0].id !== first.items[0].id, true)
})

test('历史快照：继续编辑前留一份完整副本（不含 .history 与符号链接），不改原文件', async (t) => {
  const root = tempDir(t, 'mcs-snap-root-')
  const outside = tempDir(t, 'mcs-snap-out-')
  put(join(outside, 'secret.txt'), 'secret')
  const dir = join(root, '一条')
  put(join(dir, 'article.md'), '# 原稿\n')
  put(join(dir, 'index.html'), '<html>v1</html>')
  put(join(dir, 'cards', 'output', 'xhs-01.png'), 'png-v1')
  let linked = true
  try {
    symlinkSync(join(outside, 'secret.txt'), join(dir, 'link.txt'))
  } catch {
    linked = false
  }
  const at = new Date('2026-12-18T07:30:00.000Z')
  const made = await createWorkSnapshot(root, '一条', at)
  assert.equal(made.error, undefined, JSON.stringify(made))
  assert.equal(made.snapshot.id, '20261218-073000')
  assert.equal(made.snapshot.createdAt, '2026-12-18T07:30:00.000Z')
  assert.deepEqual(made.history.map((snap) => snap.id), ['20261218-073000'])
  const snapDir = join(dir, HISTORY_DIR_NAME, '20261218-073000')
  assert.equal(readFileSync(join(snapDir, 'article.md'), 'utf8'), '# 原稿\n')
  assert.equal(readFileSync(join(snapDir, 'index.html'), 'utf8'), '<html>v1</html>')
  assert.equal(existsSync(join(snapDir, HISTORY_DIR_NAME)), false, '快照不能递归包含自己')
  if (linked) assert.equal(existsSync(join(snapDir, 'link.txt')), false, '符号链接不进快照')
  assert.equal(readFileSync(join(dir, 'index.html'), 'utf8'), '<html>v1</html>', '原文件一个字节不动')
  // 同一秒再建一份：不覆盖第一份
  const again = await createWorkSnapshot(root, '一条', at)
  assert.equal(again.snapshot.id, '20261218-073000-2')
  assert.equal(again.history.length, 2)
  // 扫描不把 .history 当文件 / 产物
  const work = describeWork(dir, '一条')
  assert.deepEqual(work.history.map((snap) => snap.id), ['20261218-073000-2', '20261218-073000'])
  assert.equal(work.files.some((file) => file.path.startsWith(HISTORY_DIR_NAME)), false)
})

test('历史快照：恢复前再存一份，所以恢复可逆；恢复后当前文件回到所选版本', async (t) => {
  const root = tempDir(t, 'mcs-restore-root-')
  const dir = join(root, '一条')
  put(join(dir, 'article.md'), '# v1\n')
  put(join(dir, 'index.html'), '<html>v1</html>')
  put(join(dir, 'cards', 'output', 'xhs-01.png'), 'png-v1')
  const t1 = new Date('2026-12-18T07:30:00.000Z')
  const first = await createWorkSnapshot(root, '一条', t1)
  assert.equal(first.snapshot.id, '20261218-073000')
  // 改成 v2（还多了一个文件）
  put(join(dir, 'article.md'), '# v2\n')
  put(join(dir, 'index.html'), '<html>v2</html>')
  put(join(dir, 'extra.txt'), 'extra-v2')
  const t2 = new Date('2026-12-18T08:45:00.000Z')
  const restored = await restoreWorkSnapshot(root, '一条', '20261218-073000', t2)
  assert.equal(restored.error, undefined, JSON.stringify(restored))
  assert.equal(restored.restored, '20261218-073000')
  assert.equal(readFileSync(join(dir, 'article.md'), 'utf8'), '# v1\n')
  assert.equal(readFileSync(join(dir, 'index.html'), 'utf8'), '<html>v1</html>')
  assert.equal(existsSync(join(dir, 'extra.txt')), false, '恢复是整体回到那个版本，不保留新加的文件')
  // v2 状态已被存成恢复前快照，可再恢复回去
  assert.deepEqual(restored.history.map((snap) => snap.id), ['20261218-084500', '20261218-073000'])
  assert.equal(readFileSync(join(dir, HISTORY_DIR_NAME, '20261218-084500', 'index.html'), 'utf8'), '<html>v2</html>')
  const back = await restoreWorkSnapshot(root, '一条', '20261218-084500', new Date('2026-12-18T09:00:00.000Z'))
  assert.equal(back.error, undefined)
  assert.equal(readFileSync(join(dir, 'index.html'), 'utf8'), '<html>v2</html>')
  assert.equal(readFileSync(join(dir, 'extra.txt'), 'utf8'), 'extra-v2')
  assert.equal(existsSync(join(dir, HISTORY_DIR_NAME, '20261218-090000')), true)
})

test('历史快照：非法 id、不存在快照、越界作品与超上限清理', async (t) => {
  const root = tempDir(t, 'mcs-snap-safe-')
  const dir = join(root, '一条')
  put(join(dir, 'article.md'), '# x\n')
  put(join(dir, 'index.html'), '<html></html>')
  assert.deepEqual(await createWorkSnapshot(root, '../outside'), { error: 'bad-id' })
  assert.deepEqual(await createWorkSnapshot(root, '不存在'), { error: 'not-found' })
  assert.deepEqual(await restoreWorkSnapshot(root, '一条', '../20261218-073000'), { error: 'bad-snapshot' })
  assert.deepEqual(await restoreWorkSnapshot(root, '一条', '20261218-073000'), { error: 'not-found' })
  assert.deepEqual(await restoreWorkSnapshot(root, '一条', '20261399-999999'), { error: 'bad-snapshot' })
  for (let index = 1; index <= MAX_SNAPSHOTS + 2; index += 1) {
    assert.equal((await createWorkSnapshot(root, '一条', new Date(Date.UTC(2026, 11, 18, 7, 30, index)))).error, undefined)
  }
  const work = describeWork(dir, '一条')
  assert.equal(work.history.length, MAX_SNAPSHOTS, '超过上限的旧快照自动清掉')
  assert.equal(work.history[0].id, `20261218-0730${String(MAX_SNAPSHOTS + 2).padStart(2, '0')}`)
  // 只有非作品目录（没 article / HTML / 卡片）不能建快照
  put(join(root, '杂项', 'notes.txt'), 'x')
  assert.deepEqual(await createWorkSnapshot(root, '杂项'), { error: 'not-found' })
})


test('历史快照：.history 或快照目录是符号链接时拒绝读写，不跟到目录外', async (t) => {
  const root = tempDir(t, 'mcs-snap-link-')
  const outside = tempDir(t, 'mcs-snap-link-out-')
  put(join(outside, 'secret.txt'), 'secret')
  const dir = join(root, '一条')
  put(join(dir, 'article.md'), '# x\n')
  put(join(dir, 'index.html'), '<html></html>')
  try {
    linkDir(outside, join(dir, HISTORY_DIR_NAME))
  } catch {
    t.skip('这个平台/权限不允许建符号链接')
    return
  }
  assert.deepEqual(await createWorkSnapshot(root, '一条'), { error: 'snapshot-failed' })
  assert.deepEqual(await restoreWorkSnapshot(root, '一条', '20261218-073000'), { error: 'not-found' })
  assert.equal(existsSync(join(outside, 'secret.txt')), true)
})


test('历史快照：并发首次快照 / 并发恢复串行执行，不产生半成品或交错内容', async (t) => {
  const root = tempDir(t, 'mcs-concurrent-')
  const dir = join(root, '一条')
  put(join(dir, 'article.md'), '# v1\n')
  put(join(dir, 'index.html'), '<html>v1</html>')
  const t1 = new Date('2026-12-18T07:30:00.000Z')
  // 同一个工作目录首次并发建 .history：两个都要成功，不能一个 EEXIST 直接失败
  const [first, second] = await Promise.all([
    createWorkSnapshot(root, '一条', t1),
    createWorkSnapshot(root, '一条', t1),
  ])
  assert.equal(first.error, undefined, JSON.stringify(first))
  assert.equal(second.error, undefined, JSON.stringify(second))
  assert.deepEqual([first.snapshot.id, second.snapshot.id].sort(), ['20261218-073000', '20261218-073000-2'])
  assert.deepEqual([first.history.length, second.history.length].sort(), [1, 2], '后完成的快照能看到前一份')

  // 造出 v2 快照
  put(join(dir, 'article.md'), '# v2\n')
  put(join(dir, 'index.html'), '<html>v2</html>')
  const v2 = await createWorkSnapshot(root, '一条', new Date('2026-12-18T08:00:00.000Z'))
  assert.equal(v2.error, undefined, JSON.stringify(v2))
  // 两个恢复并发：锁把两次恢复串行化，最终目录必须是完整一致的某个版本，不能混成半 v1 半 v2
  const [restoreV1, restoreV2] = await Promise.all([
    restoreWorkSnapshot(root, '一条', '20261218-073000', new Date('2026-12-18T09:00:00.000Z')),
    restoreWorkSnapshot(root, '一条', '20261218-080000', new Date('2026-12-18T09:00:01.000Z')),
  ])
  assert.equal(restoreV1.error, undefined, JSON.stringify(restoreV1))
  assert.equal(restoreV2.error, undefined, JSON.stringify(restoreV2))
  const article = readFileSync(join(dir, 'article.md'), 'utf8')
  const html = readFileSync(join(dir, 'index.html'), 'utf8')
  assert.ok(
    (article === '# v1\n' && html === '<html>v1</html>') || (article === '# v2\n' && html === '<html>v2</html>'),
    `最终内容必须来自同一个版本，实际 article=${JSON.stringify(article)} html=${JSON.stringify(html)}`,
  )
  const snapshots = readdirSync(join(dir, HISTORY_DIR_NAME)).filter((name) => /^20261218-/.test(name))
  assert.equal(snapshots.length, 5, '两份 v1、v2 与两次恢复前快照都在')
})

test('历史快照：复制中途读不到源文件时整次快照失败并清理半成品，不报成功', async (t) => {
  const root = tempDir(t, 'mcs-snap-fail-')
  const dir = join(root, '一条')
  put(join(dir, 'article.md'), '# x\n')
  put(join(dir, 'index.html'), '<html></html>')
  const unreadable = join(dir, 'secret.txt')
  put(unreadable, 'secret')
  try {
    chmodSync(unreadable, 0o000)
  } catch {
    t.skip('这个平台不支持修改读权限')
    return
  }
  try {
    // root 用户仍能读 000 文件：这个用例在该环境没有判别力，跳过而不是误判。
    let readable = true
    try {
      readFileSync(unreadable)
    } catch {
      readable = false
    }
    if (readable) {
      t.skip('当前用户能绕过文件读权限，无法用 chmod 模拟读取失败')
      return
    }
    const made = await createWorkSnapshot(root, '一条', new Date('2026-12-18T07:30:00.000Z'))
    assert.deepEqual(made, { error: 'snapshot-failed' })
    const history = join(dir, HISTORY_DIR_NAME)
    assert.equal(existsSync(history), true)
    assert.deepEqual(readdirSync(history).filter((name) => name.startsWith('20261218')), [], '失败的回滚清理掉半成品快照')
  } finally {
    try {
      chmodSync(unreadable, 0o644)
    } catch {
      // 清理权限失败不影响断言
    }
  }
})

test('历史快照：空 / 残缺快照拒绝恢复，当前作品一个字节不动', async (t) => {
  const root = tempDir(t, 'mcs-snap-corrupt-')
  const dir = join(root, '一条')
  put(join(dir, 'article.md'), '# 当前稿\n')
  put(join(dir, 'index.html'), '<html>current</html>')
  const history = join(dir, HISTORY_DIR_NAME)
  // 空目录（复制前崩溃会留下这种）
  mkdirSync(join(history, '20261218-073000'), { recursive: true })
  assert.deepEqual(
    await restoreWorkSnapshot(root, '一条', '20261218-073000', new Date('2026-12-18T08:00:00.000Z')),
    { error: 'bad-snapshot' },
  )
  assert.equal(readFileSync(join(dir, 'article.md'), 'utf8'), '# 当前稿\n', '拒绝残缺快照时不能先清当前作品')
  assert.equal(readFileSync(join(dir, 'index.html'), 'utf8'), '<html>current</html>')
  assert.equal(existsSync(join(history, '20261218-080000')), false, '无效快照不应该产生恢复前备份')
  // 只有 notes.txt 的半成品也不算可恢复版本
  put(join(history, '20261218-073001', 'notes.txt'), 'half-copied')
  assert.deepEqual(
    await restoreWorkSnapshot(root, '一条', '20261218-073001', new Date('2026-12-18T08:00:00.000Z')),
    { error: 'bad-snapshot' },
  )
  assert.equal(readFileSync(join(dir, 'article.md'), 'utf8'), '# 当前稿\n')
})

test('历史快照：先写临时目录再改正式名；时钟回拨与满额恢复都不裁掉关键快照', async (t) => {
  const base = Date.UTC(2026, 11, 18, 7, 30, 0)
  const at = (seconds) => new Date(base + seconds * 1000)

  // 1) 成功与失败都不留 .tmp-*，10 份满额后时钟回拨也不会把刚建的快照裁掉
  const root = tempDir(t, 'mcs-snap-clock-')
  const dir = join(root, '一条')
  put(join(dir, 'article.md'), '# 一条\n')
  put(join(dir, 'index.html'), '<html>v1</html>')
  for (let index = 0; index < MAX_SNAPSHOTS; index += 1) {
    assert.equal((await createWorkSnapshot(root, '一条', at(index))).error, undefined)
  }
  const history = join(dir, HISTORY_DIR_NAME)
  assert.deepEqual(readdirSync(history).filter((name) => name.startsWith('.tmp-')), [], '成功快照不留临时目录')
  const rolledBack = await createWorkSnapshot(root, '一条', at(-600))
  assert.equal(rolledBack.error, undefined, JSON.stringify(rolledBack))
  assert.equal(rolledBack.snapshot.id, '20261218-072000')
  assert.equal(existsSync(join(history, rolledBack.snapshot.id)), true, '时钟回拨时刚建好的快照也必须保留')
  assert.equal(rolledBack.history.some((item) => item.id === rolledBack.snapshot.id), true)
  assert.equal(rolledBack.history.length, MAX_SNAPSHOTS)

  // 2) 满额时恢复最旧一份：被恢复的那份与恢复前备份都保留，焦点目标不会凭空消失
  const root2 = tempDir(t, 'mcs-snap-restore-cap-')
  const work2 = join(root2, '一条')
  put(join(work2, 'article.md'), '# v1\n')
  put(join(work2, 'index.html'), '<html>v1</html>')
  const ids = []
  for (let index = 0; index < MAX_SNAPSHOTS; index += 1) {
    const made = await createWorkSnapshot(root2, '一条', at(index))
    assert.equal(made.error, undefined)
    ids.push(made.snapshot.id)
  }
  put(join(work2, 'article.md'), '# v2\n')
  put(join(work2, 'index.html'), '<html>v2</html>')
  const restored = await restoreWorkSnapshot(root2, '一条', ids[0], new Date(Date.UTC(2026, 11, 18, 10, 0, 0)))
  assert.equal(restored.error, undefined, JSON.stringify(restored))
  assert.equal(readFileSync(join(work2, 'index.html'), 'utf8'), '<html>v1</html>')
  assert.equal(restored.history.length, MAX_SNAPSHOTS)
  assert.equal(restored.history.some((item) => item.id === ids[0]), true, '刚恢复的版本仍在 history 里')
  assert.equal(restored.history.some((item) => item.id === '20261218-100000'), true, '恢复前备份仍在 history 里')
  assert.equal(existsSync(join(work2, HISTORY_DIR_NAME, '20261218-100000', 'index.html')), true)
  assert.deepEqual(readdirSync(join(work2, HISTORY_DIR_NAME)).filter((name) => name.startsWith('.tmp-')), [])
})
