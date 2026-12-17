# ear · 耳朵

麦克风听写。说一句话，识别成文字，当成一条用户消息投进会话。

**回话不归它管。** 想让回复被念出来，装 [嗓子 · GSV](../voice-gsv)，两个插件是一对（0.3.0 起「嘴巴」也已并进嗓子）。

## 装之前，三样东西缺一不可

### 一、Python 环境

需要一个装了这几样东西的 Python：

```
funasr              识别框架
sounddevice         录麦克风
soundfile           读写 wav
torch               模型推理
torchaudio          funasr 取特征要用；漏装的表现是第一次转写直接 500
kaldi-native-fbank  funasr 的 fbank 后端；跟 torchaudio 一起漏，同样是 500
```

用哪个 Python 都行，系统 Python 或虚拟环境都可以。**建议用虚拟环境**，别污染系统那个。

缺哪个包，回执里会直接给命令（0.1.4 起）——比如自检那行会写成：

```
[×] 自检失败：No module named 'torchaudio'（缺 Python 包 torchaudio。装依赖：
"C:\你的\python.exe" -m pip install -r "…\plugins\ear\requirements.txt"
或者照 README「装之前」那节手动装：funasr sounddevice soundfile torch torchaudio kaldi-native-fbank）
```

插件目录里有 `requirements.txt`，照那行抄就能装齐。

```bash
<你的python> -m pip install funasr sounddevice soundfile torch torchaudio kaldi-native-fbank
```

只装了 funasr 不够。`funasr` 的依赖里 `torchaudio` 和 `kaldi-native-fbank` 不一定会跟着装上——
它是可选依赖，漏了不报安装错，等第一次真转写才回 500，报错里写着 `No module named 'torchaudio'`
或者 `kaldi`。所以上面这行照抄，别省。

### 二、SenseVoice 模型

本插件用的是 **SenseVoiceSmall**（通义那个小模型，234M 参数）。模型文件不是 pip 装的，要单独下。

从 ModelScope 下载 `iic/SenseVoiceSmall`，拿到快照目录，把**放模型的那个目录**填进 `sensevoice_dir`。

判断填对了没有：那个目录里应该有 `model.pt`（或 `model.safetensors`）和 `configuration.json` 一类文件。**填到上一级不行，要填到直接含模型文件的那层。**

### 三、麦克风

Windows 上设备是按编号选的，不是按名字。`device` 填 `-1` 让系统自己挑，挑错了就手动指定。

查编号的方法：页面上有个「录音测试」，点一下能不能录到、波形有没有、识别结果对不对。不出声先看系统设置里这个程序有没有麦克风权限。

## 配置

```json
{
  "enabled": true,
  "auto_start": false,
  "python": "",
  "sensevoice_dir": "",
  "device": -1,
  "engine": "sensevoice",
  "stt_model": "",
  "language": "zh",
  "initial_prompt": "",
  "silence": 0.7,
  "max_len": 30,
  "target_session": "",
  "speak_reply": false,
  "auto_start_f9": false,
  "stop_f9_on_exit": true,
  "f9_hotkey": "F9",
  "f9_python": ""
}
```

