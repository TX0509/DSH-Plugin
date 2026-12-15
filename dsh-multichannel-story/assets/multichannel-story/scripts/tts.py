#!/usr/bin/env python3
"""逐句 TTS + 延时混音，输出一条与视频等长的音轨（默认中文男声）。

用法：
    python3 tts.py spec.json --out vo.mp3 [--force] [--workdir DIR]
    python3 tts.py --list-voices [--locale zh-CN] [--provider edge|doubao|minimax]
    python3 tts.py --probe --provider doubao          # 打印 JSON 能力探测结果（给插件用）
    python3 tts.py --synth-one --provider doubao --voice ID --text "…" --out a.mp3

spec.json:
{
  "voice": "zh-CN-YunjianNeural",
  "rate": "+8%",
  "pitch": "-1Hz",
  "total_duration": 40.5,          ← 必填且 > 0：混音按它补齐并校验长度
  "min_gap": 0.2,           ← 句间最小停顿（秒），与 voice.md 的口播节奏一致
  "loudness": {"I": -16, "TP": -1.5},
  "segments": [
    {"id": "s1", "start": 0.15, "text": "辞职十一天，他又回来了。"},
    {"id": "s2", "start": 4.75, "text": "十一月十二号，他辞掉全部职务。一周跌掉两成三。"}
  ]
}

做的事：入口一次性校验 spec（id 白名单 + 唯一、text 非空、start 数值、total_duration 必填、
响度区间）→ 逐句生成（失败退避重试）→ ffprobe 实测时长 → 检查相邻句是否重叠 →
adelay 逐句延时 + amix 混音 + loudnorm 响度归一 + apad 补到视频时长 → 48kHz 立体声 192kbps MP3。
混音后校验输出时长与 total_duration 的偏差，并打印整轨 LUFS / 真峰（不达标只警告，不假装通过）。
同时写出 <out>.json 记录每句实测时长与落点，方便审片。
"""
import argparse
import asyncio
import atexit
import base64
import http.client
import json
import math
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.parse
import uuid

# Windows 的控制台与管道默认按 GBK 编码：打印中文或 ✓ 会直接 UnicodeEncodeError。
# 这个脚本总是被 mcs / Agent 以管道调用，所以固定成 UTF-8，别让一行日志把整步打挂。
for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

DEFAULT_VOICE = "zh-CN-YunjianNeural"
# 合成引擎白名单：id 必须与 voice.js 的 PROVIDERS、client.js 的 ENGINES 一致（测试会比对）。
#   edge    —— 微软 edge-tts，免费、无需 Key（默认）
#   doubao  —— 火山引擎豆包语音合成（V3 单向流式，X-Api-Key 鉴权）
#   minimax —— MiniMax speech 同步 TTS（Bearer 鉴权）
PROVIDERS = ("edge", "doubao", "minimax")
DEFAULT_PROVIDER = "edge"
# 每个引擎的默认音色：spec 里只写 provider 不写 voice 时用它，--list-voices 也按它举例。
PROVIDER_DEFAULT_VOICE = {
    "edge": DEFAULT_VOICE,
    # 豆包 2.0 音色：Vivi 2.0（女声，支持 30+ 语种识别与中文方言，文档音色列表里的 voice_type）
    "doubao": "zh_female_vv_uranus_bigtts",
    "minimax": "male-qn-qingse",
}
# 音色 id 的形态与引擎的对应关系（只写 voice、没写 provider 时据此反推；写错引擎时据此拦截）。
EDGE_VOICE_PREFIXES = ("zh-CN-", "zh-HK-", "zh-TW-")
# 给报错用的引擎中文名：用户看到「豆包」比看到 "doubao" 更容易对上控制台。
ENGINE_LABELS = {"edge": "edge-tts", "doubao": "豆包", "minimax": "MiniMax"}
DOUBAO_VOICE_SUFFIX = "_bigtts"


def voice_engine_hint(voice):
    """看音色 id 的形态猜它属于哪个引擎；认不出返回 None。

    edge 的音色 id 一律以 `Neural` 结尾（`en-US-AriaNeural` 这类非中文音色也算），
    所以这里不能只认 `zh-` 前缀，否则英文 edge spec 会被误路由到付费引擎。
    """
    text = voice.strip()
    if text.startswith(EDGE_VOICE_PREFIXES) or text.endswith("Neural"):
        return "edge"
    if text.endswith(DOUBAO_VOICE_SUFFIX) or text.startswith("S_"):
        return "doubao"
    # MiniMax 的 id 没有可识别形态（male-qn-qingse 之类）：按已知清单反向命中。
    # 表在文件后面定义，调用发生在运行期，读得到。
    for provider, rows in PROVIDER_VOICE_NOTES.items():
        if any(row[0] == text for row in rows):
            return provider
    return None


def infer_provider(voice):
    """只写了 voice 时的引擎推断，口径与 references/voice.md 一致：
    edge 的 id → edge，`*_bigtts` / `S_` 复刻音色 → doubao，其余 → minimax。"""
    return voice_engine_hint(voice) or "minimax"


# 凭据/模型配置文件名：`<DSH_HOME>/multichannel-story/tts.json`，与 works.js 的 config.json 同目录。
# 为什么用文件而不是只认环境变量：DSH Desktop 由 Finder 启动时继承的是 launchd 的精简环境，
# 用户 export 的变量根本不在里面；文件对这个进程稳定可见。
TTS_CONFIG_FILE = "tts.json"
DEFAULT_DOUBAO_BASE = "https://openspeech.bytedance.com"
DEFAULT_DOUBAO_RESOURCE = "seed-tts-2.0"
DEFAULT_MINIMAX_BASE = "https://api.minimax.cn"
DEFAULT_MINIMAX_MODEL = "speech-2.8-turbo"
# 与官方 V3 示例一致：24 kHz、mp3 64 kbps（合成后还会转成 48 kHz 立体声混音）。
DOUBAO_SAMPLE_RATE = 24000
DOUBAO_BIT_RATE = 64000
# 单句合成的 HTTP 超时（秒）。逐句生成，单句超过这个时间一定是上游有问题。
PROVIDER_TIMEOUT = 30.0
# 片段 id 只做日志/元数据：白名单与 scaffold-video.py 保持一致，杜绝路径穿越。
ID_RE = re.compile(r"[A-Za-z0-9_-]{1,64}")
# 每句最多尝试 3 次（首发 + 2 次重试），退避 0.5s / 1s。
RETRY_DELAYS = (0.5, 1.0)
# 混音后允许的输出时长偏差（秒）；超过就是某一截被截断或 total_duration 写错。
DUR_TOLERANCE = 0.15
# 响度体检阈值：整轨积分响度偏离目标超过 1 LUFS、或真峰高于 -1.0 dBFS 就警告。
LOUDNESS_TOLERANCE = 1.0
TRUE_PEAK_LIMIT = -1.0
# 允许的 loudnorm 取值范围（超出基本可判定是写错，而不是想调风格）。
I_RANGE = (-70.0, -5.0)
TP_RANGE = (-9.0, 0.0)


