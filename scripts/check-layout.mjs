#!/usr/bin/env node
/**
 * 仓库级自检：artifacts/ 产物约定与 .gitignore 规则（只读、零依赖）。
 *
 * 用法：node scripts/check-layout.mjs
 *
 * 不放进某个插件：这是整个 monorepo 的目录约定，不属于任何一个可独立安装的插件。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function git(args) {
  const run = spawnSync('git', args, { cwd: ROOT, encoding: 'utf8' })
  if (run.error) throw run.error
  return run
}

/** 按 git 自己的规则判断（含否定规则）；不存在的路径也能查（--no-index）。 */
function isIgnored(path) {
  const run = git(['check-ignore', '-q', '--no-index', path])
  if (run.status === 0) return true
  if (run.status === 1) return false
  throw new Error(`git check-ignore 失败（${path}）：${(run.stderr ?? '').trim()}`)
}

try {
  const problems = []
  const check = (label, ok, detail = '') => {
    if (!ok) problems.push(detail === '' ? label : `${label} — ${detail}`)
  }

  // 1) 说明文件、目录骨架与根级脚本必须能入库
  const trackable = [
    'artifacts/README.md',
    'scripts/check-layout.mjs',
    // 插件自带的 assets/ 不能被根目录的兜底忽略规则误伤
    'dsh-multichannel-story/assets/multichannel-story/SKILL.md',
    // 环境变量只放行根目录的示例文件
    '.env.example',
  ]
  for (const path of trackable) {
    check(`应可入库却被忽略：${path}`, !isIgnored(path))
  }

  const artifactsDir = join(ROOT, 'artifacts')
  const artifactDirs = readdirSync(artifactsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
  for (const name of artifactDirs) {
    const keep = `artifacts/${name}/.gitkeep`
    check(`产物目录缺少 .gitkeep：${keep}`, existsSync(join(ROOT, keep)))
    check(`.gitkeep 被忽略：${keep}`, !isIgnored(keep))
  }

  // 2) artifacts/ 里的实际产物（含隐藏目录）与工具默认落盘位置必须被忽略
  const ignored = [
    'artifacts/dsh-stock-images/assets/figs/photo.jpg',
    'artifacts/dsh-stock-images/minimax-m4/ATTRIBUTION.md',
    'artifacts/dsh-multichannel-story/2026-01-01-标题/index.html',
    'artifacts/dsh-multichannel-story/.trash/2026-01-01-标题/index.html',
    'artifacts/dsh-image-gen/out.png',
    'artifacts/dsh-stock-images/.env.example',
    'assets/figs/photo.jpg',
    'stock-images/photo.jpg',
    'dsh-image-gen/out.png',
    'dsh-stock-images/stock-images/photo.jpg',
    'dsh-multichannel-story/dsh-image-gen/out.png',
    'dsh-multichannel-story/assets/.multichannel-story.sync-tmp/x',
    'dsh-multichannel-story/assets/.multichannel-story.previous/x',
    'dsh-stock-images/node_modules/pkg/index.js',
    'dsh-stock-images/coverage/lcov.info',
    'dsh-stock-images/.cache/x',
    'dsh-stock-images/pkg.tgz',
    'dsh-multichannel-story/x.tmp',
    'dsh-stock-images/.env',
  ]
  for (const path of ignored) {
    check(`应被忽略却可以入库：${path}`, isIgnored(path))
  }

  // 3) 已跟踪文件不被忽略规则命中（规则误伤的信号）
  const tracked = git(['ls-files', '-ci', '--exclude-standard'])
  check(
    'git ls-files -ci --exclude-standard 执行失败',
    tracked.status === 0,
    (tracked.stderr ?? '').trim(),
  )
  const struck = (tracked.stdout ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
  check('已跟踪文件被忽略规则命中', struck.length === 0, struck.join(', '))

  if (problems.length === 0) {
    console.log(
      `ok — 仓库布局与 .gitignore 约定检查通过（${trackable.length} 条可入库、${ignored.length} 条应忽略、${artifactDirs.length} 个产物目录骨架）`,
    )
    process.exit(0)
  }
  console.error(`FAIL — ${problems.length} 项不通过：`)
  for (const problem of problems) console.error(`  - ${problem}`)
  process.exit(1)
} catch (error) {
  console.error(`FAIL — ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
}
