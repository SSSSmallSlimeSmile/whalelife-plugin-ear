# -*- coding: utf-8 -*-
"""按住热键说话：全局热键 + 录音 + 投给 WhaleLife 的耳朵插件。

为什么要在插件外面：网页里的「按住说话」只在浏览器有焦点时收得到按键，
玩游戏时焦点在游戏窗口，浏览器一个键也收不到。要真正全局，就得有一个
常驻小进程，用 Windows 的 RegisterHotKey 独占那个键。

它自己不做识别，只负责录一段干净的话，POST 给 /plugins/ear/utter，
那边用同一套 SenseVoice/paraformer 引擎识别并投进会话。

用法：
    pythonw hold_to_talk.py            常驻
    python  hold_to_talk.py --probe    自检（不占热键，录 2 秒看能不能出声）

配置在 --data-dir 指定的目录（默认脚本同目录）里的 f9.json，第一次运行自动生成。
    插件拉起时会把它指到插件自己的 data/f9，这样卸载预览不会去盘问程序目录里的运行产物。
"""
from __future__ import annotations

import ctypes
import io
import json
import os
import re
import sys
import tempfile
import time
import urllib.error
import urllib.request
import wave
from ctypes import wintypes

HERE = os.path.dirname(os.path.abspath(__file__))


def _arg_value(name: str) -> str:
    argv = sys.argv
    for i, a in enumerate(argv):
        if a == name and i + 1 < len(argv):
            return argv[i + 1]
        if a.startswith(name + "="):
            return a.split("=", 1)[1]
    return ""


# 配置和日志放哪：默认脚本同目录，插件拉起时用 --data-dir 指到 data/f9。
# 放在插件的数据目录里，卸载时那两样跟着 data/ 一起走，不留程序目录里的孤儿文件。
DATA_DIR = os.path.normpath(_arg_value("--data-dir") or HERE)
CFG_PATH = os.path.join(DATA_DIR, "f9.json")
LOG_PATH = os.path.join(DATA_DIR, "f9.log")

DEFAULTS = {
    "hotkey": "F9",
    # 空 = 走收件箱：录音写进本插件目录的 data/inbox，插件自己扫到就识别投递。
    # 这条路不连网页端口，所以不存在「两个实例投错」和「读宿主密码」这两件事。
    "url": "",
    # 收件箱目录；空 = 本插件目录下的 data/inbox。
    "inbox": "",
    # 只有 url 非空、走 HTTP 投递时才用：形如 whale=abc123。脚本不自己去读宿主配置。
    "cookie": "",
    "min_seconds": 0.35,
    "max_seconds": 60,
    "sample_rate": 16000,
    "device": None,
    "beep": True,
    # 空 = 用 DATA_DIR 下的 f9.log；配置里写了固定路径才跟着那个。
}

VK = {
    **{f"F{i}": 0x6F + i for i in range(1, 13)},
    # 单个字母 / 数字。ui.ts 与 resolve-python.ps1 那两处的文法本来就收 [A-Z]|[0-9]，
    # 这里不收就等于同一个值三种说法：页面能存、这里起不来。
    **{chr(c): c for c in range(0x41, 0x5B)},
    **{chr(c): c for c in range(0x30, 0x3A)},
    # 只留 F1–F12 与单个字母 / 数字：ui.ts 和 resolve-python.ps1 的式子本来就只收这些，
    # 这里多收（HOME / PAUSE / INSERT …）就等于同一个值三种说法：页面存不进去、
    # 手改 f9.json 却能起来，谁也不知道最终用的是哪个键。
}

user32 = ctypes.windll.user32
kernel32 = ctypes.windll.kernel32
user32.RegisterHotKey.argtypes = [wintypes.HWND, ctypes.c_int, wintypes.UINT, wintypes.UINT]
user32.GetAsyncKeyState.argtypes = [ctypes.c_int]

WM_HOTKEY = 0x0312
MOD_NOREPEAT = 0x4000
HOTKEY_ID = 0xB0B

MODS = {"CTRL": 0x0002, "ALT": 0x0001, "SHIFT": 0x0004, "WIN": 0x0008}