| 字段 | 说明 |
|---|---|
| `python` | 跑边车的解释器。**填绝对路径**，别指望 PATH 里那个（Windows 上常常是商店占位符，跑起来只弹商店） |
| `sensevoice_dir` | 模型目录，见上面第二条 |
| `device` | 麦克风编号，`-1` 自动挑 |
| `engine` | 目前只有 `sensevoice` |
| `stt_model` | 可选。宿主「使用设置 → 语音转文字」里某条模型配置的 id（页面上那个下拉里选）。选了就把切出来的音频发给它（OpenAI 兼容 `/audio/transcriptions`），**不再加载本地 SenseVoice**；留空照旧走本地引擎 |
| `language` | 识别语言，`zh` / `en` / `ja` / `ko` / `yue`，也能填 `auto` |
| `initial_prompt` | 热词，逗号分隔。人名、项目名、专有名词填这儿，识别率会明显好一点 |
| `silence` | 静音多少秒算一句结束。太短会把一句话切碎，太长会等很久才出字 |
| `max_len` | 单句最长多少秒，超了强制截断。**SenseVoice 单次只吃约 30 秒，别设太大** |
| `target_session` | 识别出来的话投到哪个会话，空 = 当前会话。页面上选一条再按「固定」，就钉在它上面 |
| （行为）| 会话正在回复时**不丢这句话**，排进同一个队列，等那一轮说完再送进去。排队的句子数在 `ear_status` 里能看到 |
| `speak_reply` | 识别完拿到回复后，要不要调 `mouth_say` 念出来。**需要装嗓子** |
| `auto_start` | WhaleLife 起来时要不要自动拉起边车（加载模型要几十秒，所以默认关） |
| `auto_start_f9` / `stop_f9_on_exit` | F9 那个外部进程是否随 WhaleLife 起、随它关闭 |
| `f9_hotkey` | 全局热键，默认 F9 |
| `f9_python` | F9 进程用哪个解释器，空则找 `pythonw` |

> **三个已经删掉的字段**：`gsv_url`、`gsv_prompt_text`、`gsv_ref_audio` 是合并进嗓子之前留下的，**现在没有任何代码读**。默认值里已经去掉，磁盘那份也清过了。要是从旧版本升上来还看到它们，删掉就行，不影响运行。`model` 不算死字段——它传给边车 `--model`，只有 `whisper` 引擎会用，`sensevoice` 下不起作用。

## 两种用法

### 一、页面上开听

点「开始听」，边车拉起，模型加载几十秒，之后每说一句就投一条消息。点「停止听」收掉，连模型一起退出。

适合一次性的、要边看屏幕边说的场景。

### 二、F9 全局热键（推荐，仅 Windows）

**按住 F9 说话，松开识别。** 这个能在别的程序前面用——游戏里、浏览器里都行，不要求 WhaleLife 页面在前台。

它是个独立的小进程（`f9/hold_to_talk.py`），不是插件的一部分，因为网页抓不到系统级按键。页面上有「启动/停止」按钮。

想脱离页面自己起，就双击 `f9/start-f9.bat`。它按这个顺序找解释器：环境变量 `WHALELIFE_F9_PYTHON` → `data/config.json` 里的 `f9_python`，再退到 `python` → PATH 上的 `pythonw.exe` / `python.exe`。一个都找不到时它会直接告诉你去哪填，不会弹一个「Windows 找不到文件 'pythonw'」的空窗。

**它怎么把话交回来：写文件，不走网页端口。**

录好的 wav 放进插件的 `data/inbox/`，插件每 1.2 秒扫一次，认出人话就投进会话，处理完把文件删掉。这样做是为了解决三件事：

- 不碰网页端口，所以宿主把 `web.port` 设成 `0` 自己分配端口时也照常能用
- 不读宿主的网页密码——那个小进程只管录音，不碰管理凭据
- 目录本身属于启动它的那个实例，两个 WhaleLife 同时开着也不会投到另一个上去

`f9.json` 里的 `url` 留空就走这条路。这个文件（连同 `f9.log`）生成在插件自己的 `data/f9/` 下，不落在程序目录里——卸载时那两样跟着数据目录走，不会变成「说不清是谁的」文件。显式写了 http 地址才走 HTTP 投递，那种情况要自己填 `cookie`（形如 `whale=abc123`），脚本不会替你去读宿主配置。旧版本自动写进去的默认值 `http://127.0.0.1:9270`（以及带 `/ear`、`/plugins/ear/utter` 后缀的变体）按「没设」处理。

三点注意：

- **F9 是被独占的。** 启动期间游戏里也按不了 F9，别的程序也用不了。不想用了记得停掉
- 按下和松开各有一声轻提示，可以关
- F9 进程挂了不影响页面听写，两条路是分开的
- 投递靠的是一个文件，`ear_status` 会报「收件箱还有 N 句没处理」；一直不降就去看宿主日志里的「耳朵收件箱」