def _interpreters():
    """列出可能装有 edge-tts 的解释器（按优先级）；不写死任何用户目录。"""
    cands = []

    env_python = os.environ.get("DSH_PYTHON")
    if env_python:
        cands.append([env_python])
    for name in ("python3", "python", "python3.13", "python3.12", "python3.11"):
        found = shutil.which(name)
        if found:
            cands.append([found])
    # Windows 的启动器：py -3（`python` 往往是 Store 别名，不能直接用）。
    launcher = shutil.which("py")
    if launcher:
        cands.append([launcher, "-3"])
    # 与当前解释器同级的兄弟解释器（嵌入式 runtime / 虚拟环境常见形态）。
    exe_dir = os.path.dirname(os.path.abspath(sys.executable or ""))
    for name in ("python3", "python", "python3.exe", "python.exe"):
        sibling = os.path.join(exe_dir, name)
        if os.path.exists(sibling):
            cands.append([sibling])
    # 去重但保持顺序
    seen = set()
    uniq = []
    for cand in cands:
        key = tuple(cand)
        if key not in seen:
            seen.add(key)
            uniq.append(cand)
    return uniq


def _ensure_deps():
    """保证当前解释器能 import edge_tts；否则找一个能用的重新执行自己。"""
    try:
        import edge_tts  # noqa: F401
        return
    except Exception:
        pass
    hint = "找不到装有 edge-tts 的 python：python3 -m pip install edge-tts（或设 DSH_PYTHON）"
    if os.environ.get("DSH_TTS_REEXEC"):
        # 已经换过一次解释器还是 import 不到，说明候选也不带 edge-tts，别再来回 exec 成死循环。
        sys.exit(hint)
    here = os.path.abspath(__file__)
    for cand in _interpreters():
        if len(cand) == 1 and not os.path.exists(cand[0]):
            continue
        try:
            probe = subprocess.run(cand + ["-c", "import edge_tts"], capture_output=True,
                                   encoding="utf-8", errors="replace")
        except Exception:
            continue
        if probe.returncode != 0:
            continue
        env = dict(os.environ, DSH_TTS_REEXEC="1")
        os.execve(cand[0], cand + [here] + sys.argv[1:], env)
    sys.exit(hint)


def run(cmd, **kw):
    # 固定 UTF-8：Windows 默认 GBK 会让 ffmpeg 输出里的中文/符号解码失败。
    return subprocess.run(cmd, check=True, capture_output=True,
                          encoding="utf-8", errors="replace", **kw)


class ProviderError(RuntimeError):
    """云端引擎的凭据/上游问题：消息已截断、不含 Key，可以直接给用户看。"""


class ProviderAuthError(ProviderError):
    """上游明确拒绝了 Key（401/403）：重试没有意义，调用方应直接让人去改配置。"""

    code = "unauthorized"


def _dsh_home():
    configured = (os.environ.get("DSH_HOME") or "").strip()
    return os.path.expanduser(configured) if configured else os.path.join(os.path.expanduser("~"), ".dsh")


def tts_config_path():
    """凭据文件位置：DSH_TTS_CONFIG > `<DSH_HOME>/multichannel-story/tts.json`。"""
    override = (os.environ.get("DSH_TTS_CONFIG") or "").strip()
    if override:
        return os.path.abspath(os.path.expanduser(override))
    return os.path.join(_dsh_home(), "multichannel-story", TTS_CONFIG_FILE)


_CONFIG_CACHE = None


def load_tts_config():
    """读 tts.json，只保留白名单引擎的标量字段；结果在进程内缓存一次。

    文件不存在或写坏都回 {}：云端引擎是可选项，不能因为一个配置文件让 edge 配音也整条挂掉。
    缓存是必要的：`provider_settings()` 逐句都会被调用，坏配置否则会刷几十行 stderr；
    一个 tts.py 进程的寿命就是一条片子的合成时间，期间改配置本来就该重跑。
    """
    global _CONFIG_CACHE
    if _CONFIG_CACHE is not None:
        return _CONFIG_CACHE
    path = tts_config_path()
    try:
        with open(path, encoding="utf-8") as fh:
            raw = json.load(fh)
    except FileNotFoundError:
        _CONFIG_CACHE = {}
        return _CONFIG_CACHE
    except (OSError, json.JSONDecodeError) as error:
        print(f"  ! 忽略无法解析的 {path}：{type(error).__name__}", file=sys.stderr)
        _CONFIG_CACHE = {}
        return _CONFIG_CACHE
    if not isinstance(raw, dict):
        _CONFIG_CACHE = {}
        return _CONFIG_CACHE
    providers = raw.get("providers")
    if not isinstance(providers, dict):
        _CONFIG_CACHE = {}
        return _CONFIG_CACHE
    cleaned = {}
    for name, entry in providers.items():
        if name not in PROVIDERS or not isinstance(entry, dict):
            continue
        cleaned[name] = {
            key: value for key, value in entry.items()
            if isinstance(value, (str, int, float)) and not isinstance(value, bool) and value != ""
        }
    _CONFIG_CACHE = cleaned
    return _CONFIG_CACHE


def provider_settings(provider):
    """合并 tts.json 与环境变量（环境变量优先：临时换 Key、测试指向本地假服务都用它）。"""
    settings = dict(load_tts_config().get(provider, {}))
    env_names = {
        "doubao": {"apiKey": "DSH_TTS_DOUBAO_KEY",
                   "baseUrl": "DSH_TTS_DOUBAO_BASE_URL",
                   "resourceId": "DSH_TTS_DOUBAO_RESOURCE_ID"},
        "minimax": {"apiKey": "DSH_TTS_MINIMAX_KEY",
                    "baseUrl": "DSH_TTS_MINIMAX_BASE_URL",
                    "model": "DSH_TTS_MINIMAX_MODEL"},
    }.get(provider, {})
    for key, env_name in env_names.items():
        value = (os.environ.get(env_name) or "").strip()
        if value:
            settings[key] = value
    if provider == "doubao":
        settings.setdefault("baseUrl", DEFAULT_DOUBAO_BASE)
        settings.setdefault("resourceId", DEFAULT_DOUBAO_RESOURCE)
    elif provider == "minimax":
        settings.setdefault("baseUrl", DEFAULT_MINIMAX_BASE)
        settings.setdefault("model", DEFAULT_MINIMAX_MODEL)
    return settings


