/**
 * 副本里的「本地产物」判定：写清单（scripts/sync-assets.mjs）、校验清单
 * （scripts/check-package.cjs）与测试（test/plugin.test.mjs）必须共用这一份。
 *
 * 为什么需要：这些文件是本地环境的副产物，不属于 skill 内容——
 *   - `__pycache__/` 与 `*.pyc`：本地按模块加载 `assets/.../scripts/tts.py`（或任何
 *     `python3 -c "import ..."`）之后就会生成；
 *   - `.DS_Store` / `._*`：macOS Finder 浏览目录、复制到 U 盘时生成。
 *
 * 以前「写清单」把它们算进去、而干净检出里没有 → 别人一拉就 `missing .DS_Store`；
 * 反过来「写清单」忽略它们、校验却不忽略 → 本机一有这些文件就 `unlisted`。
 * 两边必须用同一口径，且写清单前把它们清掉，保证「磁盘 == 清单」在干净检出下成立，
 * 也保证 npm pack 不会把这些文件打进包。
 */
'use strict'

/** 整个目录都属于本地产物（出现在路径任意层级都算）。 */
const IGNORED_DIRS = new Set(['__pycache__'])

/** 文件级本地产物：`.DS_Store`、macOS 资源分叉 `._*`、Python 字节码。 */
const IGNORED_FILE = /^(?:\.DS_Store|\._[^/]+|[^/]*\.pyc)$/u

/**
 * 判断一个相对路径（正斜杠或反斜杠都行）是不是本地产物。
 * @param {string} relativePath 相对副本根目录的路径
 * @returns {boolean}
 */
function isLocalArtifact(relativePath) {
  const normalized = String(relativePath ?? '').replace(/\\/gu, '/')
  if (normalized === '') return false
  const parts = normalized.split('/')
  if (parts.some((part) => IGNORED_DIRS.has(part))) return true
  const name = parts[parts.length - 1] ?? ''
  return IGNORED_FILE.test(name)
}

module.exports = { isLocalArtifact, IGNORED_DIRS, IGNORED_FILE }