**同一个文件不会被处理两次。** 扫到先改名成 `xxx.wav.<进程号>.<序号>.claim` 再识别——改名是原子的，两个实例同时扫到也只有一个能抢到，另一个直接跳过。处理完先清空再删；删不掉就挪进 `data/inbox/dead/`，不会反复识别同一句。

`dead/` 不必无限长——里面只是清空过的空壳，留个名字做记录。超过 50 个或超过 7 天的会被清掉，十分钟最多扫一次、一次最多清 20 个，不让清理本身拖住收件。

**被 reload 打断的那一句不会丢。** 识别到一半插件被卸载，文件会还原回 `.wav`，下一次扫描重新做。万一进程是被硬杀的、还原没来得及，留下的 `.claim` 超过十分钟没人管会被新的实例捡回来。

**认领时间是按认领那一刻算的**，不是文件自己的修改时间。改名会把原文件的 mtime 一起带过来（拷来的旧录音就是"陈年"的），不刷一下，自己的活会被自己当过期抢回去。

## 页面

`/plugins/ear/`，两页：

- **耳朵** —— 上面那些字段、开始/停止听、录音测试、F9 启停、状态
- **嗓子** —— 装没装嗓子（工具名还是 `mouth_say`）、`speak_reply` 那个开关。没装时这几格是灰的

## 工具

| 工具 | 说明 |
|---|---|
| `ear_start` | 拉起边车开始听 |
| `ear_stop` | 停掉，连模型一起收 |
| `ear_status` | 边车在不在、引擎就绪没有、已经转了几句 |

## OpenAI 兼容的转写口（给别的插件用）

官方 QQ 私聊的「语音识别模型」只认 OpenAI 兼容协议（`openai-compatible`）的 `stt` 模型。宿主的 `/plugins` 路由要登录 cookie，插件之间发 HTTP 过不来，所以耳朵自己在回环上开了一个小口：

```text
POST http://127.0.0.1:9896/v1/audio/transcriptions   （multipart：file = wav，model 随便填）
  → {"text":"……"}
GET  http://127.0.0.1:9896/v1/models
```

端口在设置页「OpenAI 兼容接口端口」改，填 0 关掉；改完要重载耳朵。只绑 127.0.0.1，没有鉴权，不对外。这条口固定走本地边车，不吃上面那个「宿主语音转文字模型」的选择。

接法（宿主「模型服务」里把「耳朵 · 本地」那条改成 OpenAI 兼容）：

- 提供商「耳朵 · 本地」→ 协议 `openai-compatible`，地址 `http://127.0.0.1:9896/v1`
- 模型「耳朵 · 本地语音转文字」（类型 stt）不用动，「使用配置 → 语音转文字」仍绑它
- 官方 QQ 私聊的「语音识别模型」就能选到它了

## 已知短板

- **模型是 CPU 跑的**（边车固定 `device="cpu"`）。不占显存，17 倍实时够用，但显卡空着没用上
- 一次只吃约 30 秒音频，超了静默截断，不报错。实时听写靠 VAD 自然分段碰不到；要转长音频得自己先切
- 识别错字有两类：听错（同音字）和听懂错（术语）。热词能救前一半，后一半只能靠上下文
- 要求有麦克风；完整路径在 Windows 上验过。Linux 上边车（python3 + SenseVoice）能跑，`ear_start`/`ear_stop` 照常；**F9 全局热键只在 Windows 上做**，别的系统上启动会直接回「F9 全局热键只在 Windows 上做」
- F9 在全屏游戏里没实测过
- 投递后 1.5 秒内不返回结果时，页面只报「投递结果待确认」，实际成没成要看 `ear_status`。会话被删、会话忙这类当场失败会直接报出来

## 许可

MIT，见仓库根目录 LICENSE。