def probe_provider(provider):
    """能力探测：返回 (available, reason)。reason 供界面说明缺什么，不抛异常。"""
    if provider not in PROVIDERS:
        return False, "bad-provider"
    if provider == "edge":
        try:
            import edge_tts  # noqa: F401
        except Exception:
            return False, "no-edge-tts"
        return True, None
    if not provider_settings(provider).get("apiKey"):
        return False, "no-credentials"
    return True, None


def _percent(value, default=0.0):
    """把 "+8%" / "8%" / 8 解析成百分数。

    edge 的 rate 是字符串，云端引擎要数值；在这里换算一次，用户不必为换引擎改 spec 写法。
    """
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return float(value)
    if isinstance(value, str):
        match = re.fullmatch(r"\s*([+-]?\d+(?:\.\d+)?)\s*%?\s*", value)
        if match:
            return float(match.group(1))
    return default


def _hertz(value, default=0.0):
    """把 "-1Hz" / -1 解析成数值（云端引擎的 pitch 一般按半音/整数计，这里只做近似换算）。"""
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return float(value)
    if isinstance(value, str):
        match = re.fullmatch(r"\s*([+-]?\d+(?:\.\d+)?)\s*(?:Hz)?\s*", value, re.IGNORECASE)
        if match:
            return float(match.group(1))
    return default


def _clamp(value, low, high):
    return max(low, min(high, value))


# 只允许 http 的回环地址：测试与内网代理用得上，公网明文会把 API Key 暴露在链路上。
LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1"}


def normalize_base_url(raw, provider):
    """校验上游地址：远端必须 https、本机回环允许 http。

    保留 path（内网网关 / 反代前缀很常见，例如 `https://gw.local/tts`），去掉 userinfo
    与 query/fragment；返回不带末尾斜杠的 `scheme://host[:port][/path]`。
    """
    value = str(raw or "").strip()
    if value == "":
        raise ProviderError(f"{provider} 的 baseUrl 为空")
    try:
        parsed = urllib.parse.urlsplit(value)
    except ValueError:
        raise ProviderError(f"{provider} 的 baseUrl 不是合法 URL")
    scheme = (parsed.scheme or "").lower()
    host = (parsed.hostname or "").lower()
    if scheme not in ("http", "https"):
        raise ProviderError(f"{provider} 的 baseUrl 只支持 http/https（收到：{parsed.scheme or '空'}）")
    if host == "":
        raise ProviderError(f"{provider} 的 baseUrl 没有主机名")
    if scheme == "http" and host not in LOOPBACK_HOSTS:
        raise ProviderError(f"{provider} 的 baseUrl 用了 http：远端地址必须用 https，否则 API Key 会明文上网")
    if parsed.query or parsed.fragment:
        raise ProviderError(f"{provider} 的 baseUrl 不能带 query/fragment，只写到路径前缀为止")
    # IPv6 的 hostname 不带方括号，拼回 netloc 时要补上，否则 `https://::1` 不合法。
    netloc = host if ":" not in host else f"[{host}]"
    if parsed.port is not None:
        netloc = f"{netloc}:{parsed.port}"
    path = (parsed.path or "").rstrip("/")
    return f"{scheme}://{netloc}{path}"


def _scrub(detail, secret):
    """上游错误体里可能回显请求内容：先抹掉 Key 再截断（顺序反了会把 Key 切成两半留下来）。"""
    text = "" if detail is None else str(detail)
    if secret:
        text = text.replace(secret, "***")
    return text[:600].strip()


class HttpSession:
    """按 (scheme, host, port) 复用连接的 HTTP 会话。

    逐句合成一条 3 分钟旁白要发 ~40 个请求：每次都新建连接意味着 40 次 TLS 握手，
    成片链路会白花几秒，也更容易撞上云端 QPS / 并发限制。这里用标准库
    `http.client` 自己管连接，仍然是零依赖。

    连接被上游关掉（keep-alive 超时很常见）时**只重开一次连接**再发同一请求；
    已经在读响应体之后失败则不重试（避免重复计费 / 重复合成）。
    """

    def __init__(self):
        self._conns = {}

    def _key(self, parsed, timeout):
        return (parsed.scheme, parsed.hostname, parsed.port, timeout)

    def _connection(self, parsed, timeout):
        key = self._key(parsed, timeout)
        conn = self._conns.get(key)
        if conn is not None:
            return conn
        if parsed.scheme == "https":
            conn = http.client.HTTPSConnection(parsed.hostname, parsed.port, timeout=timeout)
        else:
            conn = http.client.HTTPConnection(parsed.hostname, parsed.port, timeout=timeout)
        self._conns[key] = conn
        return conn

    def _drop(self, parsed, timeout):
        conn = self._conns.pop(self._key(parsed, timeout), None)
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass

    def close(self):
        for conn in list(self._conns.values()):
            try:
                conn.close()
            except Exception:
                pass
        self._conns.clear()

    @staticmethod
    def _read(response, deadline):
        """读完响应体，并在 chunk 之间检查整体截止时间（慢速滴流也能被截断）。"""
        chunks = []
        read1 = getattr(response, "read1", None)
        while True:
            if time.monotonic() > deadline:
                raise ProviderError("请求超时")
            chunk = read1(65536) if read1 is not None else response.read(65536)
            if not chunk:
                break
            chunks.append(chunk)
        return b"".join(chunks)

    def post_json(self, url, headers, payload, timeout=PROVIDER_TIMEOUT, secret=None):
        """POST JSON，回 body 字节。错误统一转成 ProviderError（脱敏、截断）。

        401/403 抛 ProviderAuthError：调用方据此**不重试**、直接提示改配置。
        """
        parsed = urllib.parse.urlsplit(url)
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        path = urllib.parse.urlunsplit(("", "", parsed.path or "/", parsed.query, ""))
        deadline = time.monotonic() + timeout
        response = None
        attempt = 0
        while True:
            conn = self._connection(parsed, timeout)
            try:
                conn.request("POST", path, body=body, headers=headers)
                break
            except (http.client.HTTPException, OSError) as error:
                # 复用的长连接可能已被上游单方面关掉（keep-alive 超时很常见）：
                # 这时请求还没发出去，重开**一次**连接再发，不算重复合成。
                self._drop(parsed, timeout)
                attempt += 1
                if attempt > 1:
                    raise ProviderError(f"网络不可达（{_scrub(error, secret)}）")
                continue
        try:
            response = conn.getresponse()
            status = response.status
        except (http.client.HTTPException, OSError) as error:
            # 请求可能已经被上游处理：不重发（宁可让人重跑，也不重复计费）。
            self._drop(parsed, timeout)
            raise ProviderError(f"等待响应失败（{_scrub(error, secret)}）")
        try:
            data = self._read(response, deadline)
        except ProviderError:
            self._drop(parsed, timeout)
            raise
        except (http.client.HTTPException, OSError) as error:
            # 已经读到一半：可能是超时或连接中断，不能重发（会重复合成 / 重复计费）。
            self._drop(parsed, timeout)
            raise ProviderError(f"读取响应失败（{_scrub(error, secret)}）")
        if status in (401, 403):
            self._drop(parsed, timeout)
            raise ProviderAuthError(f"HTTP {status}：{_scrub(data.decode('utf-8', 'replace'), secret)}")
        if status < 200 or status >= 300:
            self._drop(parsed, timeout)
            detail = _scrub(data.decode("utf-8", "replace"), secret)
            raise ProviderError(f"HTTP {status}{('：' + detail) if detail else ''}")
        return data