def parse_hotkey(spec):
    """只认「修饰键 + 一个键」，修饰键不许重复。

    以前是宽松解析：`F9+F10` 取最后一个、`Ctrl+Ctrl+F9` 把重复的合并、
    `Bogus+F9` 把不认识的那段忽略掉——注册上去的键跟用户写的不是同一个，
    而屏幕上什么都不说。现在认不出就返回 (None, 0)，由调用方明确拒掉。
    """
    # 空格和制表符一起去掉：ui.ts / ps1 用的是 \s+，只删普通空格的话，
    # "C<TAB>trl+F9" 页面能存、这里却判成认不出。
    text = re.sub(r"\s+", "", str(spec or "")).upper()
    if not text:
        return None, 0
    parts = text.split("+")
    # 空段也算写错：Ctrl++F9 是明显的笔误，不能悄悄当成 Ctrl+F9。
    if any(not p for p in parts):
        return None, 0
    # 修饰键只能排在前面、最后一段必须是主键：F9+Ctrl 在另外两处都是拒的。
    *head, last = parts
    mods = 0
    seen = set()
    for p in head:
        if p not in MODS:
            return None, 0
        if p in seen:
            return None, 0
        seen.add(p)
        mods |= MODS[p]
    if last in MODS:
        return None, 0
    vk = VK.get(last)
    if vk is None:
        return None, 0
    return vk, mods


def plugin_hotkey_arg():
    return _arg_value("--plugin-hotkey")


def pick_hotkey(cfg: dict) -> str:
    """热键取哪一份：显式 --hotkey > f9.json 里用户自己改过的 > 插件页设置 > F9。

    两个入口（插件页拉起、f9\\start-f9.bat）必须给出同一个键，所以插件页那份
    设置由 --plugin-hotkey 传进来。但老用户在 f9.json 里手改过的 hotkey 仍然优先，
    不然升一次级他设的键就被顶回 F9 了。f9.json 里正好是默认值 F9 的
    不算「改过」，不参与优先级——否则插件页那份永远盖不过它。
    """
    explicit = (hotkey_arg() or "").strip()
    if explicit:
        return explicit
    saved = str(cfg.get("hotkey") or "").strip()
    if saved and saved.upper() != DEFAULTS["hotkey"].upper():
        return saved
    from_page = (plugin_hotkey_arg() or "").strip()
    if from_page:
        return from_page
    return DEFAULTS["hotkey"]


def hotkey_arg():
    return _arg_value("--hotkey")


def log(line: str, cfg: dict | None = None) -> None:
    path = (cfg or {}).get("log") or LOG_PATH
    try:
        with open(path, "a", encoding="utf-8") as fh:
            fh.write(f"{time.strftime('%Y-%m-%dT%H:%M:%S')} {line}\n")
    except (OSError, TypeError, ValueError) as exc:
        print(f"写 F9 日志失败：{exc}", file=sys.stderr)


def load_cfg() -> dict:
    cfg = dict(DEFAULTS)
    if os.path.exists(CFG_PATH):
        try:
            with open(CFG_PATH, "r", encoding="utf-8-sig") as fh:
                saved = json.load(fh)
            if not isinstance(saved, dict):
                raise ValueError("配置必须是 JSON 对象")
            saved.pop("log", None)  # 旧配置里记着旧的日志路径，搬过目录就成死路径了
            cfg.update(saved)
        except (OSError, ValueError) as exc:
            message = f"读取 f9.json 失败，使用默认值：{exc}"
            log(message, cfg)
            print(message, file=sys.stderr)
    else:
        try:
            os.makedirs(DATA_DIR, exist_ok=True)
            with open(CFG_PATH, "w", encoding="utf-8") as fh:
                json.dump(DEFAULTS, fh, ensure_ascii=False, indent=2)
        except OSError:
            pass
    return cfg


# 旧版本自动写进 f9.json 的默认投递地址。它们一律按「没设」处理，免得老配置
# 升级后照旧投到写死的 9270——动态端口、或者同时开着第二个实例时，那就是投错地方。
# 带路径后缀的写法（/ear、/plugins/ear/utter）是同一批老配置留下的，一起认。
LEGACY_URLS = (
    "http://127.0.0.1:9270",
    "http://127.0.0.1:9270/ear",
    "http://127.0.0.1:9270/plugins/ear/utter",
)


def is_legacy_url(url: str) -> bool:
    """是不是旧版那套写死的默认地址（允许带路径后缀）。"""
    u = (url or "").strip().rstrip("/")
    if not u:
        return False
    for item in LEGACY_URLS:
        base = item.rstrip("/")
        if u == base or u.startswith(base + "/"):
            return True
    return False


