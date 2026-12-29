/**
 * scripts/setup-runtime.mjs：runtime 安装器的入口判定、环境清理与真实子进程调用。
 * 重点盯住 npm 11 lifecycle 泄漏 allow-scripts 环境变量导致 EALLOWSCRIPTS 的修复，
 * 以及插件通过符号链接/junction 安装时入口脚本仍能被识别。
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { buildInstallEnv, isMainEntry, npmInvocation } from '../scripts/setup-runtime.mjs'

const PLUGIN_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SCRIPT = join(PLUGIN_DIR, 'scripts', 'setup-runtime.mjs')
const INSTALL_ARGS = ['install', '--omit=dev', '--ignore-scripts', '--no-package-lock']
const samePath = (a, b) => {
  const left = realpathSync(resolve(a))
  const right = realpathSync(resolve(b))
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right
}

/** 写一个假 npm-cli.js：记录收到的参数/环境，并按 MCS_FAKE_EXIT_CODE 退出。 */
function fakeNpm(t) {
  const dir = mkdtempSync(join(tmpdir(), 'mcs-setup-runtime-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const cli = join(dir, 'npm-cli.js')
  writeFileSync(cli, [
    'process.stdout.write(JSON.stringify({',
    '  argv: process.argv.slice(2),',
    '  allowScripts: process.env.npm_config_allow_scripts ?? null,',
    '  cwd: process.cwd(),',
    '}))',
    'process.exitCode = Number(process.env.MCS_FAKE_EXIT_CODE ?? 0)',
    '',
  ].join('\n'), 'utf8')
  return { dir, cli }
}

function runSetup(script, env) {
  const result = spawnSync(process.execPath, [script], {
    cwd: PLUGIN_DIR,
    env: env,
    encoding: 'utf8',
    windowsHide: true,
  })
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
}

test('buildInstallEnv 去掉 lifecycle 传下来的 allow-scripts（不区分大小写）', () => {
  const env = buildInstallEnv({
    Path: 'x',
    npm_config_allow_scripts: 'koffi,fs-ext',
    NPM_CONFIG_ALLOW_SCRIPTS: 'koffi',
    npm_config_ignore_scripts: 'false',
  })
  assert.deepEqual(env, { Path: 'x', npm_config_ignore_scripts: 'false' })
})

test('buildInstallEnv 不修改传入对象', () => {
  const source = { npm_config_allow_scripts: 'koffi' }
  buildInstallEnv(source)
  assert.deepEqual(source, { npm_config_allow_scripts: 'koffi' })
})

test('isMainEntry 通过真实路径识别经符号链接/junction 启动的入口', () => {
  const real = resolve('/repo/dsh-multichannel-story/scripts/setup-runtime.mjs')
  const link = resolve('/profile/node_modules/dsh-multichannel-story/scripts/setup-runtime.mjs')
  const realpath = (value) => (value === link ? real : value)
  assert.equal(isMainEntry(link, real, { platform: 'linux', realpath }), true)
  assert.equal(isMainEntry(real, real, { platform: 'linux', realpath }), true)
  assert.equal(isMainEntry(resolve('/other/scripts/setup-runtime.mjs'), real, { platform: 'linux', realpath }), false)
  assert.equal(isMainEntry(undefined, real), false)
})

test('isMainEntry 在 Windows 上忽略大小写差异', () => {
  const real = 'D:\\Repo\\dsh-multichannel-story\\scripts\\setup-runtime.mjs'
  const invoked = 'd:\\repo\\DSH-MULTICHANNEL-STORY\\scripts\\setup-runtime.mjs'
  assert.equal(isMainEntry(invoked, real, { platform: 'win32', realpath: (value) => value }), true)
})

test('npmInvocation 复用 npm_execpath 且不启用 shell', () => {
  const invocation = npmInvocation({ npm_execpath: SCRIPT })
  assert.equal(invocation.command, process.execPath)
  assert.deepEqual(invocation.args, [SCRIPT, ...INSTALL_ARGS])
  assert.equal('shell' in invocation, false)
})

test('npmInvocation 缺少 npm_execpath 时给出明确错误而不是回退 shell', () => {
  assert.throws(
    () => npmInvocation({}),
    (error) => error.code === 'NO_NPM_EXECPATH' && /npm run setup-runtime/u.test(error.message),
  )
  assert.throws(() => npmInvocation({ npm_execpath: join(tmpdir(), 'missing-npm-cli.js') }), { code: 'NO_NPM_EXECPATH' })
})

test('入口脚本真实调用 npm-cli：剥离 allow-scripts、透传参数并使用插件根目录', (t) => {
  const { cli } = fakeNpm(t)
  const result = runSetup(SCRIPT, {
    ...process.env,
    npm_execpath: cli,
    npm_config_allow_scripts: 'koffi,fs-ext',
  })
  assert.equal(result.status, 0, result.stderr)
  const payload = JSON.parse(result.stdout)
  assert.deepEqual(payload.argv, INSTALL_ARGS)
  assert.equal(payload.allowScripts, null)
  assert.ok(samePath(payload.cwd, PLUGIN_DIR), `cwd 应为插件根目录：${payload.cwd}`)
})

test('入口脚本透传 npm 的非零退出码', (t) => {
  const { cli } = fakeNpm(t)
  const result = runSetup(SCRIPT, { ...process.env, npm_execpath: cli, MCS_FAKE_EXIT_CODE: '7' })
  assert.equal(result.status, 7)
})

test('经链接目录启动入口脚本时仍然执行安装', (t) => {
  const { dir, cli } = fakeNpm(t)
  const linkDir = join(dir, 'linked-plugin')
  try {
    symlinkSync(PLUGIN_DIR, linkDir, process.platform === 'win32' ? 'junction' : 'dir')
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOTSUP'].includes(error?.code)) {
      t.skip('这个平台/权限不允许建目录链接')
      return
    }
    throw error
  }
  const result = runSetup(join(linkDir, 'scripts', 'setup-runtime.mjs'), { ...process.env, npm_execpath: cli })
  assert.equal(result.status, 0, result.stderr)
  const payload = JSON.parse(result.stdout)
  assert.deepEqual(payload.argv, INSTALL_ARGS)
  assert.equal(payload.allowScripts, null)
})