# 进程级会话：一次 tts.py 运行里所有请求共用（逐句合成少几十次握手）。
_SESSION = HttpSession()
atexit.register(_SESSION.close)


def parse_doubao_frames(body, secret=None):
    """解析豆包 V3 单向流式的返回：SSE 的 `data: {json}` 行，每帧的 data 是 base64 音频。

    收集音频块，遇到非 0 的业务 code 直接抛错（否则会安静地写出半句话）。
    """
    text = body.decode("utf-8", "replace") if isinstance(body, (bytes, bytearray)) else str(body)
    chunks = []
    saw_frame = False
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if line.startswith("data:"):
            line = line[5:].strip()
        elif not line.startswith("{"):
            continue
        if not line or line == "[DONE]":
            continue
        try:
            frame = json.loads(line)
        except json.JSONDecodeError:
            continue
        if not isinstance(frame, dict):
            continue
        saw_frame = True
        code = frame.get("code", 0)
        if code not in (0, 20000000):
            raise ProviderError(f"上游错误 code={code}：{_scrub(frame.get('message', ''), secret)}")
        payload = frame.get("data")
        if isinstance(payload, str) and payload:
            try:
                chunks.append(base64.b64decode(payload))
            except (ValueError, TypeError):
                raise ProviderError("上游音频块不是合法 base64")
    if not saw_frame:
        raise ProviderError("上游没有返回可解析的数据帧")
    return chunks


def synth_doubao(text, voice, rate, pitch, path):
    """火山引擎豆包语音合成（V3 单向流式 SSE，新版控制台 X-Api-Key 鉴权）。"""
    settings = provider_settings("doubao")
    api_key = settings.get("apiKey")
    if not api_key:
        raise ProviderError("no-credentials")
    base = normalize_base_url(settings.get("baseUrl") or DEFAULT_DOUBAO_BASE, "doubao")
    speech_rate = int(round(_clamp(_percent(rate, 0.0), -50, 100)))
    pitch_rate = int(round(_clamp(_hertz(pitch, 0.0), -12, 12)))
    payload = {
        "user": {"uid": "dsh-multichannel-story"},
        "req_params": {
            "text": text,
            "speaker": voice,
            # sample_rate 与 audio_params 里的 bit_rate 都照官方 V3 示例带上：
            # 缺字段会被上游判成参数错误，而这台机器没有真实 Key 能提前发现。
            "sample_rate": DOUBAO_SAMPLE_RATE,
            "audio_params": {
                "format": "mp3",
                "speech_rate": speech_rate,
                "loudness_rate": 0,
                "bit_rate": DOUBAO_BIT_RATE,
            },
            "additions": json.dumps({
                "post_process": {"pitch": pitch_rate},
                # 与官方示例默认一致：不额外做 markdown 过滤（旁白文本本来就是纯口播）。
                "disable_markdown_filter": True,
            }, ensure_ascii=False),
        },
    }
    headers = {
        "Content-Type": "application/json",
        # 不要压缩：这里没有 gzip 解压，identity 能让上游直接回明文。
        "Accept-Encoding": "identity",
        "X-Api-Key": api_key,
        "X-Api-Resource-Id": str(settings.get("resourceId") or DEFAULT_DOUBAO_RESOURCE),
        "X-Api-Request-Id": str(uuid.uuid4()),
    }
    body = _SESSION.post_json(f"{base}/api/v3/tts/unidirectional/sse", headers, payload, secret=api_key)
    chunks = parse_doubao_frames(body, secret=api_key)
    if not chunks:
        raise ProviderError("上游没有返回音频")
    with open(path, "wb") as handle:
        for chunk in chunks:
            handle.write(chunk)


def synth_minimax(text, voice, rate, pitch, path):
    """MiniMax 同步 TTS（t2a_v2，Bearer 鉴权；返回的 data.audio 是十六进制，不是 base64）。"""
    settings = provider_settings("minimax")
    api_key = settings.get("apiKey")
    if not api_key:
        raise ProviderError("no-credentials")
    base = normalize_base_url(settings.get("baseUrl") or DEFAULT_MINIMAX_BASE, "minimax")
    speed = _clamp(1.0 + _percent(rate, 0.0) / 100.0, 0.5, 2.0)
    payload = {
        "model": str(settings.get("model") or DEFAULT_MINIMAX_MODEL),
        "text": text,
        "stream": False,
        "output_format": "hex",
        "voice_setting": {
            "voice_id": voice,
            "speed": round(speed, 3),
            "pitch": int(round(_clamp(_hertz(pitch, 0.0), -12, 12))),
            "vol": 1.0,
        },
        "audio_setting": {"sample_rate": 32000, "bitrate": 128000, "format": "mp3", "channel": 1},
    }
    body = _SESSION.post_json(f"{base}/v1/t2a_v2", {
        "Content-Type": "application/json",
        "Accept-Encoding": "identity",
        "Authorization": f"Bearer {api_key}",
    }, payload, secret=api_key)
    try:
        data = json.loads(body.decode("utf-8", "replace"))
    except json.JSONDecodeError:
        raise ProviderError("上游返回的不是 JSON")
    base_resp = data.get("base_resp") if isinstance(data, dict) else None
    status = (base_resp or {}).get("status_code")
    if status not in (None, 0):
        message = _scrub((base_resp or {}).get("status_msg", ""), api_key)
        raise ProviderError(f"上游错误 status_code={status}：{message}")
    audio = (data.get("data") or {}).get("audio") if isinstance(data, dict) else None
    if not isinstance(audio, str) or not audio:
        raise ProviderError("上游没有返回音频")
    try:
        raw = bytes.fromhex(audio)
    except ValueError:
        raise ProviderError("上游音频不是合法十六进制")
    with open(path, "wb") as handle:
        handle.write(raw)


