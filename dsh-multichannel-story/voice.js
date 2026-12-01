/**
 * dsh-multichannel-story — 音色试听（Host 半区，零 npm 依赖）。
 *
 * 工作台的「旁白音色」是一排胶囊，光看名字判断不了声音差别，所以这里给每个音色生成一小段
 * 试听样本。三条硬约定：
 *
 * 1. **必须是成片同一个声音**：用 edge-tts 的同一套 voice id、同一组 rate/pitch（见
 *    assets/multichannel-story/references/voice.md）。系统语音、或者随便合成一段近似音，
 *    只会让人按错误的声音做决定，不如不做。
 * 2. **不在客户端出网**：浏览器的 `speechSynthesis` 拿不到 edge-tts 的声音；直接在页面里
 *    连 TTS 端点会绕开宿主的准入与缓存。所以由 Host 代取、落盘缓存、按需返回 mp3。
 * 3. **缺依赖要说清楚，不假装可用**：需要本机 python + `edge_tts` 模块（技能本来就要求）。
 *    没装时 `capability()` 如实返回原因，界面据此提示，而不是画一个点了没反应的按钮。
 *
 * 出网边界：只有「用户点了试听」才会触发一次 edge-tts 合成（目标是微软的 TTS 端点，由
 * `edge_tts` 库决定），每个音色只生成一次、之后读磁盘缓存；失败不重试、不排队重试。
 *
 * 写在磁盘上的东西只有 `<DSH_HOME>/multichannel-story/voice-samples/<voice>.mp3`。
 *
 * 为什么直接 `node:child_process` 而不是宿主的 `ctx.subprocess` 服务：试听是可降级能力，
 * 把 `subprocess` 写进 inject 会让插件在缺这个服务的宿主上整体不激活（连技能都不注册）。
 * 这里用 spawn(cmd, args) 调本机 python，命令与参数全是本模块常量 + 白名单值，不经 shell；
 * python 候选顺序与技能脚本（mcs.mjs）一致，多 python 时可用 DSH_PYTHON 指定。
 */

import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'

/**
 * 试听样本清单：id 必须与 `client.js` 的 `VOICES` 完全一致（`test/voice.test.mjs` 会比对，
 * 两边漂移就会有人按一个听不到的 id 去试听）。pitch 抄 voice.md 的口径：
 * 男声 −1Hz 去电子感，女声 / 方言用 +0Hz（不要照搬男声那个）。
 */
export const VOICE_SAMPLES = [
  { id: 'zh-CN-YunjianNeural', pitch: '-1Hz' },
  { id: 'zh-CN-YunyangNeural', pitch: '-1Hz' },
  { id: 'zh-CN-YunxiNeural', pitch: '-1Hz' },
  { id: 'zh-CN-YunxiaNeural', pitch: '-1Hz' },
  { id: 'zh-CN-XiaoxiaoNeural', pitch: '+0Hz' },
  { id: 'zh-CN-XiaoyiNeural', pitch: '+0Hz' },
  { id: 'zh-CN-liaoning-XiaobeiNeural', pitch: '+0Hz' },
  { id: 'zh-CN-shaanxi-XiaoniNeural', pitch: '+0Hz' },
]

/**
 * 试听台词：短、带中文语气，能在 3 秒左右听出音色与节奏差别。
 * 刻意写成一句能用上的口播（而不是念字母表），方便判断「这个声音配我的内容合不合适」。
 */
export const SAMPLE_TEXT = '这段旁白会用在成片里，先听听声音合不合适。'

/** 与 voice.md 的口播语速一致：+8%，别让人在试听里听到一个成片不会出现节奏。 */
export const SAMPLE_RATE = '+8%'

/** 试听目录名（放在 `$DSH_HOME` 下的插件配置目录里，与 config.json 同级）。 */
export const SAMPLE_DIR_NAME = 'voice-samples'

/** 生成一次试听的超时：edge-tts 正常 1–3 秒，超过这个就当网络/依赖有问题。 */
export const SAMPLE_TIMEOUT_MS = 20_000

/** 小于这个字节数的文件当失败（edge-tts 偶发返回空音频，别把空文件缓存下来）。 */
const MIN_SAMPLE_BYTES = 2_000

/** 依赖探测缓存：装好依赖后不必重启进程，正例缓存久一点、负例短一点。 */
const CAPABILITY_TTL_MS = 10 * 60 * 1000
const CAPABILITY_NEGATIVE_TTL_MS = 30 * 1000

/** 统一的错误形状：界面只认 code，不透传上游细节与绝对路径。 */
const failure = (code) => Object.assign(new Error(code), { code })