def inbox_dir(cfg: dict) -> str:
    """收件箱：本插件目录下的 data/inbox。

    放在插件目录里是有意的——这个目录本身就属于启动它的那个实例，
    所以两个 WhaleLife 同时开着，也不会投到另一个上去。
    """
    raw = str(cfg.get("inbox") or "").strip()
    path = os.path.normpath(raw or os.path.join(HERE, "..", "data", "inbox"))
    try:
        os.makedirs(path, exist_ok=True)
    except OSError as exc:
        raise RuntimeError(f"建不了收件箱 {path}：{exc}")
    return path


def target_of(cfg: dict) -> tuple:
    """投到哪儿。返回 (mode, 目标, 说明)。

    默认走收件箱：把 wav 写进插件目录，插件那边扫到就识别、投递。
    这条路不碰网页端口，也不碰宿主的网页密码——动态端口、多实例都对得上。

    只有 f9.json 里显式写了 url 才走 HTTP。旧版本自动写进去的那个默认值
    （http://127.0.0.1:9270）按「没设」处理，免得老配置升级后照旧投错端口。
    """
    url = str(cfg.get("url") or "").strip()
    if url and not is_legacy_url(url):
        return "http", url, "f9.json 里显式写了 url"
    box = inbox_dir(cfg)
    if url:
        return "inbox", box, f"f9.json 的 url 是旧版写死的默认地址 {url}，改走收件箱"
    return "inbox", box, "收件箱（默认，不连网页端口）"


def post_inbox(path: str, wav_bytes: bytes) -> str:
    """把这段录音放进收件箱。先写 .part 再改名，插件不会读到半截文件。"""
    name = f"f9-{int(time.time() * 1000)}-{os.getpid()}.wav"
    final = os.path.join(path, name)
    temp = final + ".part"
    try:
        with open(temp, "wb") as fh:
            fh.write(wav_bytes)
        os.replace(temp, final)
    except OSError as exc:
        try:
            os.remove(temp)
        except OSError:
            pass
        return f"写收件箱失败：{exc}"
    return f"已放进收件箱 {name}"


def cookie_of(cfg: dict) -> str:
    """走 HTTP 时才用。显式写在 f9.json 里，脚本自己不去读宿主配置。"""
    return str(cfg.get("cookie") or "").strip()


def post_wav(base: str, cookie: str, wav_bytes: bytes) -> str:
    req = urllib.request.Request(
        base.rstrip("/") + "/plugins/ear/utter",
        data=wav_bytes,
        headers={"Content-Type": "audio/wav", "Cookie": cookie},
        method="POST",
    )
    try:
        # Host recognition can take 240 seconds, followed by a 1.5-second delivery check.
        with urllib.request.urlopen(req, timeout=250) as res:
            payload = json.loads(res.read().decode("utf-8") or "{}")
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8", "replace")
        return f"HTTP {exc.code}: {body[:200]}"
    except (urllib.error.URLError, OSError, ValueError) as exc:
        return f"投递失败：{exc}"
    if not payload.get("ok"):
        return f"识别失败：{payload.get('error') or payload}"
    text = (payload.get("text") or "").strip()
    if text and payload.get("delivery") == "accepted":
        return f"投递结果待确认，可查看 ear_status：{text}"
    return text or (payload.get("detail") or "没听清说什么")


def to_wav(frames, rate: int) -> bytes:
    import numpy as np

    audio = np.concatenate(frames, axis=0) if frames else np.zeros((0, 1), dtype="int16")
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(rate)
        wf.writeframes(audio.astype("int16").tobytes())
    return buf.getvalue()


def recorder(rate: int, device):
    import numpy as np
    import sounddevice as sd

    frames: list = []
    state = {"recording": False}

    def callback(indata, _frames, _time, status):  # noqa: ANN001
        if state["recording"]:
            frames.append(indata.copy())

    stream = sd.InputStream(
        samplerate=rate, channels=1, dtype="int16", callback=callback, device=device
    )
    stream.start()
    return state, frames, stream, np


def _tone(freq: int, ms: int, rate: int = 22050, volume: float = 0.22):
    """短短的"嘀"一声，带淡入淡出，免得爆音。"""
    import numpy as np

    n = max(1, int(rate * ms / 1000))
    t = np.linspace(0.0, ms / 1000.0, n, endpoint=False)
    wave_data = np.sin(2 * np.pi * freq * t)
    fade = max(1, int(n * 0.25))
    wave_data[:fade] *= np.linspace(0.0, 1.0, fade)
    wave_data[-fade:] *= np.linspace(1.0, 0.0, fade)
    return (wave_data * volume * 32767).astype("int16")


