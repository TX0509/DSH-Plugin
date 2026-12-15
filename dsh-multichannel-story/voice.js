/**
 * dsh-multichannel-story — 音色试听（Host 半区，零 npm 依赖）。
 *
 * 工作台的「旁白音色」是一排胶囊，光看名字判断不了声音差别，所以这里给每个音色生成一小段
 * 试听样本。样本由 assets/multichannel-story/scripts/tts.py 的 `--synth-one` 生成——
 * 与成片走同一个脚本、同一套参数与同一份凭据（`<DSH_HOME>/multichannel-story/tts.json`），
 * 这样「试听听到的」就是「成片里的」。
 *
 * 引擎（provider）：
 *   edge    —— 微软 edge-tts，免费、无需 Key（默认，本机 python + edge_tts）
 *   doubao  —— 火山引擎豆包语音合成（V3 单向流式，X-Api-Key）
 *   minimax —— MiniMax 同步 TTS（Bearer）
 * 云端引擎的凭据只在 Host 侧读取文件/环境变量，**绝不发给浏览器**：客户端只拿到
 * 「这个引擎配没配」的布尔值和缺失原因。
 *
 * 三条硬约定：
 *
 * 1. **必须是成片同一个声音**：同一个引擎、同一套 voice id、同一组 rate/pitch（见
 *    assets/multichannel-story/references/voice.md）。系统语音、或者随便合成一段近似音，
 *    只会让人按错误的声音做决定，不如不做。
 * 2. **不在客户端出网**：浏览器的 `speechSynthesis` 拿不到这些声音；直接在页面里
 *    连 TTS 端点会绕开宿主的准入与缓存。所以由 Host 代取、落盘缓存、按需返回 mp3。
 * 3. **缺依赖要说清楚，不假装可用**：edge 需要本机 python + `edge_tts`；云端引擎需要
 *    tts.json 里的 Key。缺哪样 `capability()` 就回哪个 reason，界面据此提示，
 *    而不是画一个点了没反应的按钮。
 *
 * 出网边界：只有「用户点了试听」才会触发一次合成（edge 是微软端点、由 `edge_tts` 库决定；
 * 云端是你自己配的上游），每个音色只生成一次、之后读磁盘缓存；失败不重试、不排队重试。
 *
 * 写在磁盘上的东西只有 `<DSH_HOME>/multichannel-story/voice-samples/` 下的 mp3：
 * edge 是 `<voice>.mp3`，云端是 `<provider>--<voice>.mp3`（同名 id 跨引擎是不同声音）。
 *
 * 为什么直接 `node:child_process` 而不是宿主的 `ctx.subprocess` 服务：试听是可降级能力，
 * 把 `subprocess` 写进 inject 会让插件在缺这个服务的宿主上整体不激活（连技能都不注册）。
 * 这里用 spawn(cmd, args) 调本机 python，命令与参数全是本模块常量 + 白名单值，不经 shell；
 * python 候选顺序与技能脚本（mcs.mjs）一致，多 python 时可用 DSH_PYTHON 指定。
 */

import { chmodSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'

/** 支持的合成引擎：必须与 tts.py 的 PROVIDERS、client.js 的 ENGINES 一致（测试会比对）。 */
export const PROVIDERS = ['edge', 'doubao', 'minimax']

/** 默认引擎：没有配置任何 Key 的人也能出声。 */
export const DEFAULT_PROVIDER = 'edge'

/**
 * 云端引擎的试听清单（id 必须与 `client.js` 的 `VOICES` 一致，测试会比对）。
 * 这些 id 是各平台音色列表里的 voice_type / voice_id，换音色只改这一组或 client 的 VOICES。
 */
export const PROVIDER_VOICES = {
  doubao: ['zh_female_vv_uranus_bigtts', 'zh_female_xiaohe_uranus_bigtts', 'zh_female_tuanzi_uranus_bigtts'],
  minimax: ['male-qn-qingse', 'male-qn-jingying', 'female-shaonv', 'female-yujie', 'female-chengshu', 'Chinese (Mandarin)_Gentle_Senior'],
}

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

/** 云端引擎多给一点：要建连 + 首包，比 edge 慢，但仍远低于「上游挂了」。 */
export const CLOUD_SAMPLE_TIMEOUT_MS = 30_000

/** 试听脚本位置：与成片用的是同一个 tts.py（可被 DSH_MCS_TTS_SCRIPT 覆盖，测试用）。 */
export function ttsScriptPath(env = process.env) {
  const override = typeof env.DSH_MCS_TTS_SCRIPT === 'string' ? env.DSH_MCS_TTS_SCRIPT.trim() : ''
  if (override !== '') return override
  return fileURLToPath(new URL('./assets/multichannel-story/scripts/tts.py', import.meta.url))
}

/** 云端引擎里需要 −1Hz 的男声音色（与 voice.md 的口径一致；其余云端音色用 +0Hz）。 */
const CLOUD_MALE_VOICES = new Set(['male-qn-qingse', 'male-qn-jingying'])

/**
 * 试听样本文件名：edge 沿用老的 `<id>.mp3`（不让已有缓存白跑一遍），云端引擎按
 * `<provider>--<id>.mp3` 分家——同名 id 在不同引擎上指向不同声音，混在一个目录会互相覆盖。
 * id 里可能出现空格、括号、斜杠，落盘前统一成安全字符。
 */
export function sampleFileName(provider, id) {
  const safe = String(id).replace(/[^A-Za-z0-9._-]+/gu, '_').slice(0, 96)
  if (provider === 'edge') return `${safe}.mp3`
  return `${provider}--${safe}.mp3`
}

/** 这个 provider + id 是不是一个真实存在的音色（不存在的 id 直接 400，不往外发请求）。 */
export function isKnownVoice(provider, id) {
  if (provider === 'edge') return VOICE_SAMPLES.some((item) => item.id === id)
  const list = PROVIDER_VOICES[provider]
  return Array.isArray(list) && list.includes(id)
}

/** 小于这个字节数的文件当失败（edge-tts 偶发返回空音频，别把空文件缓存下来）。 */
const MIN_SAMPLE_BYTES = 2_000

/**
 * 能力探测的时间预算。`--probe` 正常只要 ~100ms，但 python 可能卡住（坏 wrapper、
 * 沙箱、极慢的家目录）。候选最多七八个，若每个都等满 8s，`?all=1` 会超过客户端的
 * 20s 超时，界面就永远看不到「引擎」一组。所以限单候选 2s、整轮 6s。
 */
const PROBE_PER_CANDIDATE_MS = 2_000
const PROBE_BUDGET_MS = 6_000

/** 依赖探测缓存：装好依赖后不必重启进程，正例缓存久一点、负例短一点。 */
const CAPABILITY_TTL_MS = 10 * 60 * 1000
const CAPABILITY_NEGATIVE_TTL_MS = 30 * 1000

/** 统一的错误形状：界面只认 code，不透传上游细节与绝对路径。 */
const failure = (code) => Object.assign(new Error(code), { code })

/**
 * 不再内联一段 edge-tts 脚本：样本改由 `tts.py --synth-one` 生成。
 * 这样「试听」和「成片」走同一条合成链路（同一套引擎参数、同一份凭据），
 * 也避免两处各写一份 provider 分支后慢慢漂移。
 * 参数全部走 argv（不拼 shell 字符串），voice/rate/pitch 都已在白名单里校验过。
 */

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

/** 凭据文件名：与 tts.py 读的是同一份 `<DSH_HOME>/multichannel-story/tts.json`。 */
export const TTS_CONFIG_FILE = 'tts.json'

/** 凭据文件路径（可用 DSH_TTS_CONFIG 覆盖，与 tts.py 的 tts_config_path() 一致）。 */
export function defaultTtsConfigPath(dshHome = process.env.DSH_HOME, home = homedir()) {
  const override = typeof process.env.DSH_TTS_CONFIG === 'string' ? process.env.DSH_TTS_CONFIG.trim() : ''
  if (override !== '') return override
  const configured = typeof dshHome === 'string' && dshHome.trim() !== '' ? dshHome.trim() : join(home, '.dsh')
  return join(configured, 'multichannel-story', TTS_CONFIG_FILE)
}

/** 只露尾号：界面要能认出「填的是哪一个 Key」，但绝不回显完整 Key。 */
export function maskSecret(secret) {
  const text = String(secret ?? '')
  if (text === '') return ''
  // 短 Key（手写进文件的历史值）露 4 位等于露一大半：8 位以内一律只给点。
  if (text.length <= 8) return '····'
  return `····${text.slice(-4)}`
}

const CREDENTIAL_LOOPBACK = /^[\x21-\x7E]+$/u
const CREDENTIAL_MIN_LENGTH = 8
// 上限只做防呆：云厂商的 Key 形态差异很大（MiniMax 有很长的 JWT），512 会误伤合法 Key。
const CREDENTIAL_MAX_LENGTH = 4096

/**
 * 读凭据文件并区分三种情况：
 *   { ok: true, exists: false, config: {} }   文件不存在（第一次配置）
 *   { ok: true, exists: true,  config: {...} } 正常
 *   { ok: false, exists: true, reason }        文件在、但读不出（unreadable）或不是对象（invalid）
 *
 * 为什么必须区分：只想「读状态」时可以当没配置；但**要写文件时必须拒绝**——
 * 否则一个少括号的手改文件会被下一次保存整体覆盖，把另一个引擎的 Key 静默丢掉。
 */
export function readTtsConfigState(configPath = defaultTtsConfigPath()) {
  let text
  try {
    text = readFileSync(configPath, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return { ok: true, exists: false, config: {} }
    return { ok: false, exists: true, reason: 'unreadable' }
  }
  let raw
  try {
    raw = JSON.parse(text)
  } catch {
    return { ok: false, exists: true, reason: 'invalid' }
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, exists: true, reason: 'invalid' }
  }
  return { ok: true, exists: true, config: raw }
}

/** 读凭据文件；读不出来时按「没有配置」处理（只读场景用，比如状态展示）。 */
export function readTtsConfig(configPath = defaultTtsConfigPath()) {
  const state = readTtsConfigState(configPath)
  return state.ok ? state.config : {}
}

/**
 * 凭据状态（给界面看的）：只说「配没配 + 尾号」，不带完整 Key，也不带 baseUrl 这类内网地址。
 * 只列需要 Key 的引擎：edge 是免费的，不需要配置。
 */
export function ttsCredentialStatus(configPath = defaultTtsConfigPath()) {
  const state = readTtsConfigState(configPath)
  const config = state.ok ? state.config : {}
  const providers = config.providers !== null && typeof config.providers === 'object' ? config.providers : {}
  const status = {}
  for (const provider of PROVIDERS) {
    if (provider === 'edge') continue
    const entry = providers[provider] !== null && typeof providers[provider] === 'object' ? providers[provider] : {}
    const apiKey = typeof entry.apiKey === 'string' ? entry.apiKey : ''
    status[provider] = {
      configured: apiKey !== '',
      hint: maskSecret(apiKey),
      // 模型 / 资源 id 不是秘密，且换版本时有用，回给界面省得用户去翻文件。
      ...(typeof entry.model === 'string' && entry.model !== '' ? { model: entry.model } : {}),
      ...(typeof entry.resourceId === 'string' && entry.resourceId !== '' ? { resourceId: entry.resourceId } : {}),
    }
  }
  if (!state.ok) {
    // 文件坏了：仍然给出「全部未配置」的形状，但带上 error，界面据此说「读不出来」。
    return { configPath, providers: status, error: 'config-invalid' }
  }
  return { configPath, providers: status }
}

/**
 * 写入 / 清除某个引擎的 API Key。
 *
 * 只改 `providers.<provider>.apiKey`，其它字段（baseUrl / model / resourceId）原样保留；
 * 写临时文件再 rename，失败不会留下半个坏配置；落盘权限 0600（只有当前用户可读）。
 * @param {{ provider: string, apiKey: string }} input
 * @param {string} [configPath]
 * @returns {{ configPath: string, providers: object, cleared?: boolean }}
 */
export function saveTtsCredential({ provider, apiKey } = {}, configPath = defaultTtsConfigPath()) {
  if (!PROVIDERS.includes(provider) || provider === 'edge') {
    throw Object.assign(new Error('bad-provider'), { code: 'bad-provider' })
  }
  // 只有「显式空字符串」表示清除；null / 对象 / 数字这些类型错误一律 400，
  // 否则一个手滑的调用方就会把已存的 Key 静默删掉。
  if (typeof apiKey !== 'string') {
    throw Object.assign(new Error('bad-key'), { code: 'bad-key' })
  }
  const key = apiKey.trim()
  const clearing = key === ''
  if (!clearing && (key.length < CREDENTIAL_MIN_LENGTH || key.length > CREDENTIAL_MAX_LENGTH || !CREDENTIAL_LOOPBACK.test(key))) {
    // 典型错误：粘进了换行、空格或整段「Bearer xxx」。早退比写进去再 401 好。
    throw Object.assign(new Error('bad-key'), { code: 'bad-key' })
  }

  const state = readTtsConfigState(configPath)
  if (!state.ok) {
    // 文件在但读不出来：拒绝写。覆盖它会把用户手改坏之前的内容（可能是另一个引擎的 Key）静默丢掉。
    throw Object.assign(new Error('config-invalid'), { code: 'config-invalid' })
  }
  const config = state.config
  const providers = config.providers !== null && typeof config.providers === 'object' && !Array.isArray(config.providers)
    ? { ...config.providers }
    : {}
  const existing = providers[provider] !== null && typeof providers[provider] === 'object' ? { ...providers[provider] } : {}
  if (clearing) {
    delete existing.apiKey
    if (Object.keys(existing).length === 0) delete providers[provider]
    else providers[provider] = existing
  } else {
    providers[provider] = { ...existing, apiKey: key }
  }
  const next = { ...config, providers }

  const directory = dirname(configPath)
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  // 顺手清掉历史失败留下的临时文件（里面可能有 Key）。只碰 1 小时前的：
  // 并发保存时正在写的那个 tmp 一定还很新，不会被误删。
  try {
    const prefix = `${basename(configPath)}.`
    for (const name of readdirSync(directory)) {
      if (!name.startsWith(prefix) || !name.endsWith('.tmp')) continue
      const full = join(directory, name)
      try {
        if (Date.now() - statSync(full).mtimeMs > 60 * 60 * 1000) rmSync(full, { force: true })
      } catch {
        // 单个文件读不到/删不掉不影响这次保存
      }
    }
  } catch {
    // 列目录失败也继续写
  }
  const tmp = `${configPath}.${process.pid}-${Math.random().toString(36).slice(2, 8)}.tmp`
  try {
    writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
    renameSync(tmp, configPath)
  } catch (error) {
    try {
      rmSync(tmp, { force: true })
    } catch {
      // 删不掉也不影响结论
    }
    throw Object.assign(new Error('write-failed'), { code: 'write-failed', cause: error })
  }
  // 覆盖已有文件时 mode 不会跟着变：显式收紧，避免旧文件是 0644 还留着。
  try {
    chmodSync(configPath, 0o600)
  } catch {
    // Windows 上 chmod 基本无效，忽略
  }
  return { ...ttsCredentialStatus(configPath), cleared: clearing }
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
 * 音色试听服务：探测引擎、按需生成、磁盘缓存、同一音色并发只生成一次。
 *
 * 能力探测分两类：
 *   edge    —— 逐个 python 候选跑 `--probe`（要同时有 python 和 edge_tts）
 *   云端     —— 同一个 `--probe`，由 tts.py 判断凭据文件里有没有这个引擎的 Key
 * 这样「缺什么」只有一份判断逻辑，界面照着 reason 说话即可。
 *
 * @param {object} [options]
 * @param {Function} [options.spawnImpl] 子进程实现（单测注入假实现）
 * @param {string} [options.cacheDir] 缓存目录（默认 `<DSH_HOME>/multichannel-story/voice-samples`）
 * @param {Array<[string, string[]]>} [options.candidates] python 候选（默认按平台推）
 * @param {string} [options.script] tts.py 路径（默认按包内位置解析）
 * @param {number} [options.timeoutMs] 单次超时
 * @param {() => number} [options.now] 时钟（单测注入）
 */
export function createVoiceService({
  spawnImpl = spawn,
  cacheDir = defaultSampleDir(),
  candidates = pythonCandidates(),
  script = ttsScriptPath(),
  timeoutMs = SAMPLE_TIMEOUT_MS,
  cloudTimeoutMs = CLOUD_SAMPLE_TIMEOUT_MS,
  probeBudgetMs = PROBE_BUDGET_MS,
  probePerCandidateMs = PROBE_PER_CANDIDATE_MS,
  now = () => Date.now(),
} = {}) {
  /** `${provider}:${id}` → { file, bytes }；只记真正落盘成功的。 */
  const ready = new Map()
  /** `${provider}:${id}` → Promise，同一音色并发试听只跑一次 python。 */
  const inflight = new Map()
  /** provider → { at, value }：各引擎的探测结果（带 TTL）。 */
  const capabilityCache = new Map()
  /** provider → { command, prefix }：探测通过的那个解释器，生成时直接复用。 */
  const readyPython = new Map()
  /** 正在跑的子进程：插件停用/升级时一起收掉，别留一个最长 30 秒的后台 python。 */
  const children = new Set()
  /** dispose() 之后这个实例永久失效：在途探测循环与生成流程都不得再 spawn / 写缓存。 */
  let disposed = false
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

  const keyOf = (provider, id) => `${provider}:${id}`
  const sampleFile = (provider, id) => join(cacheDir, sampleFileName(provider, id))

  /** 磁盘上已有的合格样本直接用（跨进程、跨次启动都有效）。 */
  const cached = (provider, id) => {
    const key = keyOf(provider, id)
    const hit = ready.get(key)
    if (hit !== undefined) {
      // 内存里记过的文件也可能被用户删掉（README 就教了怎么删缓存）。命中也要 stat 一次：
      // 否则 sample() 会一直返回一个已经不存在的路径，路由回 404，直到进程重启才恢复。
      try {
        const stats = statSync(hit.file)
        if (stats.isFile() && stats.size >= MIN_SAMPLE_BYTES) return hit
      } catch {
        // 掉到下面重新生成
      }
      ready.delete(key)
      return null
    }
    try {
      const stats = statSync(sampleFile(provider, id))
      if (stats.isFile() && stats.size >= MIN_SAMPLE_BYTES) {
        const value = { file: sampleFile(provider, id), bytes: stats.size }
        ready.set(key, value)
        return value
      }
    } catch {
      // 没缓存：往下生成
    }
    return null
  }

  /**
   * 跑一次 `tts.py --probe --provider X`，把 JSON 结果转成 {available, reason}。
   * 找不到任何 python 时就是 no-python——云端引擎也要 python 才能合成（ffmpeg 链路同源）。
   */
  const probe = async (provider) => {
    if (disposed) throw failure('disposed')
    const hit = capabilityCache.get(provider)
    if (hit !== undefined) {
      const ttl = hit.value.available ? CAPABILITY_TTL_MS : CAPABILITY_NEGATIVE_TTL_MS
      if (now() - hit.at < ttl) return hit.value
    }
    let sawPython = false
    let unusable = false
    let value = { available: false, reason: 'no-python' }
    const startedAt = now()
    for (const [command, prefix] of candidates) {
      if (disposed) throw failure('disposed')
      const remaining = probeBudgetMs - (now() - startedAt)
      if (remaining <= 0) {
        // 预算用完就收手：宁可报「探测不完」也不要让客户端超时后一无所知。
        value = { available: false, reason: 'probe-timeout' }
        break
      }
      const result = await runCommand(
        spawnTracked,
        command,
        [...prefix, script, '--probe', '--provider', provider],
        Math.min(probePerCandidateMs, remaining),
      )
      if (disposed) throw failure('disposed')
      if (result.missing) continue
      sawPython = true
      if (result.code === 0) {
        // --probe 永远 exit 0 并打印一行 JSON；解析失败说明这不是我们的脚本。
        try {
          const parsed = JSON.parse(String(result.stdout).trim().split('\n').pop() ?? '{}')
          if (typeof parsed?.available === 'boolean') {
            if (parsed.available === true) {
              value = { available: true }
              readyPython.set(provider, { command, prefix })
              break
            }
            readyPython.delete(provider)
            value = { available: false, reason: typeof parsed.reason === 'string' ? parsed.reason : 'unknown' }
            // no-edge-tts 只说明**这个**解释器没装依赖：机器上可能还有另一个装了的
            // （Homebrew / ~/.local/opt），继续试候选，别在第一个 python 上就下结论。
            // 其余原因（no-credentials 之类）与解释器无关，可以定论。
            if (value.reason === 'no-edge-tts') continue
            break
          }
        } catch {
          // 落到下面的「python 在但结果不可读」
        }
        value = { available: false, reason: 'unknown' }
        break
      }
      // 进程根本起不来（权限 / 沙箱 / 资源不足）与「python 在但脚本报错」要分开，
      // 否则会让用户去装一个已经装好的依赖。
      if (result.failed === true) unusable = true
      value = { available: false, reason: unusable ? 'python-failed' : 'probe-failed' }
    }
    if (!sawPython) value = { available: false, reason: 'no-python' }
    capabilityCache.set(provider, { at: now(), value })
    return value
  }

  /**
   * 兜底找解释器：只在 `readyPython` 没命中时走到这里（正常路径 probe() 已经记下了
   * 那个「能真的用这个引擎」的 python）。判定口径与 probe 一致：看 `--probe` 的 JSON，
   * 不看退出码——它成功退出也可能报 no-edge-tts。
   */
  const findPython = async (provider) => {
    if (disposed) throw failure('disposed')
    let sawPython = false
    let unusable = false
    for (const [command, prefix] of candidates) {
      if (disposed) throw failure('disposed')
      const result = await runCommand(spawnTracked, command, [...prefix, script, '--probe', '--provider', provider], probePerCandidateMs)
      if (disposed) throw failure('disposed')
      if (result.missing) continue
      sawPython = true
      if (result.code === 0) {
        try {
          const parsed = JSON.parse(String(result.stdout).trim().split('\n').pop() ?? '{}')
          if (parsed?.available === true) return { command, prefix }
        } catch {
          // 解析不出来：继续下一个候选
        }
        continue
      }
      if (result.failed === true) unusable = true
    }
    if (!sawPython) throw failure('no-python')
    throw failure(unusable ? 'python-failed' : 'probe-failed')
  }

  /**
   * 试听用的音调：与 voice.md 的口径一致——男声 −1Hz 去电子感，女声 / 方言 +0Hz。
   * 云端音色没有 edge 那张 pitch 表，就按「已知的男声 id」判断；漏一个的代价只是
   * 试听比成片高半个半音，不是错误，但尽量对齐。
   */
  const pitchOf = (provider, id) => {
    if (provider !== 'edge') return CLOUD_MALE_VOICES.has(id) ? '-1Hz' : '+0Hz'
    const spec = VOICE_SAMPLES.find((item) => item.id === id)
    return spec === undefined ? '+0Hz' : spec.pitch
  }

  const generate = async (provider, id) => {
    if (disposed) throw failure('disposed')
    if (!isKnownVoice(provider, id)) throw failure('bad-voice')
    const hit = cached(provider, id)
    if (hit !== null) return hit

    // 先按引擎能力过一道：没装 edge_tts / 没配 Key 时应该直接说清缺什么，
    // 而不是起一个必然失败的 python 再把错误笼统报成 tts-failed。
    const capability = await probe(provider)
    if (disposed) throw failure('disposed')
    if (capability.available !== true) throw failure(capability.reason ?? 'unavailable')

    // 复用探测通过的那个解释器：别再多起一次 probe，也别挑到一个没装依赖的 python。
    const { command, prefix } = readyPython.get(provider) ?? (await findPython(provider))
    if (disposed) throw failure('disposed')
    try {
      mkdirSync(cacheDir, { recursive: true })
    } catch {
      throw failure('cache-failed')
    }
    // 先写临时文件再 rename：中途失败不会留下半个 mp3 被当成缓存。
    const target = sampleFile(provider, id)
    const tmp = `${target}.${process.pid}-${Math.random().toString(36).slice(2, 8)}.part`
    const args = [
      ...prefix, script, '--synth-one',
      '--provider', provider,
      '--voice', id,
      '--text', SAMPLE_TEXT,
      '--rate', SAMPLE_RATE,
      // pitch 用 `=` 形式：`-1Hz` 以连字符开头，argparse 会把它当成选项而不是值。
      `--pitch=${pitchOf(provider, id)}`,
      '--out', tmp,
    ]
    const result = await runCommand(spawnTracked, command, args, provider === 'edge' ? timeoutMs : cloudTimeoutMs)
    const cleanup = () => {
      try {
        rmSync(tmp, { force: true })
      } catch {
        // 删不掉也不影响结论
      }
    }
    if (disposed) {
      cleanup()
      throw failure('disposed')
    }
    if (result.timedOut) {
      cleanup()
      throw failure('timeout')
    }
    if (result.code !== 0) {
      cleanup()
      // 凭据缺失是「要配置」而不是「上游挂了」：界面要说不同的话。
      if (/no-credentials|还没配置 API Key/u.test(String(result.stderr))) throw failure('no-credentials')
      // 上游明确拒绝 Key（401/403）：界面要说「Key 无效」而不是「网络或上游限流」。
      if (/unauthorized|拒绝了 API Key/u.test(String(result.stderr))) throw failure('unauthorized')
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
      renameSync(tmp, target)
    } catch {
      cleanup()
      throw failure('cache-failed')
    }
    const value = { file: target, bytes: stats.size }
    ready.set(keyOf(provider, id), value)
    return value
  }

  return {
    /** 本机能否用这个引擎试听（带 TTL，装好依赖/填好 Key 后 30 秒内即可用，不必重启）。 */
    capability: (provider = DEFAULT_PROVIDER) => {
      if (disposed) return Promise.resolve({ available: false, reason: 'disposed' })
      if (!PROVIDERS.includes(provider)) return Promise.resolve({ available: false, reason: 'bad-provider' })
      // dispose 发生在探测途中时，probe 内部会以 disposed 结束在途子进程；
      // 对外的 capability 契约应统一 resolve 成 unavailable/disposed，而不是有时 reject、有时 resolve。
      return probe(provider).catch((error) => {
        if (error?.code === 'disposed') return { available: false, reason: 'disposed' }
        throw error
      })
    },
    /**
     * 取一段试听 mp3：命中磁盘缓存直接回，否则合成一次。
     * @param {string} id 音色 id（必须属于该引擎的清单）
     * @param {string} [provider] 引擎（默认 edge）
     */
    sample: async (id, provider = DEFAULT_PROVIDER) => {
      if (disposed) throw failure('disposed')
      if (!PROVIDERS.includes(provider)) throw failure('bad-provider')
      if (!isKnownVoice(provider, id)) throw failure('bad-voice')
      const hit = cached(provider, id)
      if (hit !== null) return hit
      const key = keyOf(provider, id)
      const pending = inflight.get(key)
      if (pending !== undefined) return pending
      const request = generate(provider, id).finally(() => {
        // 只删除自己：reset() 之后可能有新的同名请求，旧请求的收尾不能误删新记录。
        if (inflight.get(key) === request) inflight.delete(key)
      })
      inflight.set(key, request)
      return request
    },
    /**
     * 只看已有缓存、不触发生成。给 HEAD 用：预检 / 代理的 HEAD 不该白跑一次 TTS 外呼。
     * @param {string} id 音色 id
     * @param {string} [provider] 引擎（默认 edge）
     * @returns {{ file: string, bytes: number } | null}
     */
    cachedSample: (id, provider = DEFAULT_PROVIDER) => {
      if (disposed) return null
      if (!PROVIDERS.includes(provider)) throw failure('bad-provider')
      if (!isKnownVoice(provider, id)) throw failure('bad-voice')
      return cached(provider, id)
    },
    /**
     * 停用 / 卸载插件时调用：杀掉还在跑的 python，清掉内存缓存。
     * 磁盘上的样本不删（那是用户下次还要用的缓存；卸载清理由 install.mjs --uninstall 负责）。
     */
    dispose: () => {
      disposed = true
      for (const child of children) {
        try {
          child.kill?.('SIGKILL')
        } catch {
          // 已经退出
        }
      }
      children.clear()
      ready.clear()
      capabilityCache.clear()
      readyPython.clear()
    },
    /** 测试与排障用：清掉进程内缓存（不动磁盘）。 */
    reset: () => {
      ready.clear()
      // 只清探测缓存与解释器缓存；在途合成不能被 reset 抹掉单飞记录，否则会重复调用付费 TTS。
      capabilityCache.clear()
      readyPython.clear()
    },
  }
}
