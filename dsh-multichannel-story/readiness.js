/**
 * dsh-multichannel-story — 开跑前的环境就绪度（Host 半区，零依赖）。
 *
 * 技能在会话里本来就会跑 `mcs preflight`；这里把它提前搬到工作台，让「开始」之前
 * 就能看到当前档位缺什么，而不是点完开始、开了新会话才发现。
 *
 * 只读、只在本机：执行随包的 `mcs.mjs preflight … --json`，参数全来自固定白名单
 * （档位 → 三个固定开关组合），不接受用户传入任何命令、参数或路径。结果按档位
 * 在进程内缓存 30 秒，面板上的「重新检查」传 force 绕过缓存。
 */

import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { runCommand } from './voice.js'

/** 工作台的三个产物档位（与 client.js 的 PRESETS id 一致）。 */
export const READINESS_PRESETS = ['deck', 'video', 'page']

/** 档位 → preflight 开关。只查这一档真要用的依赖。 */
const PRESET_FLAGS = {
  deck: ['--page', '--cards'],
  video: ['--page', '--cards', '--video'],
  page: ['--page'],
}

/** 自检超时：本机命令，正常 1 秒内；别让一个坏掉的 Python 探测把面板拖住。 */
const PREFLIGHT_TIMEOUT_MS = 20_000

/** 随包脚本的绝对路径；测试可注入自己的 runner，不走这里。 */
export function defaultReadinessScript() {
  return fileURLToPath(new URL('./assets/multichannel-story/scripts/mcs.mjs', import.meta.url))
}

/**
 * 把 preflight 的 `--json` 输出收敛成界面能信的形状。
 * 认不出就返回 null（调用方报「自检没跑起来」），不编一份「全绿」。
 * @param {string} stdout
 */
export function parseReadiness(stdout) {
  let data
  try {
    data = JSON.parse(stdout)
  } catch {
    return null
  }
  if (data === null || typeof data !== 'object' || !Array.isArray(data.items)) return null
  const items = []
  for (const raw of data.items) {
    if (raw === null || typeof raw !== 'object') continue
    if (typeof raw.label !== 'string' || raw.label === '') continue
    const status = raw.status === 'ok' || raw.status === 'missing' || raw.status === 'info' ? raw.status : 'info'
    items.push({
      section: typeof raw.section === 'string' ? raw.section : '',
      status,
      label: raw.label,
      detail: typeof raw.detail === 'string' ? raw.detail.slice(0, 600) : '',
    })
  }
  // 没读到任何条目不算就绪（宁可报失败，也不显示「0 项缺失」的假绿）。
  if (items.length === 0) return null
  const missing = items.filter((item) => item.status === 'missing').length
  return { ok: items.filter((item) => item.status === 'ok').length, missing, ready: missing === 0, items }
}

/**
 * 用本机 Node 跑随包的 mcs.mjs。Electron 主进程里 process.execPath 是外壳可执行文件，
 * 需要 ELECTRON_RUN_AS_NODE=1 才会按 Node 运行；普通 Node 运行时不需要这个变量。
 */
function defaultRun({ flags, onChild }) {
  const node = process.execPath
  const spawnImpl = (command, args, options) => {
    const child = spawn(command, args, {
      ...options,
      env: {
        ...process.env,
        ...(process.versions.electron === undefined ? {} : { ELECTRON_RUN_AS_NODE: '1' }),
      },
    })
    if (typeof onChild === 'function') onChild(child)
    return child
  }
  return runCommand(spawnImpl, node, [defaultReadinessScript(), 'preflight', ...flags, '--json'], PREFLIGHT_TIMEOUT_MS)
}

/**
 * @param {object} [options]
 * @param {(input: { preset: string, flags: string[] }) => Promise<{ stdout?: string, code?: number, timedOut?: boolean, missing?: boolean }>} [options.run]
 * @param {() => number} [options.now] 时钟（单测注入）
 * @param {number} [options.ttlMs] 缓存多久
 */
export function createReadinessService({ run, now = () => Date.now(), ttlMs = 30_000 } = {}) {
  /** preset → { expires, result } */
  const cache = new Map()
  /** preset → Promise：同一档位并发的「重新检查」只跑一次 */
  const pending = new Map()
  /** 在途自检子进程：停用 / 卸载插件时一起收掉。 */
  const active = new Set()
  let disposed = false

  const track = (child) => {
    if (child === null || typeof child !== 'object') return
    if (disposed) {
      try {
        child.kill?.('SIGKILL')
      } catch {
        // 已经退出
      }
      return
    }
    active.add(child)
    try {
      child.once?.('close', () => active.delete(child))
    } catch {
      // 没有事件接口的测试桩不影响
    }
  }
  const runner = typeof run === 'function'
    ? (input) => run({ ...input, onChild: track })
    : (input) => defaultRun({ ...input, onChild: track })

  const check = ({ preset = 'deck', force = false } = {}) => {
    if (disposed) return Promise.reject(Object.assign(new Error('disposed'), { code: 'disposed' }))
    if (!Object.prototype.hasOwnProperty.call(PRESET_FLAGS, preset)) {
      return Promise.reject(Object.assign(new Error('bad-preset'), { code: 'bad-preset' }))
    }
    const previous = cache.get(preset)
    const at = now()
    if (!force && previous !== undefined && previous.expires > at) {
      return Promise.resolve({ ...previous.result, cached: true })
    }
    // 用户点「重新检查」（force）说明不再相信上一份结果：先作废缓存，
    // 这样这次失败后下一次普通检查也会真的重试，而不是继续把旧的绿结果端回来。
    if (force) cache.delete(preset)
    const prior = pending.get(preset)
    if (prior !== undefined && !force) return prior
    // 强制重检遇到旧检查还在跑：排在它后面重新跑一次，不能把旧结果原样端回来。
    // 没了缓存，普通请求在这期间会等新的这次结果。
    const wait = prior === undefined ? Promise.resolve() : prior.catch(() => {})
    const promise = wait
      .then(() => {
        if (disposed) throw Object.assign(new Error('disposed'), { code: 'disposed' })
        return runner({ preset, flags: [...PRESET_FLAGS[preset]] })
      })
      .then((out) => {
        if (out?.timedOut === true) throw Object.assign(new Error('timeout'), { code: 'timeout' })
        if (out?.missing === true) throw Object.assign(new Error('preflight-failed'), { code: 'preflight-failed' })
        const parsed = typeof out?.stdout === 'string' ? parseReadiness(out.stdout) : null
        if (parsed === null) throw Object.assign(new Error('preflight-failed'), { code: 'preflight-failed' })
        const result = { ...parsed, preset, checkedAt: new Date(now()).toISOString() }
        cache.set(preset, { expires: now() + ttlMs, result })
        return { ...result, cached: false }
      })
      .finally(() => {
        if (pending.get(preset) === promise) pending.delete(preset)
      })
    pending.set(preset, promise)
    return promise
  }

  /** 停用 / 卸载时杀掉在途自检；之后不再接受新的检查。 */
  const dispose = () => {
    if (disposed) return
    disposed = true
    for (const child of active) {
      try {
        child.kill?.('SIGKILL')
      } catch {
        // 子进程可能已退出
      }
    }
    active.clear()
  }

  return { check, dispose }
}