async def synth_edge(text, voice, rate, pitch, path):
    import edge_tts
    communicate = edge_tts.Communicate(text, voice, rate=rate, pitch=pitch)
    await communicate.save(path)


def synthesize(provider, text, voice, rate, pitch, path):
    """按引擎合成一句话到 path。凭据/上游问题抛 ProviderError。"""
    if provider == "edge":
        asyncio.run(synth_edge(text, voice, rate, pitch, path))
        return
    if provider == "doubao":
        synth_doubao(text, voice, rate, pitch, path)
        return
    if provider == "minimax":
        synth_minimax(text, voice, rate, pitch, path)
        return
    raise ProviderError(f"未知引擎：{provider}")


def probe_duration(path):
    """ffprobe 读真实时长；读不到就抛错（由上层决定是重试还是失败）。"""
    out = run([
        "ffprobe", "-v", "error", "-show_entries", "format=duration",
        "-of", "default=nw=1:nk=1", path,
    ]).stdout.strip()
    if not out:
        raise RuntimeError(f"ffprobe 没有返回时长：{os.path.basename(path)}")
    return round(float(out), 3)


def _is_number(value):
    """数值校验：bool 是 int 的子类，这里必须排除。"""
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def _fmt_db(value):
    if value is None:
        return "?"
    if math.isinf(value):
        return "-∞"
    return f"{value:.1f}"


def validate_spec(spec):
    """入口一次性校验 spec：全部通过才返回规范化结果，绝不先花 TTS 请求再失败。"""
    if not isinstance(spec, dict):
        sys.exit("spec.json 顶层必须是对象")
    segments = spec.get("segments")
    if not isinstance(segments, list) or not segments:
        sys.exit("spec.segments 必须是非空数组（每句一个 {id,text,start}）")

    total = spec.get("total_duration")
    if total is None:
        sys.exit("spec.total_duration 必填：混音要按它补足长度并校验音轨，缺失会静默生成过短的旁白")
    if not _is_number(total) or total <= 0:
        sys.exit(f"spec.total_duration 必须是 > 0 的数值（收到：{total!r}）")

    loud = spec.get("loudness", {}) or {}
    if not isinstance(loud, dict):
        sys.exit("spec.loudness 必须是对象，例：{\"I\": -16, \"TP\": -1.5}")
    loud_i = loud.get("I", -16)
    loud_tp = loud.get("TP", -1.5)
    for key, value, (low, high) in (("I", loud_i, I_RANGE), ("TP", loud_tp, TP_RANGE)):
        if not _is_number(value):
            sys.exit(f"spec.loudness.{key} 必须是数值（收到：{value!r}）")
        if not low <= value <= high:
            sys.exit(f"spec.loudness.{key} 超出合理区间 {low}~{high}（收到：{value}）")

    min_gap = spec.get("min_gap", 0.2)
    if not _is_number(min_gap) or min_gap < 0:
        sys.exit(f"spec.min_gap 必须是 >= 0 的数值（收到：{min_gap!r}）")

    # provider 可以省略：口语指令里常常只说了音色，按 id 反推比默默用 edge 再报「音色不存在」好。
    declared = spec.get("provider")
    voice_value = spec.get("voice")
    if declared is None:
        provider = (infer_provider(voice_value)
                    if isinstance(voice_value, str) and voice_value.strip() else DEFAULT_PROVIDER)
    else:
        provider = declared
        if provider not in PROVIDERS:
            sys.exit(f"spec.provider 非法：{provider!r}（可选：{' / '.join(PROVIDERS)}）")
    voice = voice_value if voice_value is not None else PROVIDER_DEFAULT_VOICE[provider]
    if not isinstance(voice, str) or not voice.strip():
        sys.exit(f"spec.voice 必须是非空字符串（收到：{voice!r}）")
    # 跨引擎抄错音色是最常见的手误：edge 的 id 形如 zh-CN-YunjianNeural，抄到豆包只会得到
    # 一个上游报错。这里双向拦住，并给出该引擎的默认音色。
    hint = voice_engine_hint(voice)
    if hint is not None and hint != provider:
        label = ENGINE_LABELS[hint]
        # 中文名不加空格（「是豆包的音色 id」），英文名两侧留空格（「是 edge-tts 的音色 id」）。
        spaced = f" {label} " if label.isascii() else label
        sys.exit(f"spec.voice={voice!r} 是{spaced}的音色 id，不能在 {provider} 上用；"
                 f"{provider} 的默认音色是 {PROVIDER_DEFAULT_VOICE[provider]}")
    rate = spec.get("rate", "+8%")
    pitch = spec.get("pitch", "-1Hz")
    for label, value in (("rate", rate), ("pitch", pitch)):
        if not isinstance(value, str) or not value.strip():
            sys.exit(f"spec.{label} 必须是非空字符串（收到：{value!r}）")

    seen = set()
    normalized = []
    for index, seg in enumerate(segments, 1):
        if not isinstance(seg, dict):
            sys.exit(f"第 {index} 条 segment 必须是对象")
        sid = seg.get("id")
        if not isinstance(sid, str) or not ID_RE.fullmatch(sid):
            sys.exit(f"第 {index} 条 segment 的 id 非法：{sid!r}"
                     "（只允许字母、数字、下划线、连字符，1–64 字符）")
        if sid in seen:
            sys.exit(f"第 {index} 条 segment 的 id 重复：{sid!r}（重复 id 会让后一句覆盖前一句的音频）")
        seen.add(sid)
        text = seg.get("text")
        if not isinstance(text, str) or not text.strip():
            sys.exit(f"第 {index} 条（id={sid}）text 不能为空")
        start = seg.get("start")
        if not _is_number(start) or start < 0:
            sys.exit(f"第 {index} 条（id={sid}）start 必须是 >= 0 的数值（收到：{start!r}）")
        if start >= total:
            sys.exit(f"第 {index} 条（id={sid}）start={start}s 不小于 total_duration={total}s，"
                     "会被整句截掉")
        normalized.append({"id": sid, "text": text, "start": round(float(start), 3)})

    return {
        "provider": provider,
        "voice": voice.strip(),
        "rate": rate,
        "pitch": pitch,
        "total_duration": float(total),
        "min_gap": float(min_gap),
        "loudness": {"I": float(loud_i), "TP": float(loud_tp)},
        # 允许乱序书写：按起点排序后再做重叠检查与混音
        "segments": sorted(normalized, key=lambda item: item["start"]),
    }


