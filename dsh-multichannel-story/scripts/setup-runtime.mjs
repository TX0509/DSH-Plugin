/**
 * 安装插件根目录的运行时依赖（playwright / puppeteer-core / subset-font）。
 *
 * 不直接在 package.json 的 scripts 里写 `npm install ...`：npm 11 跑脚本时会把
 * ~/.npmrc 里的 allow-scripts 以 npm_config_allow_scripts 传给子进程，子进程里
 * 再做项目级安装会被当成命令行策略，直接报 EALLOWSCRIPTS。这里先剥掉这个环境
 * 变量，再交给 npm 按 .npmrc 正常解析，其他环境变量原样保留。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const INSTALL_ARGS = ['install', '--omit=dev', '--ignore-scripts', '--no-package-lock']

/** 去掉 npm lifecycle 传下来的 allow-scripts 环境变量，避免 EALLOWSCRIPTS。 */
export function buildInstallEnv(source = process.env) {
  const env = { ...source }
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === 'npm_config_allow_scripts') delete env[key]
  }
  return env
}

/** 路径归一化：解析符号链接/junction（插件可能通过链接装进 profile），Windows 忽略大小写。 */
function canonicalPath(value, realpath) {
  let full = resolve(value)
  try {
    full = realpath(full)
  } catch {
    // 路径不存在等情况保留 resolve 结果，不因归一化失败而误判
  }
  return full
}

/** 当前模块是不是被直接执行（兼容通过符号链接/junction 路径启动）。 */
export function isMainEntry(argv1, modulePath, { platform = process.platform, realpath = realpathSync } = {}) {
  if (typeof argv1 !== 'string' || argv1 === '') return false
  if (typeof modulePath !== 'string' || modulePath === '') return false
  const normalize = (value) => {
    const full = canonicalPath(value, realpath)
    return platform === 'win32' ? full.toLowerCase() : full
  }
  return normalize(argv1) === normalize(modulePath)
}

/**
 * 选择启动 npm 的方式：只通过 `npm run setup-runtime` 调用，并复用同一个 npm-cli.js，
 * 不经过 shell，也不回退到 PATH 里的 `npm`（Windows 下那样必须开 shell）。
 */
export function npmInvocation(env = process.env) {
  const npmCli = env.npm_execpath
  if (typeof npmCli !== 'string' || npmCli === '' || !existsSync(npmCli)) {
    throw Object.assign(
      new Error('找不到 npm CLI（缺少 npm_execpath）；请在插件根目录用 npm run setup-runtime 运行'),
      { code: 'NO_NPM_EXECPATH' },
    )
  }
  return { command: process.execPath, args: [npmCli, ...INSTALL_ARGS] }
}

if (isMainEntry(process.argv[1], fileURLToPath(import.meta.url))) {
  let invocation
  try {
    invocation = npmInvocation()
  } catch (error) {
    console.error(`setup-runtime: ${error.message}`)
    process.exitCode = 1
  }
  if (invocation !== undefined) {
    const result = spawnSync(invocation.command, invocation.args, {
      cwd: fileURLToPath(new URL('..', import.meta.url)),
      env: buildInstallEnv(),
      stdio: 'inherit',
    })
    if (result.error !== undefined) {
      console.error(`setup-runtime: ${result.error.message}`)
      process.exitCode = 1
    } else {
      process.exitCode = result.status ?? 1
    }
  }
}