/**
 * 内联的生成脚本：只做「一句话 → mp3」，不碰技能里的混音链路。
 * 参数全部走 argv（不拼 shell 字符串）；voice/pitch/rate 都已在白名单里校验过。
 * 兼容 edge-tts 6.x 的 `save()` 与更老版本只有 `stream()` 的情况。
 */
const PY_SCRIPT = [
  'import asyncio, sys',
  'import edge_tts',
  '',
  'async def main():',
  '    text, voice, out, pitch, rate = sys.argv[1:6]',
  '    communicate = edge_tts.Communicate(text, voice, rate=rate, pitch=pitch)',
  "    if hasattr(communicate, 'save'):",
  '        await communicate.save(out)',
  '    else:',
  "        with open(out, 'wb') as handle:",
  '            async for chunk in communicate.stream():',
  "                if chunk.get('type') == 'audio':",
  "                    handle.write(chunk['data'])",
  '',
  'asyncio.run(main())',
].join('\n')

/**
 * 光靠 PATH 找 python 不够：DSH Desktop 由 Finder 启动时继承的是 launchd 的精简 PATH，
 * 往往找不到用户自己装在 `~/.local/opt/`、Homebrew 前缀里的 python——用户「明明装了 edge-tts」
 * 却看到「这台机器还不能试听」。所以 PATH 候选之后再补几个常见的绝对位置（存在才加）。
 */
function discoveredPythons(home) {
  const found = []
  const push = (candidate) => {
    try {
      if (statSync(candidate).isFile()) found.push(candidate)
    } catch {
      // 不存在就跳过
    }
  }
  push('/opt/homebrew/bin/python3')
  push('/usr/local/bin/python3')
  push(join(home, '.local/bin/python3'))
  try {
    for (const name of readdirSync(join(home, '.local', 'opt')).sort()) {
      push(join(home, '.local', 'opt', name, 'bin', 'python3'))
    }
  } catch {
    // 没有 ~/.local/opt 就算了
  }
  return found
}

/**
 * 探测 python 时按顺序试：显式环境变量优先，然后各平台的常规名字，最后是常见的绝对路径。
 * @param {Record<string, string | undefined>} [env]
 * @param {string} [platform]
 * @param {string} [home] 家目录（单测注入）
 */
export function pythonCandidates(env = process.env, platform = process.platform, home = homedir()) {
  const configured = typeof env.DSH_PYTHON === 'string' ? env.DSH_PYTHON.trim() : ''
  const list = []
  if (configured !== '') list.push([configured, []])
  if (platform === 'win32') {
    list.push(['py', ['-3']], ['python', []], ['python3', []])
  } else {
    list.push(['python3', []], ['python', []])
    for (const absolute of discoveredPythons(home)) {
      if (!list.some(([command]) => command === absolute)) list.push([absolute, []])
    }
  }
  return list
}

/** 试听样本的缓存目录：与 config.json 同一个插件目录，卸载后可整目录删除。 */
export function defaultSampleDir(dshHome = process.env.DSH_HOME, home = homedir()) {
  const configured = typeof dshHome === 'string' && dshHome.trim() !== '' ? dshHome.trim() : join(home, '.dsh')
  return join(configured, 'multichannel-story', SAMPLE_DIR_NAME)
}

/**
 * 跑一个子进程并收住输出。只给「探测」与「生成」用，命令与参数都是本模块写死的。
 * 不通过 shell：`spawn(cmd, args)`，参数里有空格、引号都不会被解释。
 * @returns {Promise<{code: number, stdout: string, stderr: string, timedOut?: boolean, missing?: boolean}>}
 */
export function runCommand(spawnImpl, command, args, timeoutMs) {
  return new Promise((resolve) => {
    let child
    try {
      child = spawnImpl(command, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    } catch {
      // spawn 同步抛错：按「这个命令不可用」处理（调用方会换下一个候选）。
      resolve({ code: -1, stdout: '', stderr: '', missing: true })
      return
    }
    let settled = false
    let stdout = ''
    let stderr = ''
    const finish = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {
        // 进程可能已经退出
      }
      finish({ code: -1, stdout, stderr, timedOut: true })
    }, timeoutMs)
    // 输出只留前 64 KiB：够判断错误类型，又不至于被异常输出撑爆内存。
    const collect = (target, chunk) => (target.length < 64 * 1024 ? target + chunk : target)
    child.stdout?.on?.('data', (chunk) => {
      stdout = collect(stdout, String(chunk))
    })
    child.stderr?.on?.('data', (chunk) => {
      stderr = collect(stderr, String(chunk))
    })
    child.on?.('error', (error) => {
      // 只有 ENOENT 才是「没有这个命令」；EACCES / EMFILE / 沙箱拦截是「命令在但起不来」，
      // 两者都报 no-python 会让用户去装一个已经装好的 python。
      const missing = error?.code === 'ENOENT'
      finish({ code: -1, stdout, stderr, missing, failed: !missing })
    })
    child.on?.('close', (code) => finish({ code: typeof code === 'number' ? code : -1, stdout, stderr }))
  })
}