# 云端引擎的推荐音色：只用于 `--list-voices` 与 docs 举例（真实可选范围见各平台音色列表），
# 与 client.js 的 VOICES 是同一套 id；测试会比对，两边漂移就会有人去试一个不存在的音色。
PROVIDER_VOICE_NOTES = {
    "doubao": [
        ("zh_female_vv_uranus_bigtts", "女声", "Vivi 2.0，支持 30+ 语种识别与中文方言"),
        ("zh_female_xiaohe_uranus_bigtts", "女声", "小何 2.0"),
        ("zh_female_tuanzi_uranus_bigtts", "女声", "团子 2.0"),
    ],
    "minimax": [
        ("male-qn-qingse", "男声", "青涩青年"),
        ("male-qn-jingying", "男声", "精英"),
        ("female-shaonv", "女声", "少女"),
        ("female-yujie", "女声", "御姐"),
        ("female-chengshu", "女声", "成熟女性"),
        ("Chinese (Mandarin)_Gentle_Senior", "女声", "温和长者"),
    ],
}


async def list_voices(provider, locale="zh-CN"):
    """列出音色：edge 现查官方清单（按 locale 过滤）；云端引擎打官方音色表示例（不联网也能看）。"""
    if provider == "edge":
        import edge_tts
        voices = await edge_tts.list_voices()
        return [(v["ShortName"], v.get("Gender", ""),
                 ",".join(v.get("VoiceTag", {}).get("VoicePersonalities", [])))
                for v in voices if not locale or not v.get("Locale") or v["Locale"].startswith(locale)]
    return list(PROVIDER_VOICE_NOTES.get(provider, []))


def no_credentials_hint(provider):
    env_name = {"doubao": "DSH_TTS_DOUBAO_KEY", "minimax": "DSH_TTS_MINIMAX_KEY"}.get(provider, "")
    return (f"引擎 {provider} 还没配置 API Key（no-credentials）：在 {tts_config_path()} 里写 "
            f'{{"providers":{{"{provider}":{{"apiKey":"…"}}}}}}，或设环境变量 {env_name}。\n'
            "  只用免费内置音色可以不改（spec 里 provider 留 edge）。")


def _current_umask():
    """读取当前进程 umask（POSIX）。"""
    mask = os.umask(0)
    os.umask(mask)
    return mask


def _umask_mode():
    """普通输出文件应有的权限：0o666 & ~umask（umask 022 时即 0644）。"""
    return 0o666 & ~_current_umask()


def _chmod_umask(path):
    """POSIX 上把最终产物权限恢复成 0o666 & ~umask；Windows 跳过。"""
    if os.name == "nt":
        return
    try:
        os.chmod(path, _umask_mode())
    except OSError:
        pass


def _new_temp_file(directory, prefix, suffix):
    """在同一目录新建独占的随机临时文件（mkstemp：O_EXCL + 0600），返回 (fd, path)。

    不能再用固定的 `vo.mp3.tmp` / `vo.mp3.json.tmp`：目录里若预先放了同名符号链接，
    ffmpeg 或 open() 会顺着链接写到别处。随机文件名 + 独占创建即使链接还在也不会被跟随。
    mkstemp 固定建 0600 文件；POSIX 上按当前 umask 调成普通输出文件权限（umask 022 → 0644），
    这样直接按路径写入的 provider / ffmpeg 落盘后的产物权限与以前一致。
    """
    try:
        fd, path = tempfile.mkstemp(prefix=prefix, suffix=suffix, dir=directory)
    except OSError as error:
        sys.exit(f"无法在输出目录创建临时文件：{directory}（{error}）")
    if os.name != "nt":
        try:
            os.fchmod(fd, _umask_mode())
        except OSError as error:
            try:
                os.close(fd)
            except OSError:
                pass
            try:
                os.remove(path)
            except OSError:
                pass
            sys.exit(f"无法设置临时文件权限：{path}（{error}）")
    return fd, path


def synthesize_with_retry(index, sid, text, provider, voice, rate, pitch, path):
    """单句合成：最多 3 次尝试，退避 0.5s / 1s；仍失败就给出可操作的退出信息。"""
    last_error = None
    for attempt in range(len(RETRY_DELAYS) + 1):
        try:
            synthesize(provider, text, voice, rate, pitch, path)
            if not os.path.exists(path) or not os.path.getsize(path):
                raise ProviderError(f"空音频：{text[:20]}")
            return
        except ProviderAuthError as error:
            # Key 被上游拒绝：重试只会产生更多 401，直接让人去改配置。
            sys.exit(f"引擎 {provider} 的上游拒绝了 API Key（unauthorized）：{error}\n"
                     "  检查 tts.json 里该引擎的 apiKey 是否有效、是否开通了对应服务。")
        except ProviderError as error:
            # 凭据错误重试没有意义，直接说清怎么配。
            if str(error) == "no-credentials":
                sys.exit(no_credentials_hint(provider))
            last_error = error
            if attempt < len(RETRY_DELAYS):
                delay = RETRY_DELAYS[attempt]
                print(f"  ! 第 {index} 句（id={sid}）合成失败（{type(error).__name__}: {error}），"
                      f"{delay}s 后重试（第 {attempt + 2}/{len(RETRY_DELAYS) + 1} 次）",
                      file=sys.stderr)
                time.sleep(delay)
        except Exception as error:  # 网络断流 / 返回空音频 / 文件写不出
            last_error = error
            if attempt < len(RETRY_DELAYS):
                delay = RETRY_DELAYS[attempt]
                print(f"  ! 第 {index} 句（id={sid}）合成失败（{type(error).__name__}: {error}），"
                      f"{delay}s 后重试（第 {attempt + 2}/{len(RETRY_DELAYS) + 1} 次）",
                      file=sys.stderr)
                time.sleep(delay)
    sys.exit(f"第 {index} 句（id={sid}）合成失败，已重试 {len(RETRY_DELAYS)} 次："
             f"{type(last_error).__name__}: {last_error}\n"
             "  建议：换一个音色（改 spec.voice，可用 tts.py --list-voices 看候选）、"
             "检查网络后重跑，或稍后再试")


def measure_loudness(path):
    """用 ebur128 解析整轨积分响度与真峰；两个都可能读到 -inf。读不到返回 (None, None)。"""
    result = subprocess.run(
        ["ffmpeg", "-hide_banner", "-nostats", "-i", path,
         "-af", "ebur128=peak=true", "-f", "null", "-"],
        capture_output=True, encoding="utf-8", errors="replace")
    text = result.stderr or ""
    # 逐帧行与结尾 Summary 都会命中，取最后一个（Summary）。
    loudness = re.findall(r"(?:^|\s)I:[ \t]*(-?(?:\d+(?:\.\d+)?|inf))[ \t]*LUFS", text)
    peak = re.findall(r"Peak:[ \t]*(-?(?:\d+(?:\.\d+)?|inf))[ \t]*dBFS", text)
    return (float(loudness[-1]) if loudness else None,
            float(peak[-1]) if peak else None)