def chime(kind: str) -> None:
    """按下高一点、松手低一点。放不出来就算了，不影响录音。"""
    try:
        import sounddevice as sd

        freq, ms = (1318, 70) if kind == "down" else (880, 95)
        sd.play(_tone(freq, ms), 22050, blocking=False)
    except Exception:  # noqa: BLE001
        pass


def probe(cfg: dict) -> int:
    """自检：不占热键，录两秒，看看麦克风通不通。"""
    import numpy as np
    import sounddevice as sd

    rate = int(cfg["sample_rate"])
    try:
        dev = cfg.get("device")
        dev = int(dev) if dev not in (None, "", "None") else None
        data = sd.rec(int(rate * 2), samplerate=rate, channels=1, dtype="int16", device=dev)
        sd.wait()
    except Exception as exc:  # noqa: BLE001
        print(f"[x] 录不了音：{exc}")
        return 1
    peak = int(np.abs(data).max()) if data.size else 0
    print(f"[+] 录了 2 秒，采样率 {rate}，峰值 {peak}")
    print("    峰值接近 0 说明麦克风没开权限或被静音。")
    return 0


def main() -> int:
    cfg = load_cfg()
    if "--probe" in sys.argv:
        return probe(cfg)

    name = pick_hotkey(cfg)
    vk, mods = parse_hotkey(name)
    if vk is None:
        # 三处同一个说法：插件页保存时硬拒（人就在跟前，能当场改）；
        # 走到这里说明是手改过的文件，降级到 F9 并说出来，不退出——
        # 退出的结果是 F9 整个不起，比换一个键更糟。
        fallback = DEFAULTS["hotkey"]
        print(
            f"热键写法不认识：{name}（只认 F1–F12、单个字母或数字，前面可加 Ctrl/Alt/Shift/Win，"
            f"修饰键不能重复，不能写两个键），这次按 {fallback} 起。",
            file=sys.stderr,
        )
        log(f"hotkey {name} 写法不认识，改用 {fallback}", cfg)
        name = fallback
        vk, mods = parse_hotkey(name)
        if vk is None:
            return 2

    mode, target, target_note = target_of(cfg)
    rate = int(cfg["sample_rate"])
    min_s = float(cfg["min_seconds"])
    max_s = float(cfg["max_seconds"])
    beep = bool(cfg.get("beep", True))

    if not user32.RegisterHotKey(None, HOTKEY_ID, MOD_NOREPEAT | mods, vk):
        log(f"hotkey {name} 已被占用，注册失败", cfg)
        print(f"{name} 已被别的程序占用，换一个键（改 f9.json 的 hotkey）。", file=sys.stderr)
        return 3
    log(f"hotkey {name} 已注册，投递 {target}（{target_note}）", cfg)

    state, frames, stream, np = recorder(rate, cfg.get("device"))
    msg = wintypes.MSG()

    try:
        while user32.GetMessageW(ctypes.byref(msg), None, 0, 0) != 0:
            if msg.message != WM_HOTKEY or msg.wParam != HOTKEY_ID:
                continue
            if state["recording"]:
                continue  # 按住会重复发 WM_HOTKEY，忽略
            frames.clear()
            if beep:
                chime("down")
            state["recording"] = True
            began = time.time()
            # WM_HOTKEY 只有按下，没有松开：轮询这个键的真实状态
            while user32.GetAsyncKeyState(vk) & 0x8000:
                if time.time() - began > max_s:
                    break
                time.sleep(0.02)
            state["recording"] = False
            if beep:
                chime("up")
            held = time.time() - began
            if held < min_s:
                log(f"skip too_short={held:.2f}s", cfg)
                continue
            wav_bytes = to_wav(frames, rate)
            if len(wav_bytes) < 2000:
                log("skip empty", cfg)
                continue
            if mode == "inbox":
                result = post_inbox(target, wav_bytes)
            else:
                cookie = cookie_of(cfg)
                if not cookie:
                    log("走 HTTP 但 f9.json 里没填 cookie，这条会 401；要么填 cookie，要么把 url 清空走收件箱", cfg)
                result = post_wav(target, cookie, wav_bytes)
            log(f"held={held:.2f}s -> {result}", cfg)
    finally:
        try:
            stream.stop()
            stream.close()
        except Exception:  # noqa: BLE001
            pass
        user32.UnregisterHotKey(None, HOTKEY_ID)
    return 0


if __name__ == "__main__":
    sys.exit(main())