/**
 * 音色试听服务：探测依赖、按需生成、磁盘缓存、同一音色并发只生成一次。
 *
 * @param {object} [options]
 * @param {Function} [options.spawnImpl] 子进程实现（单测注入假实现）
 * @param {string} [options.cacheDir] 缓存目录（默认 `<DSH_HOME>/multichannel-story/voice-samples`）
 * @param {Array<[string, string[]]>} [options.candidates] python 候选（默认按平台推）
 * @param {number} [options.timeoutMs] 单次超时
 * @param {() => number} [options.now] 时钟（单测注入）
 */
export function createVoiceService({
  spawnImpl = spawn,
  cacheDir = defaultSampleDir(),
  candidates = pythonCandidates(),
  timeoutMs = SAMPLE_TIMEOUT_MS,
  now = () => Date.now(),
} = {}) {
  /** id → { file, bytes }；只记真正落盘成功的。 */
  const ready = new Map()
  /** id → Promise，同一音色并发试听只跑一次 python。 */
  const inflight = new Map()
  /** 依赖探测结果（带 TTL）：装好 edge-tts 之后不用重启 DSH。 */
  let capabilityCache = null
  /** 正在跑的子进程：插件停用/升级时一起收掉，别留一个最长 20 秒的后台 python。 */
  const children = new Set()
  const spawnTracked = (command, args, options) => {
    const child = spawnImpl(command, args, options)
    try {
      children.add(child)
      const forget = () => children.delete(child)
      child.on?.('close', forget)
      child.on?.('error', forget)
    } catch {
      // 拿不到事件接口也不影响生成本身
    }
    return child
  }

  const sampleFile = (id) => join(cacheDir, `${id}.mp3`)

  /** 磁盘上已有的合格样本直接用（跨进程、跨次启动都有效）。 */
  const cached = (id) => {
    const hit = ready.get(id)
    if (hit !== undefined) {
      // 内存里记过的文件也可能被用户删掉（README 就教了怎么删缓存）。命中也要 stat 一次：
      // 否则 sample() 会一直返回一个已经不存在的路径，路由回 404，直到进程重启才恢复。
      try {
        const stats = statSync(hit.file)
        if (stats.isFile() && stats.size >= MIN_SAMPLE_BYTES) return hit
      } catch {
        // 掉到下面重新生成
      }
      ready.delete(id)
      return null
    }
    try {
      const stats = statSync(sampleFile(id))
      if (stats.isFile() && stats.size >= MIN_SAMPLE_BYTES) {
        const value = { file: sampleFile(id), bytes: stats.size }
        ready.set(id, value)
        return value
      }
    } catch {
      // 没缓存：往下生成
    }
    return null
  }

  /**
   * 探测「本机能不能合成试听」。
   * 逐个候选跑 `python -c "import edge_tts"`：有 python 但不是这个候选有 edge_tts 时继续试下一个
   * （用户可能装了多个 python，只有其中一个 pip 过）。
   * @returns {Promise<{available: boolean, reason?: 'no-python' | 'no-edge-tts'}>}
   */
  const probe = async () => {
    if (capabilityCache !== null) {
      const ttl = capabilityCache.value.available ? CAPABILITY_TTL_MS : CAPABILITY_NEGATIVE_TTL_MS
      if (now() - capabilityCache.at < ttl) return capabilityCache.value
    }
    let sawPython = false
    let unusable = false
    let value = { available: false, reason: 'no-python' }
    for (const [command, prefix] of candidates) {
      const result = await runCommand(
        spawnTracked,
        command,
        [...prefix, '-c', 'import edge_tts'],
        8_000,
      )
      if (result.missing) continue
      sawPython = true
      if (result.code === 0) {
        value = { available: true }
        break
      }
      // 进程根本起不来（权限 / 沙箱 / 资源不足）与「python 在但没装 edge-tts」要分开，
      // 否则会让用户去装一个已经装好的依赖。
      if (result.failed === true) unusable = true
      value = { available: false, reason: unusable ? 'python-failed' : 'no-edge-tts' }
    }
    if (!sawPython) value = { available: false, reason: 'no-python' }
    capabilityCache = { at: now(), value }
    return value
  }

  /** 找到第一个「有 edge_tts」的 python；找不到时给可解释的原因。 */
  const findPython = async () => {
    let sawPython = false
    let unusable = false
    for (const [command, prefix] of candidates) {
      const result = await runCommand(spawnTracked, command, [...prefix, '-c', 'import edge_tts'], 8_000)
      if (result.missing) continue
      sawPython = true
      if (result.code === 0) return { command, prefix }
      if (result.failed === true) unusable = true
    }
    if (!sawPython) throw failure('no-python')
    throw failure(unusable ? 'python-failed' : 'no-edge-tts')
  }

  const generate = async (id) => {
    const spec = VOICE_SAMPLES.find((item) => item.id === id)
    if (spec === undefined) throw failure('bad-voice')
    const hit = cached(id)
    if (hit !== null) return hit

    const { command, prefix } = await findPython()
    try {
      mkdirSync(cacheDir, { recursive: true })
    } catch {
      throw failure('cache-failed')
    }
    // 先写临时文件再 rename：中途失败不会留下半个 mp3 被当成缓存。
    const tmp = `${sampleFile(id)}.${process.pid}-${Math.random().toString(36).slice(2, 8)}.part`
    const args = [...prefix, '-c', PY_SCRIPT, SAMPLE_TEXT, id, tmp, spec.pitch, SAMPLE_RATE]
    const result = await runCommand(spawnTracked, command, args, timeoutMs)
    const cleanup = () => {
      try {
        rmSync(tmp, { force: true })
      } catch {
        // 删不掉也不影响结论
      }
    }
    if (result.timedOut) {
      cleanup()
      throw failure('timeout')
    }
    if (result.code !== 0) {
      cleanup()
      // 探测通过还会失败：进程根本没起来（缺失 / 权限 / 沙箱）算依赖问题，
      // 其余（网络、上游限流）算上游失败。都不把 stderr 透给浏览器。
      throw failure(result.missing || result.failed === true ? 'python-failed' : 'tts-failed')
    }
    let stats = null
    try {
      stats = statSync(tmp)
    } catch {
      stats = null
    }
    if (stats === null || stats.size < MIN_SAMPLE_BYTES) {
      cleanup()
      throw failure('tts-failed')
    }
    try {
      renameSync(tmp, sampleFile(id))
    } catch {
      cleanup()
      throw failure('cache-failed')
    }
    const value = { file: sampleFile(id), bytes: stats.size }
    ready.set(id, value)
    return value
  }

  return {
    /** 本机能否试听（缓存 TTL，装好依赖后 30 秒内即可用，不必重启）。 */
    capability: probe,
    /**
     * 取一段试听 mp3：命中磁盘缓存直接回，否则合成一次。
     * @param {string} id 音色 id（必须在 VOICE_SAMPLES 里）
     */
    sample: async (id) => {
      const spec = VOICE_SAMPLES.find((item) => item.id === id)
      if (spec === undefined) throw failure('bad-voice')
      const hit = cached(id)
      if (hit !== null) return hit
      const pending = inflight.get(id)
      if (pending !== undefined) return pending
      const request = generate(id).finally(() => {
        inflight.delete(id)
      })
      inflight.set(id, request)
      return request
    },
    /**
     * 只看已有缓存、不触发生成。给 HEAD 用：预检 / 代理的 HEAD 不该白跑一次 TTS 外呼。
     * @param {string} id 音色 id
     * @returns {{ file: string, bytes: number } | null}
     */
    cachedSample: (id) => {
      if (!VOICE_SAMPLES.some((item) => item.id === id)) throw failure('bad-voice')
      return cached(id)
    },
    /**
     * 停用 / 卸载插件时调用：杀掉还在跑的 python，清掉内存缓存。
     * 磁盘上的样本不删（那是用户下次还要用的缓存；卸载清理由 install.mjs --uninstall 负责）。
     */
    dispose: () => {
      for (const child of children) {
        try {
          child.kill?.('SIGKILL')
        } catch {
          // 已经退出
        }
      }
      children.clear()
      ready.clear()
      inflight.clear()
      capabilityCache = null
    },
    /** 测试与排障用：清掉进程内缓存（不动磁盘）。 */
    reset: () => {
      ready.clear()
      inflight.clear()
      capabilityCache = null
    },
  }
}