def main():
    ap = argparse.ArgumentParser(description="逐句 TTS + 延时混音")
    ap.add_argument("spec", nargs="?", help="spec.json 路径")
    ap.add_argument("--out", default="vo.mp3", help="输出音轨（默认 vo.mp3）")
    ap.add_argument("--force", action="store_true", help="允许覆盖已存在的输出与 sidecar")
    ap.add_argument("--provider", default=DEFAULT_PROVIDER, choices=list(PROVIDERS),
                    help=f"合成引擎（默认 {DEFAULT_PROVIDER}）")
    ap.add_argument("--list-voices", action="store_true", help="列出可用音色")
    ap.add_argument("--locale", default="zh-CN", help="音色语言过滤（默认 zh-CN）")
    ap.add_argument("--workdir", default=None, help="临时目录（默认系统临时目录；不存在会自动创建）")
    # 下面两个是给插件用的窄接口：试听样本与能力探测都走同一条合成链路，
    # 保证「试听到的声音 == 成片里的声音」。
    ap.add_argument("--probe", action="store_true", help="只探测引擎是否可用，打印 JSON")
    ap.add_argument("--synth-one", action="store_true", help="只合成一句（试听用）")
    ap.add_argument("--voice", default=None, help="--synth-one 的音色 id")
    ap.add_argument("--text", default=None, help="--synth-one 的文本")
    ap.add_argument("--rate", default="+0%", help="--synth-one 的语速")
    ap.add_argument("--pitch", default="+0Hz", help="--synth-one 的音调")
    args = ap.parse_args()

    if args.probe:
        available, reason = probe_provider(args.provider)
        print(json.dumps({"available": available, "reason": reason}, ensure_ascii=False))
        return 0

    if args.list_voices:
        # 只有 edge 需要现场查官方清单（也就要确保 edge_tts 可用）；云端引擎是静态表。
        if args.provider == "edge":
            _ensure_deps()
        for name, gender, tags in asyncio.run(list_voices(args.provider, args.locale)):
            print(f"{name:32s} {gender:6s} {tags}")
        return 0

    if args.synth_one:
        if not args.text or not args.text.strip():
            ap.error("--synth-one 需要 --text")
        voice = args.voice or PROVIDER_DEFAULT_VOICE[args.provider]
        if args.provider == "edge":
            _ensure_deps()
        out = os.path.abspath(args.out)
        try:
            os.makedirs(os.path.dirname(out), exist_ok=True)
        except OSError as error:
            sys.exit(f"输出目录无法创建：{os.path.dirname(out)}（{error}）")
        tmp_fd, tmp = _new_temp_file(os.path.dirname(out), ".vo-", ".part")
        os.close(tmp_fd)
        try:
            synthesize(args.provider, args.text.strip(), voice, args.rate, args.pitch, tmp)
            if not os.path.exists(tmp) or os.path.getsize(tmp) == 0:
                raise ProviderError("合成结果为空")
            os.replace(tmp, out)
            _chmod_umask(out)
        except ProviderAuthError as error:
            sys.exit(f"试听合成失败：上游拒绝了 API Key（unauthorized）：{error}")
        except ProviderError as error:
            if str(error) == "no-credentials":
                sys.exit(no_credentials_hint(args.provider))
            sys.exit(f"试听合成失败：{error}")
        except Exception as error:
            # edge_tts 的网络错误不在 ProviderError 体系里：别把整段 traceback 甩给
            # 调用方（voice.js 只按退出码与一行说明判断成败）。
            sys.exit(f"试听合成失败：{type(error).__name__}: {error}")
        finally:
            try:
                os.remove(tmp)
            except OSError:
                pass
        print(json.dumps({"ok": True, "provider": args.provider, "voice": voice,
                          "bytes": os.path.getsize(out)}, ensure_ascii=False))
        return 0

    if not args.spec:
        ap.error("需要 spec.json（或用 --list-voices）")

    if not os.path.exists(args.spec):
        sys.exit(f"找不到 spec：{args.spec}")
    try:
        with open(args.spec, encoding="utf-8") as fh:
            raw_spec = json.load(fh)
    except json.JSONDecodeError as e:
        sys.exit(f"spec.json 不是合法 JSON：{e}")

    # 先把 spec 全量校验完（一次也不发 TTS 请求），再检查环境与输出路径。
    spec = validate_spec(raw_spec)

    for tool in ("ffmpeg", "ffprobe"):
        if not shutil.which(tool):
            sys.exit(f"缺少 {tool}，先安装（brew install ffmpeg / winget install ffmpeg）")

    out_path = os.path.abspath(args.out)
    out_side = out_path + ".json"
    if not args.force:
        if os.path.exists(out_path):
            sys.exit(f"输出已存在：{args.out}；确认覆盖时加 --force")
        if os.path.exists(out_side):
            sys.exit(f"sidecar 已存在：{args.out}.json；确认覆盖时加 --force")

    if spec["provider"] == "edge":
        _ensure_deps()

    try:
        os.makedirs(os.path.dirname(out_path), exist_ok=True)
    except OSError as e:
        sys.exit(f"输出目录无法创建：{os.path.dirname(out_path)}（{e}）")

    if args.workdir:
        try:
            os.makedirs(args.workdir, exist_ok=True)
        except OSError as e:
            sys.exit(f"--workdir 无法创建：{args.workdir}（{e}）")

    out_dir = os.path.dirname(out_path)
    out_tmp = None
    side_tmp = None
    side_fd = None
    work = None
    try:
        work = tempfile.mkdtemp(prefix="tts-", dir=args.workdir)
        metas = []
        total = spec["total_duration"]
        for index, seg in enumerate(spec["segments"], 1):
            sid = seg["id"]
            # 临时文件名用序号，id 只进日志/元数据：id 再怪也不会拼进路径。
            path = os.path.join(work, f"{index:03d}.mp3")
            synthesize_with_retry(index, sid, seg["text"], spec["provider"],
                                  spec["voice"], spec["rate"], spec["pitch"], path)
            try:
                dur = probe_duration(path)
            except Exception as error:
                sys.exit(f"第 {index} 句（id={sid}）生成的音频读不出时长：{type(error).__name__}: {error}\n"
                         "  建议：检查 ffprobe 是否可用，或换音色重跑")
            if dur < 0.2:
                sys.exit(f"第 {index} 句（id={sid}）音频只有 {dur:.2f}s（疑似空音频）："
                         "换音色重跑（tts.py --list-voices）")
            metas.append({
                "id": sid,
                "start": seg["start"],
                "text": seg["text"],
                "duration": dur,
                "end": round(seg["start"] + dur, 3),
                # 只记临时文件名（basename），sidecar 里不出现临时目录的绝对路径。
                "file": os.path.basename(path),
            })
            print(f"  {sid:6s} start={metas[-1]['start']:6.2f}s  dur={dur:5.2f}s  "
                  f"end={metas[-1]['end']:6.2f}s  {seg['text']}")

        # 重叠检查
        problems = []
        for a, b in zip(metas, metas[1:]):
            if a["end"] + spec["min_gap"] > b["start"]:
                problems.append(
                    f"{a['id']} 结束于 {a['end']:.2f}s，{b['id']} 起于 {b['start']:.2f}s"
                    f"（间隔不足 {spec['min_gap']}s）"
                )
        last_end = metas[-1]["end"] if metas else 0
        if last_end > total:
            problems.append(f"最后一句结束于 {last_end:.2f}s，超过总时长 {total:.2f}s")
        if problems:
            print("\n✗ 时间冲突，先改词或挪起点：", file=sys.stderr)
            for p in problems:
                print("  - " + p, file=sys.stderr)
            return 1

        # 混音：先写到同目录的随机独占临时文件，校验通过后再 os.replace，失败不会留下半条音轨。
        out_fd, out_tmp = _new_temp_file(out_dir, ".vo-", ".mp3.tmp")
        os.close(out_fd)
        cmd = ["ffmpeg", "-y", "-loglevel", "error"]
        for m in metas:
            cmd += ["-i", os.path.join(work, m["file"])]
        chains = []
        for idx, m in enumerate(metas):
            ms = int(round(m["start"] * 1000))
            chains.append(f"[{idx}:a]adelay={ms}|{ms}[a{idx}]")
        if len(metas) == 1:
            mix_in = "[a0]"
        else:
            mix_in = "".join(f"[a{idx}]" for idx in range(len(metas)))
        loud = spec["loudness"]
        tail = f"loudnorm=I={loud['I']}:TP={loud['TP']}:LRA=11"
        tail += f",apad=whole_dur={total:.3f}"
        if len(metas) == 1:
            chains.append(f"{mix_in}{tail}[out]")
        else:
            chains.append(f"{mix_in}amix=inputs={len(metas)}:normalize=0:duration=longest[mix];"
                          f"[mix]{tail}[out]")
        cmd += ["-filter_complex", ";".join(chains), "-map", "[out]",
                "-ar", "48000", "-ac", "2", "-c:a", "libmp3lame", "-b:a", "192k",
                "-f", "mp3", out_tmp]
        try:
            run(cmd)
        except subprocess.CalledProcessError as e:
            msg = (e.stderr or "").strip().splitlines()
            sys.exit("混音失败：" + (" / ".join(msg[-3:]) if msg else f"ffmpeg 退出码 {e.returncode}"))

        try:
            out_dur = probe_duration(out_tmp)
        except Exception as e:
            sys.exit(f"读不出混音产物时长：{type(e).__name__}: {e}")

        # 混音后长度校验：堵住「音轨被截断 / total_duration 写错」却 exit 0 的情况。
        diff = out_dur - total
        if abs(diff) > DUR_TOLERANCE:
            last = metas[-1]
            sys.exit(
                f"混音后时长 {out_dur:.2f}s 与 total_duration {total:.2f}s 相差 {diff:+.2f}s"
                f"（允许 ±{DUR_TOLERANCE}s）：最后一句 id={last['id']} 结束于 {last['end']:.2f}s。\n"
                "  检查 total_duration 是否写错，或某句过长把音轨撑长/被 apad 截断"
            )

        # 响度体检：正常路径用 loudnorm 归一，这里只实测并报告，不达标就明确警告。
        lufs, peak = measure_loudness(out_tmp)
        warnings = []
        if lufs is None:
            warnings.append("读不到整轨响度（ebur128 解析失败），请人工听一遍")
        else:
            if abs(lufs - loud["I"]) > LOUDNESS_TOLERANCE:
                warnings.append(f"整轨响度 {_fmt_db(lufs)} LUFS 偏离目标 {loud['I']} LUFS 超过 "
                                f"±{LOUDNESS_TOLERANCE}")
            if peak is None:
                warnings.append("读不到真峰（ebur128 解析失败）")
            elif peak > TRUE_PEAK_LIMIT:  # -inf（纯静音）不会命中这里
                warnings.append(f"真峰 {_fmt_db(peak)} dBFS 高于上限 {TRUE_PEAK_LIMIT} dBFS（有削波风险）")

        os.replace(out_tmp, out_path)
        out_tmp = None
        _chmod_umask(out_path)
        side = {
            "provider": spec["provider"],
            "voice": spec["voice"],
            "rate": spec["rate"],
            "pitch": spec["pitch"],
            "total_duration": total,
            # 只记 basename：sidecar 与音频同目录，写死绝对路径迁移时会失效。
            "output": os.path.basename(out_path),
            "output_duration": out_dur,
            "loudness": {"I": loud["I"], "TP": loud["TP"],
                         # ±inf 不是合法 JSON（Python 会写 -Infinity），落盘时换成 null
                         "measured_I": lufs if lufs is not None and math.isfinite(lufs) else None,
                         "measured_TP": peak if peak is not None and math.isfinite(peak) else None},
            "segments": metas,
        }
        side_fd, side_tmp = _new_temp_file(out_dir, ".vo-side-", ".json.tmp")
        with os.fdopen(side_fd, "w", encoding="utf-8") as f:
            side_fd = None
            json.dump(side, f, ensure_ascii=False, indent=1)
            f.write("\n")
        os.replace(side_tmp, out_side)
        side_tmp = None
        _chmod_umask(out_side)

        print(f"\n✓ 生成 {args.out}  {out_dur:.2f}s / total_duration {total:.2f}s")
        print(f"  响度 {_fmt_db(lufs)} LUFS（目标 {loud['I']} ±{LOUDNESS_TOLERANCE}）"
              f" / 真峰 {_fmt_db(peak)} dBFS（上限 {TRUE_PEAK_LIMIT}）")
        for warning in warnings:
            print(f"  ⚠ 响度体检未通过：{warning}（仅警告，请人工复查）", file=sys.stderr)
        print(f"  每句落点见 {args.out}.json")
        return 0
    finally:
        # 失败时也清掉半成品，避免下次被 --force 保护挡在门外。
        if side_fd is not None:
            try:
                os.close(side_fd)
            except OSError:
                pass
        for leftover in (out_tmp, side_tmp):
            if leftover is None:
                continue
            try:
                os.remove(leftover)
            except OSError:
                pass
        if work and not os.environ.get("KEEP_TTS_TMP"):
            shutil.rmtree(work, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
