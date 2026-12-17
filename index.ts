/*! WhaleLife「耳朵」插件：麦克风 -> SenseVoice 边车 -> 投进会话。
 *
 * 麦克风采集与识别放在 Python 边车里（本机没有 Node 侧的等价库）。
 * 这边只管三件事：拉起、读 stdout、把每句话当一条用户消息送进会话。
 *
 * 默认闭嘴：auto_start 是 false，要用 ear_start 才开。
 */
import type { Context } from "../../core/context.ts";
import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { closeSync, constants, copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, truncateSync, unlinkSync, utimesSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";
import { normalizeHotkey, readBody, renderPage, sanitize } from "./ui.ts";

const HERE = dirname(fileURLToPath(import.meta.url));

/** 从 multipart/form-data 里取出 name="file" 的那一段音频。只认第一段 file。 */
function pickMultipartFile(buf: Buffer, contentType: string): Buffer | null {
  const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
  if (!m) return null;
  const boundary = "--" + (m[1] || m[2]).trim();
  const bs = Buffer.from(boundary);
  let idx = buf.indexOf(bs);
  while (idx >= 0) {
    const after = idx + bs.length;
    if (buf.subarray(after, after + 2).toString() === "--") break;
    const hEnd = buf.indexOf("\r\n\r\n", after);
    if (hEnd < 0) break;
    const header = buf.subarray(after, hEnd).toString("utf8");
    const next = buf.indexOf(bs, hEnd + 4);
    if (next < 0) break;
    let partEnd = next;
    if (buf[partEnd - 2] === 0x0d && buf[partEnd - 1] === 0x0a) partEnd -= 2;
    const dm = /name="([^"]*)"/i.exec(header);
    if (dm && dm[1] === "file") return buf.subarray(hEnd + 4, partEnd);
    idx = next;
  }
  return null;
}

/** 念话那套插件在哪一个上：新的是 voice-gsv（嗓子），老的 mouth 已经并进去了。
 *  返回插件 id，没有可用插件时返回 null。 */
function speechPlugin(): string | null {
  let disabled: string[] = [];
  try {
    const raw = readFileSync(join(HERE, "..", "..", "config", "plugins.json"), "utf8");
    const list = JSON.parse(raw)?.disabled;
    if (Array.isArray(list)) disabled = list;
  } catch { /* 首次安装还没生成 plugins.json，按没有停用列表处理 */ }
  const usable = (id: string) =>
    !!id && !disabled.includes(id) && existsSync(join(HERE, "..", id, "plugin.yaml"));

  // 先看宿主「使用配置 → 文字转语音」绑的那条：绑到本机插件（protocol 不是
  // openai-compatible / gemini 的，比如 voice-gsv / mouth）就认它；没绑或绑的是云端，
  // 再照旧按目录扫。
  try {
    const conf = JSON.parse(readFileSync(join(HERE, "..", "..", "config", "config.json"), "utf8"));
    const bound = conf?.model_bindings?.tts;
    if (bound) {
      const model = (conf?.models ?? []).find((m: any) => m?.id === bound && m?.type === "tts" && m.enabled !== false);
      const prov = model ? (conf?.providers ?? []).find((p: any) => p?.id === model.provider && p.enabled !== false) : null;
      const proto = String(prov?.protocol ?? "");
      if (proto && proto !== "openai-compatible" && !proto.startsWith("gemini")) {
        if (usable(proto)) return proto;
      }
    }
  } catch { /* config 读不到就退回目录扫 */ }

  for (const id of ["voice-gsv", "mouth"]) {
    if (usable(id)) return id;
  }
  return null;
}

const DEFAULTS = {
  python: "",
  script: join(HERE, "ear_sidecar.py"),
  device: 1,
  engine: "sensevoice",
  model: "base",
  /** 宿主「语音转文字」里选的那条模型配置 id；空 = 走本地边车引擎。 */
  stt_model: "",
  sensevoice_dir: "",
  language: "zh",
  initial_prompt: "勘，誊，astrbot，whalelife，Minecraft，ComfyUI，Lora，表情包，插件，麦克风",
  silence: 0.8,
  max_len: 30,
  /** 空 = 用当前会话。 */
  target_session: "",
  /** 回复完交给「嘴巴」插件念出来，默认不念。 */
  speak_reply: false,
  /** WhaleLife 启动时自动开始监听。 */
  auto_start: false,
  /** OpenAI 兼容的语音转文字口（给官方 QQ 私聊这类别的插件用）端口；0 = 关。127.0.0.1:port/v1/audio/transcriptions */
  stt_http_port: 9896,
  /** F9 扩展用哪个解释器；留空 = 用 python 同目录下的 pythonw.exe（不起黑窗口）。 */
  f9_python: "",
  /** WhaleLife 启动时把 F9 扩展一起拉起来。 */
  auto_start_f9: false,
  /** F9 扩展占用的全局热键：F9、F10、Ctrl+F9 这种写法。 */
  f9_hotkey: "F9",
  /**
   * 会话正在回复时，按 F9 说的这句话怎么办。
   * front = 插队，排到其它待办前面（priority 90）；back = 排队，排在后面（priority 10）。
   * 两种都等当前这一轮说完再进去——宿主明确不支持打断正在跑的那一轮。
   */
  queue_mode: "front",
  /** WhaleLife 退出时把 F9 扩展一起关掉。 */
  stop_f9_on_exit: true,
};

type Config = typeof DEFAULTS;

export async function apply(ctx: Context) {
  let saved: Partial<Config> | null = null;
  try {
    saved = (await ctx.config.read("config.json")) as Partial<Config> | null;
  } catch {
    saved = null;
  }
  let cfg: Config = { ...DEFAULTS, ...(saved ?? {}) };

  /** 每次开麦前重读一遍；正在听的边车不受影响，要停了重开才用新参数。 */
  const reload = async () => {
    try {
      const again = (await ctx.config.read("config.json")) as Partial<Config> | null;
      cfg = { ...DEFAULTS, ...(again ?? {}) };
    } catch {
      // 读不到就沿用旧值
    }
  };

  /** 把 ${ENV:NAME} 换成环境变量里的值，其余原样。 */
  const expand = (value: unknown): string => {
    const raw = typeof value === "string" ? value.trim() : "";
    const hit = /^\$\{ENV:([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(raw);
    return hit ? String(process.env[hit[1]] ?? "").trim() : raw;
  };

  /** 宿主「语音转文字」里选的那条模型配置。没选返回 null；选了但不可用就抛错。 */
  const sttTarget = (): { url: string; model: string; key: string; name: string } | null => {
    const id = String((cfg as any).stt_model ?? "").trim();
    if (!id) return null;
    const link = ctx.models.connection(id);
    if (link.type !== "stt") throw new Error(`「${link.name}」不是语音转文字类型的模型配置`);
    if (link.protocol === "ear") return null; // 宿主「使用配置」里耳朵自己那条：走本地边车
    if (link.protocol !== "openai-compatible") throw new Error(`「${link.name}」的协议是 ${link.protocol}，耳朵只认 OpenAI 兼容的 /audio/transcriptions`);
    return {
      url: String(link.base_url || "").replace(/\/+$/, ""),
      model: String(link.model || ""),
      key: expand(link.api_key),
      name: String(link.name || id),
    };
  };

  /** 边车参数里加的那两条（--stt_url / --stt_model）和给它的 key。
   *  选了但配置无效时不再静默退回本地：把原因带回去，跟开麦那条路一样明确报错。 */
  const sttSidecar = (): { args: string[]; env: Record<string, string>; error?: string } => {
    let stt: ReturnType<typeof sttTarget> = null;
    try {
      stt = sttTarget();
    } catch (error: any) {
      return { args: [], env: {}, error: String(error?.message ?? error) };
    }
    if (!stt) return { args: [], env: {} };
    // 无凭据的连接也要覆盖父进程可能留有的旧值。
    return { args: ["--stt_url", stt.url, "--stt_model", stt.model], env: { WHALELIFE_EAR_STT_KEY: stt.key } };
  };

  let child: ChildProcessWithoutNullStreams | null = null;
  let listening = false;
  let ready = false;
  let turns = 0;
  let pending = 0;
  let last = "";
  let lastError = "";
  let lastF9Error = "";
  let buf = "";

  /** 宿主给临时资料回合写的占位话，不是给人听的。 */
  const TRANSIENT_NOTE = "本轮使用了临时资料，完整回复不保存；实际动作及结果以已保存的工具回执为准。";

  /** 把一句话当用户消息投进会话。 */
  const deliver = async (text: string) => {
    const turn = ++turns;
    last = text;
    pending += 1;
    try {
      await reload();
      const { target_session, queue_mode, speak_reply } = cfg;
      const sessionId = target_session || (await ctx.sessions.current());
      const origin = { platform: "ear", action: "hold_to_talk" } as const;
      const input = { sessionId, text, origin };
      const reply = typeof ctx.sessions.enqueue === "function"
        ? await ctx.sessions.enqueue({ ...input, priority: queue_mode === "front" ? 90 : 10 })
        : await ctx.sessions.run(input);
      const replyText = String(reply ?? "").trim();
      ctx.logger.info(`耳朵回复 ${replyText.length} 字`);
      // 占位话不念；去掉之后还剩正事，才交给嘴巴。
      const speech = replyText.split(TRANSIENT_NOTE).join("").trim();
      // 回话交给「嘴巴」插件念。没装、被停用、或者开关关着，都只是不出声，不影响打字。
      if (speak_reply && speech) {
        try {
          const said: any = await ctx.tools.call(
            "mouth_say",
            { text: speech },
            { permission: "full", origin: { platform: "ear", action: "hold_to_talk" } } as any,
          );
          const note =
            said && typeof said === "object"
              ? said.ok === false
                ? `失败：${said.error ?? ""}`
                : String(said.result ?? "ok")
              : String(said);
          ctx.logger.info(`耳朵叫嘴巴念：${note}`);
        } catch (error: any) {
          ctx.logger.warn(`耳朵叫嘴巴念失败（嘴巴装了没？）：${error?.message ?? error}`);
        }
      }

      return { ok: true as const };
    } catch (error: any) {
      const message = error?.message ?? String(error);
      lastError = `#${turn} ${message}`;
      ctx.logger.warn(`耳朵投递失败：${lastError}`);
      return { ok: false as const, error: message };
    } finally {
      pending -= 1;
    }
  };

  /** F9 的收件箱。
   *  F9 那个小进程把录音写成 wav 丢进 data/inbox，这边扫到就识别、投递。
   *  这样它不用连网页端口、不用读宿主密码，也就不会在动态端口或者多实例时投错。 */
  const INBOX = join(HERE, "data", "inbox");
  /** 删不掉、挪不走的收件，放这儿，不再参与识别。 */
  const DEAD = join(INBOX, "dead");
  let inboxBusy = false;
  let inboxCount = 0;
  /** 认领序号 + 进程号：两个实例同时扫到同一句时，靠 rename 抢，只有一个能抢到。 */
  let claimSeq = 0;
  /** 旧认领至少等待十分钟，并确认持有进程已退出，才允许恢复。 */
  const STALE_CLAIM_MS = 10 * 60 * 1000;

  const inboxPending = () => {
    try {
      return readdirSync(INBOX).filter((n) => n.endsWith(".wav")).length;
    } catch {
      return 0;
    }
  };

  /** 认领名 → 原名。规则跟认领时那行拼法绑在一起，别单独改。 */
  const claimBase = (claim: string) => claim.replace(/\.\d+\.\d+\.claim$/, "");
  /** 认领后缀，带上进程号和序号。 */
  const claimName = (file: string) => `${file}.${process.pid}.${++claimSeq}.claim`;

  /** 把认领还原成原名（这段没处理完就退出，留给下一轮）。 */
  const unclaim = (claim: string, file: string): boolean => {
    try {
      if (existsSync(file)) throw new Error("同名收件已存在，保留认领供人工核对");
      renameSync(claim, file);
      return true;
    } catch (error) {
      ctx.logger.warn("耳朵还原收件失败：" + String(error));
      return false;
    }
  };

  /** 收尾：先清空再删。删不掉就挪进 dead。
   *  调用前必须改成 .done；清空、删除和挪 dead 全失败时也不再恢复或识别。 */
  const dropClaim = (claim: string, name: string) => {
    try {
      truncateSync(claim, 0);
    } catch (error) {
      ctx.logger.warn("耳朵清空收件失败：" + String(error));
    }
    try {
      rmSync(claim, { force: true });
      return;
    } catch (error) {
      ctx.logger.warn("耳朵删收件箱文件失败：" + String(error));
    }
    try {
      mkdirSync(DEAD, { recursive: true });
      renameSync(claim, join(DEAD, name + "." + Date.now()));
      ctx.logger.warn("耳朵把删不掉的文件挪进 dead：" + name);
    } catch (error2) {
      ctx.logger.warn("耳朵挪 dead 也失败：" + String(error2));
    }
  };

  /** dead 里只是清空过的空壳，留个名字做记录就够，不必无限长。
   *  十分钟最多扫一次，一次最多清 DEAD_PRUNE_BATCH 个，别让清理本身拖住收件。 */
  const DEAD_KEEP = 50;
  const DEAD_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
  const DEAD_PRUNE_BATCH = 20;
  let deadPrunedAt = 0;
  const pruneDead = () => {
    const now = Date.now();
    if (now - deadPrunedAt < 10 * 60 * 1000) return;
    deadPrunedAt = now;
    let names: string[] = [];
    try { names = readdirSync(DEAD); } catch { return; }
    if (!names.length) return;
    const items = names.map((n) => {
      let t = 0;
      try { t = statSync(join(DEAD, n)).mtimeMs; } catch { /* 刚被别的实例删掉 */ }
      return { n, t };
    }).sort((a, b) => b.t - a.t);
    const doomed = items
      .filter((one, i) => i >= DEAD_KEEP || (one.t > 0 && now - one.t > DEAD_MAX_AGE_MS))
      .slice(0, DEAD_PRUNE_BATCH);
    let gone = 0;
    for (const one of doomed) {
      try { rmSync(join(DEAD, one.n), { force: true }); gone += 1; }
      catch (error) { ctx.logger.warn("耳朵清理 dead 失败：" + String(error)); }
    }
    if (gone) ctx.logger.info(`耳朵清掉 ${gone} 个 dead 残留（只留最近 ${DEAD_KEEP} 个、7 天内）`);
  };

  /** 只恢复持有进程已退出的旧认领；存活或无法确认的持有者一律不抢。 */
  const recoverStaleClaims = () => {
    let names: string[] = [];
    try {
      names = readdirSync(INBOX).filter((n) => n.endsWith(".claim"));
    } catch {
      return;
    }
    const now = Date.now();
    for (const n of names) {
      const claim = join(INBOX, n);
      if (!/\.wav\.\d+\.\d+\.claim$/.test(n)) continue;
      let info;
      try { info = statSync(claim); } catch { continue; }
      const t = info.mtimeMs;
      if (t && now - t < STALE_CLAIM_MS) continue;
      const owner = Number(/\.(\d+)\.\d+\.claim$/.exec(n)![1]);
      try { process.kill(owner, 0); continue; }
      catch (error: any) { if (error?.code !== "ESRCH") continue; }
      if (info.isFile() && info.size === 0) {
        try { renameSync(claim, claim + ".done"); dropClaim(claim + ".done", n); }
        catch (error) { ctx.logger.warn("耳朵收尾空认领失败：" + String(error)); }
        continue;
      }
      const back = claimBase(claim);
      if (existsSync(back)) continue;
      try {
        renameSync(claim, back);
        ctx.logger.warn("耳朵捡回一个没人管的认领：" + n);
      } catch (error) {
        ctx.logger.warn("耳朵捡回认领失败：" + String(error));
      }
    }
  };

  const drainInbox = async () => {
    if (inboxBusy) return;
    inboxBusy = true;
    try {
      let names: string[] = [];
      try {
        recoverStaleClaims();
        pruneDead();
        names = readdirSync(INBOX).filter((n) => n.endsWith(".wav"));
      } catch {
        return; // 目录还没建，等 F9 那边写第一句
      }
      if (!names.length) return;
      const batch = names
        .map((n) => ({ n, t: statSync(join(INBOX, n), { throwIfNoEntry: false })?.mtimeMs ?? 0 }))
        .sort((a, b) => a.t - b.t)
        .slice(0, 4);
      for (const item of batch) {
        if (ctx.signal.aborted) return; // 正在卸载，剩下的留给下一轮
        const file = join(INBOX, item.n);
        const claim = claimName(file);
        // 认领：rename 是原子的，两个实例同时扫到也只有一个能拿到。
        try {
          renameSync(file, claim);
        } catch {
          continue; // 被另一个实例抢走了，或者已经不在了
        }
        // 改名会把原文件的 mtime 一起带过来（F9 写的新录音还好，拷来的旧文件就成"陈年认领"了）。
        // 认领时间要按现在算，不然自己的活会被自己当过期抢回去。
        try {
          const now = new Date();
          utimesSync(claim, now, now);
        } catch (error) {
          ctx.logger.warn("耳朵刷认领时间失败：" + String(error));
        }

        let text = "";
        try {
          const r = await recognize(claim);
          if (!r.ok) {
            lastError = "收件箱 " + item.n + "：" + r.error;
            ctx.logger.warn("耳朵识别失败：" + lastError);
          } else {
            text = String(r.text ?? "").trim();
            if (!text) ctx.logger.info("耳朵收件箱 " + item.n + "：没听清说什么");
            else ctx.logger.info("耳朵收件箱 " + item.n + "：" + text);
          }
        } catch (error: any) {
          lastError = "收件箱 " + item.n + "：" + (error?.message ?? String(error));
          ctx.logger.warn("耳朵处理收件失败：" + lastError);
        }

        // 这一轮已经被卸载：别投递（新实例会重新扫到），把文件还回去。
        if (ctx.signal.aborted) {
          unclaim(claim, file);
          return;
        }

        // 不能 await：enqueue 要等当前这一轮跑完才 resolve，一 await 就卡在这儿，
        // 收件箱后面的句子全堵着，文件也删不掉。投递自己会记 lastError。
        // 先持久化终态；清空、删除和挪 dead 全失败也不会重新识别或投递。
        const done = claim + ".done";
        try { renameSync(claim, done); }
        catch (error) {
          ctx.logger.warn("耳朵无法标记收件完成，未投递：" + String(error));
          continue;
        }
        if (text) void deliver(text);
        inboxCount += 1;
        dropClaim(done, item.n);
      }
    } finally {
      inboxBusy = false;
    }
  };

  const inboxTimer = setInterval(() => {
    if (ctx.signal.aborted) return;
    void drainInbox();
  }, 1200);
  ctx.signal.addEventListener("abort", () => clearInterval(inboxTimer));

  const handleLine = async (line: string) => {
    const s = line.trim();
    if (!s) return;
    let msg: any;
    try {
      msg = JSON.parse(s);
    } catch {
      // 边车偶尔会往 stdout 漏非 JSON 的行，跳过就行
      return;
    }
    if (msg.event === "ready") {
      ready = true;
      ctx.logger.info(`耳朵就绪：引擎 ${msg.engine}，阈值 ${msg.threshold}`);
      return;
    }
    if (msg.event === "selftest") {
      ctx.logger.info(`耳朵自检：${msg.ok ? "通过" : "失败 " + (msg.error ?? "")}`);
      return;
    }
    if (msg.event === "error") {
      lastError = String(msg.error ?? "边车初始化失败");
      ctx.logger.warn(`耳朵边车出错：${lastError}`);
      return;
    }
    if (msg.event === "closed") {
      listening = false;
      ready = false;
      return;
    }
    if (msg.event === "utterance" && typeof msg.text === "string") {
      await deliver(msg.text);
    }
  };

  const start = async () => {
    if (child) return { ok: false as const, reason: "已经在听了" };
    await reload();
    if (child) return { ok: false as const, reason: "已经在听了" };
    if (ctx.signal.aborted) return { ok: false as const, reason: "插件正在停止" };
    if (!cfg.python) return { ok: false as const, reason: "没填 Python 解释器" };
    let stt: ReturnType<typeof sttTarget> = null;
    try {
      stt = sttTarget();
    } catch (error: any) {
      return { ok: false as const, reason: `语音转文字模型配置有问题：${error?.message ?? error}` };
    }
    const args = [
      cfg.script,
      "--start",
      "--device", String(cfg.device),
      "--engine", String(cfg.engine),
      "--model", String(cfg.model),
      "--sensevoice_dir", String(cfg.sensevoice_dir),
      "--language", String(cfg.language),
      "--initial_prompt", String(cfg.initial_prompt),
      "--silence", String(cfg.silence),
      "--max_len", String(cfg.max_len),
      ...(stt ? ["--stt_url", stt.url, "--stt_model", stt.model] : []),
    ];
    const c = spawn(cfg.python, args, {
      cwd: HERE,
      windowsHide: true,
      env: { ...process.env, PYTHONIOENCODING: "utf-8", PYTHONUNBUFFERED: "1", WHALELIFE_EAR_STT_KEY: stt?.key ?? "" },
    }) as ChildProcessWithoutNullStreams;
    child = c;
    listening = true;
    ready = false;
    buf = "";

    c.stdout.setEncoding("utf8");
    c.stdout.on("data", (chunk: string) => {
      buf += chunk;
      let idx: number;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        void handleLine(line);
      }
    });
    c.stderr.setEncoding("utf8");
    c.stderr.on("data", (chunk: string) => {
      const text = String(chunk).trim();
      if (text) ctx.logger.info(`[ear] ${text.slice(0, 400)}`);
    });
    const reset = () => {
      if (child !== c) return;
      child = null;
      listening = false;
      ready = false;
    };
    c.stdin.on("error", (error) => {
      ctx.logger.warn(`耳朵边车 stdin 出错：${error.message}`);
    });
    c.on("exit", (code) => {
      ctx.logger.info(`耳朵边车退出，code=${code}`);
      reset();
    });
    return new Promise<{ ok: true; pid: number | null } | { ok: false; reason: string }>((resolve) => {
      c.on("error", (error) => {
        lastError = error.message;
        ctx.logger.warn(`耳朵边车出错：${lastError}`);
        if (c.pid === undefined) reset();
        resolve({ ok: false, reason: lastError });
      });
      c.once("spawn", () => {
        const pid = c.pid ?? null;
        ctx.logger.info(`耳朵拉起，pid=${pid}`);
        resolve({ ok: true, pid });
      });
    });
  };

  const stop = async () => {
    const c = child;
    if (!c) return { ok: false, reason: "没在听" };
    try {
      c.stdin.write("quit\n");
    } catch {}
    await new Promise((r) => setTimeout(r, 1500));
    if (child === c) {
      try {
        c.kill();
      } catch {}
    }
    return { ok: true };
  };

  ctx.tools.register({
    name: "ear_start",
    description: "开始听麦克风：拉起识别边车，把每句话当成一条用户消息投进会话。加载模型要几十秒。",
    schema: { type: "object", properties: {} },
    danger: "ask",
    run: async () => {
      const r = await start();
      if (!r.ok) return `没做：${r.reason}`;
      return `耳朵开了（边车 pid=${r.pid ?? "?"}）。模型加载几十秒，就绪后每说一句话都会被投进会话。`;
    },
  });

  ctx.tools.register({
    name: "ear_stop",
    description: "停止听麦克风，边车连模型一起收掉。",
    schema: { type: "object", properties: {} },
    danger: "ask",
    run: async () => {
      const r = await stop();
      if (!r.ok) return `没做：${r.reason}`;
      return "耳朵收了，麦克风关了。";
    },
  });

  ctx.tools.register({
    name: "ear_status",
    description: "看耳朵状态：边车在不在、引擎就绪没有、已经转了几句。",
    schema: { type: "object", properties: {} },
    danger: "safe",
    run: async () => {
      const parts = [
        listening ? (ready ? "在听（引擎已就绪）" : "在听（模型还在加载）") : "闭嘴",
        `已转 ${turns} 句`,
      ];
      if (pending) parts.push(`处理中（含排队）${pending} 句`);
      if (last) parts.push(`最后一句：${last}`);
      if (lastError) parts.push(`上次出错：${lastError}`);
      if (child?.pid) parts.push(`pid=${child.pid}`);
      const waiting = inboxPending();
      if (waiting) parts.push(`收件箱还有 ${waiting} 句没处理`);
      if (inboxCount) parts.push(`收件箱已处理 ${inboxCount} 句`);
      return parts.join("｜");
    },
  });

  // —— F9 全局热键扩展：由插件拉起/收掉，跟 WhaleLife 同生共死 ——
  const f9Script = join(HERE, "f9", "hold_to_talk.py");
  /** F9 的配置和日志放这儿：data/f9。以前放在程序目录 f9/ 下，
   *  卸载预览会问「这两样是谁的」，答不上来就不让卸。 */
  const f9Data = join(HERE, "data", "f9");
  let f9Child: ReturnType<typeof spawn> | null = null;
  let f9StartedAt = 0;

  /** 迁移只许一个入口做。两个入口（插件页、f9\\start-f9.bat）同时跑时，
   *  「先查存在再写」没有排他保证：两边都过了检查，就写同一个目标，
   *  而 copyFile -Force 是覆盖式的，两败俱伤。
   *
   *  用 data/f9/.migrate.lock 排他创建当锁；抢不到就这次跳过，原件留着，
   *  下次还会迁——比两边一起动手安全。锁超过 60 秒算陈旧（进程被杀留下的）。 */
  const MIGRATE_LOCK = join(f9Data, ".migrate.lock");
  /** 同步睡一小会儿。只在启动 F9 这条路上用，最多占几百毫秒。 */
  const sleepSync = (ms: number) => {
    try {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    } catch {
      // 不支持就干脆不睡，退化成快速重试
    }
  };
  /** 迁移最多几百毫秒，但大日志也可能慢；留 5 分钟才算陈旧，
   *  并且每处理一个文件就续一次期。太短的话，一个还在跑的迁移会被别人抢走。 */
  const MIGRATE_LOCK_STALE_MS = 300_000;

  const acquireMigrateLock = (): { fd: number; token: string } | null => {
    // 两个入口几乎同时启动时，先到的那个几毫秒就迁完了。所以被占时等一等，
    // 别立刻放弃——一放弃，helper 就会在 data/f9 里生成一份默认 f9.json，
    // 旧设置下次只能被归档到 legacy，用户看着像丢了。
    for (let attempt = 0; attempt < 6; attempt++) {
      if (attempt > 0) sleepSync(40);
      try {
        const fd = openSync(MIGRATE_LOCK, "wx");
        // 写上自己的标记。释放时只删自己那份——否则 A 超时、B 抢走锁、
        // A 干完把 B 的锁删了，第三个入口就能在 B 还在搬的时候插进来。
        const token = `${process.pid}-${Math.random().toString(16).slice(2, 10)}`;
        writeSync(fd, token);
        return { fd, token };
      } catch (error: any) {
        // PowerShell 那边是 FileShare::None 打开的，Node 这边 wx 去碰它给出的是
        // EBUSY / EACCES / EPERM，不是 EEXIST。几种都算「有人拿着」，
        // 只认 EEXIST 会把正常占用当成故障，F9 直接起不来。
        const code = error?.code;
        if (code !== "EEXIST" && code !== "EACCES" && code !== "EPERM" && code !== "EBUSY") throw error;
        try {
          if (Date.now() - statSync(MIGRATE_LOCK).mtimeMs > MIGRATE_LOCK_STALE_MS) {
            unlinkSync(MIGRATE_LOCK);
            continue;
          }
        } catch {
          continue;
        }
        return null;
      }
    }
    return null;
  };

  /** 把旧位置（f9/f9.json、f9/f9.log）搬到 data/f9 下，老用户不用重新设置。
   *  配置里那个 log 字段记的是绝对路径，搬完是死路径，顺手删掉。
   *
   *  三条纪律：
   *   - 一把锁，两个入口同一时刻只有一个能迁
   *   - 归档目标排他创建（COPYFILE_EXCL），撞名换名重试，绝不覆盖别人那份归档
   *   - 首次迁移先写同目录临时文件、确认落地再 rename 发布：写一半失败只留一个
   *     .tmp 残片（会被清掉），不会留下半份「正式配置」——那种残片下次会被当真，
   *     把好的原件归档走，用户原设置就没了。 */
  const migrateF9Data = () => {
    const moved: string[] = [];
    const archived: string[] = [];
    const failed: string[] = [];
    try {
      mkdirSync(f9Data, { recursive: true });
    } catch (error: any) {
      return { moved, archived, failed, error: error?.message ?? String(error) };
    }
    let lock: { fd: number; token: string } | null;
    try {
      lock = acquireMigrateLock();
    } catch (error: any) {
      return { moved, archived, failed, error: error?.message ?? String(error) };
    }
    if (lock === null) {
      ctx.logger.info("另一个入口正在迁移 F9 配置，这次跳过，原件留着下次再迁");
      return { moved, archived, failed, skipped: true };
    }
    const legacy = join(f9Data, "legacy");
    const stampOf = () => {
      // 时间戳用本地时间，跟 f9\resolve-python.ps1 那条路一致（同一个文件名格式），
      // 不然同一台机器上两个入口归档出来的名字差八小时，看着像两个人干的。
      const d = new Date();
      const pad = (n: number) => String(n).padStart(2, "0");
      return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
    };
    /** 排他归档：目标已存在就换个名字再来，永不覆盖别人那份。 */
    // 目标"存在"不等于"完整"：上一次发布在复制途中被掐掉，会留下一份半截文件。
    // 只按 exists 判，下次启动就会把好端端的原件归档走，helper 再读这份残片 → 设置看着像被重置。
    const usableDataFile = (path: string, name: string): boolean => {
      try {
        if (name === "f9.json") {
          const v = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
          // 数组、字符串也能被 typeof 判成 object / 可解析，但 helper 只认字典；
          // 这里放宽就等于把残片当完好件，原件会被归档走。
          return !!v && typeof v === "object" && !Array.isArray(v);
        }
        return statSync(path).size > 0;
      } catch {
        return false;
      }
    };

    // 只复制、不删。调用方确认返回后自己删原件。
    // tag 标出"这份是被判定成残片的那份"，跟正常归档分开，翻 legacy 时认得出。
    // 备份这动作不参与判定：判定本来只是"尽量"（PS 5.1 的 ConvertFrom-Json 比
    // 标准宽，helper 是 Python、拒得更严），所以只要文件接下来会被删，就先备份。
    // 最坏多一份用不上的副本，用户设置不会没。
    const archiveExclusive = (from: string, name: string, tag?: string): string => {
      mkdirSync(legacy, { recursive: true });
      const stamp = stampOf();
      const srcSize = statSync(from).size;
      for (let attempt = 0; attempt < 5; attempt++) {
        const suffix = attempt === 0 ? "" : `-${Math.random().toString(16).slice(2, 8)}`;
        const dest = join(legacy, `${name}.${stamp}${tag ? `.${tag}` : ""}${suffix}`);
        try {
          copyFileSync(from, dest, constants.COPYFILE_EXCL);
          // 复制同步返回不等于能放心删原件：目标没生成、或源非空而目标是 0 字节，
          // 都说明这次备份不算数，原件得留着。
          if (!existsSync(dest)) throw new Error("归档没有落地");
          if (srcSize > 0 && statSync(dest).size === 0) throw new Error("归档文件是空的");
          return dest;
        } catch (error: any) {
          if (error?.code !== "EEXIST") throw error;
        }
      }
      throw new Error("归档换了 5 个名字都撞上了");
    };
    try {
      for (const name of ["f9.json", "f9.log"]) {
        // 每处理一个文件续一次期：大日志搬得慢，别让另一个入口按 mtime 判它陈旧。
        try {
          const now = new Date();
          utimesSync(MIGRATE_LOCK, now, now);
        } catch {}
        const from = join(HERE, "f9", name);
        if (!existsSync(from)) continue;
        const to = join(f9Data, name);
        if (existsSync(to) && !usableDataFile(to, name)) {
          // 先清残片再谈"目标已存在"，否则下面那一支会把完好的原件归档掉。
          // 删不掉就别往下走：宁可这次不起，也不能拿残片顶掉原件。
          // 删之前先无条件备份。判定可能是判宽的，真判错了，
          // 用户还能从 legacy 里那份 .leftover 找回来。
          try {
            const keep = archiveExclusive(to, name, "leftover");
            unlinkSync(to);
            ctx.logger.warn(`data/f9 里的 ${name} 是上次没写完的残片，已清掉重来（备份在 ${keep}）`);
          } catch (error: any) {
            failed.push(name);
            ctx.logger.warn(`data/f9 里的 ${name} 看着是残片，备份或删除没成，原件留着：${error?.message ?? error}`);
            continue;
          }
        }
        if (existsSync(to)) {
          // data/f9 里已经有同名文件：不能覆盖，也不能把它留在程序目录——
          // 留一份在那儿，卸载预览就问「这个文件是谁的」，答不上来就卸不掉。
          try {
            const dest = archiveExclusive(from, name);
            if (!existsSync(dest)) throw new Error("归档没有落地");
            unlinkSync(from);
            archived.push(name);
          } catch (error: any) {
            failed.push(name);
            ctx.logger.warn(`F9 旧文件归档失败，仍留在程序目录：${from} —— ${error?.message ?? error}`);
          }
          continue;
        }
        const tmp = join(f9Data, `.${name}.tmp-${Math.random().toString(16).slice(2, 8)}`);
        try {
          if (name === "f9.json") {
            const old = JSON.parse(readFileSync(from, "utf8").replace(/^\uFEFF/, ""));
            delete old.log;
            writeFileSync(tmp, JSON.stringify(old, null, 2) + "\n", "utf8");
          } else {
            copyFileSync(from, tmp);
          }
          if (!existsSync(tmp) || statSync(tmp).size === 0) throw new Error("临时文件没写成");
          // 发布不能用 rename：Node 在 Windows 上 rename 会覆盖已存在的目标
          // （libuv 传的是 MOVEFILE_REPLACE_EXISTING）。两个入口撞上时，
          // 后一个会悄悄盖掉前一个刚发布的文件。
          // 硬链接是原子的：目标已存在就 EEXIST，而且不会出现「写了一半」的中间态。
          // 只在同卷同目录内可用，不成就退回排他复制（那条会留下残片的可能，
          // 由上面 usableDataFile 那一段兜住）。
          try {
            linkSync(tmp, to);
          } catch (error: any) {
            if (error?.code === "EEXIST") throw error;
            copyFileSync(tmp, to, constants.COPYFILE_EXCL);
          }
          unlinkSync(tmp);
          unlinkSync(from);
          moved.push(name);
        } catch (error: any) {
          try { unlinkSync(tmp); } catch {}
          if (!existsSync(from)) {
            // 另一个入口在我们写临时文件的这会儿把原件搬走了——不重复处理
            failed.push(name);
            ctx.logger.warn(`F9 旧文件 ${name} 迁移到一半被另一个入口接手，原件已不在了`);
            continue;
          }
          if (existsSync(to)) {
            // 目标被抢先发布，退到归档分支
            try {
              const dest = archiveExclusive(from, name);
              unlinkSync(from);
              archived.push(name);
            } catch (inner: any) {
              failed.push(name);
              ctx.logger.warn(`F9 旧文件归档失败，仍留在程序目录：${from} —— ${inner?.message ?? inner}`);
            }
            continue;
          }
          failed.push(name);
          ctx.logger.warn(`F9 旧文件搬不动：${from} —— ${error?.message ?? error}`);
        }
      }
    } finally {
      // 先放句柄：readFile 要再开一次，共享方式不同的话会撞。
      try { closeSync(lock.fd); } catch {}
      try {
        // 只删自己的锁。读不到（别人已经删了）就不动。
        if (readFileSync(MIGRATE_LOCK, "utf8").trim() === lock.token) unlinkSync(MIGRATE_LOCK);
      } catch {}
    }
    if (moved.length) ctx.logger.info("F9 数据已搬到 data/f9：" + moved.join("、"));
    if (archived.length) ctx.logger.info("F9 旧文件与 data/f9 同名，已归档到 legacy：" + archived.join("、"));
    return { moved, archived, failed };
  };

  /** python.exe → 同目录 pythonw.exe；找不到就退回原样。 */
  const f9Interpreter = () => {
    if (cfg.f9_python) return cfg.f9_python;
    const p = String(cfg.python || "");
    if (!p) return "pythonw";
    const w = p.replace(/python\.exe$/i, "pythonw.exe");
    return w !== p && existsSync(w) ? w : p;
  };

  const f9Start = async (): Promise<{ ok: boolean; reason?: string; pid?: number | null; python?: string }> => {
    if (process.platform !== "win32") {
      return { ok: false, reason: `F9 全局热键只在 Windows 上做（当前 ${process.platform}）。麦克风用 ear_start 听就行` };
    }
    if (f9Child) return { ok: false, reason: "已经在跑了" };
    await reload();
    if (f9Child) return { ok: false, reason: "已经在跑了" };
    if (ctx.signal.aborted) return { ok: false, reason: "插件正在停止" };
    if (!existsSync(f9Script)) return { ok: false, reason: "脚本不在：" + f9Script };
    const mig = migrateF9Data();
    if (mig.error) return { ok: false, reason: "建不了数据目录：" + mig.error };
    // 跳过和失败都不能继续往下走：helper 一起来就在 data/f9 里写一份默认 f9.json，
    // 下次迁移时 data/f9 已有同名，用户真正的那份只能被归档进 legacy——
    // 表现就是「设置莫名其妙被重置了」。宁可这次不起，让他再点一次。
    if (mig.skipped) {
      return { ok: false, reason: "另一个入口正在迁移 F9 配置，过几秒再点一次" };
    }
    if (mig.failed.length) {
      return {
        ok: false,
        reason: `f9\\ 里的 ${mig.failed.join("、")} 没搬走（多半被别的程序占着）。先把它删掉或挪进 data\\f9 再开——不然 helper 会在 data/f9 新建一份默认配置，把你原来的设置顶成归档`,
      };
    }
    const exe = f9Interpreter();
    try {
      // 热键校验在这里只降级不拒绝：配置写坏了她还得能用。
      // 不传 --plugin-hotkey（而不是硬塞 F9）：helper 按 f9.json 手改值 > 插件页 > F9
      // 的顺序挑，start-f9.bat 那条入口也是这么走的，两条路给出的键才是同一个。
      // 保存那一头仍然是硬拒。
      const savedHotkey = normalizeHotkey(cfg.f9_hotkey);
      if (!savedHotkey) ctx.logger.warn(`F9 热键写法不认识：${JSON.stringify(cfg.f9_hotkey)}，交给 helper 按 f9.json / 默认 F9 挑`);
      const f9Args = [f9Script];
      if (savedHotkey) f9Args.push("--plugin-hotkey", savedHotkey);
      f9Args.push("--data-dir", f9Data);
      const c = spawn(exe, f9Args, {
        cwd: join(HERE, "f9"),
        windowsHide: true,
        stdio: ["ignore", "ignore", "pipe"],
        // PYTHONDONTWRITEBYTECODE：别在程序目录里留 __pycache__，
        // 卸载时那也算说不清归属的东西。
        env: { ...process.env, PYTHONIOENCODING: "utf-8", PYTHONDONTWRITEBYTECODE: "1" },
      });
      f9Child = c;
      f9StartedAt = Date.now();
      lastF9Error = "";
      c.stderr?.setEncoding("utf8");
      c.stderr?.on("data", (chunk: string) => {
        if (f9Child !== c || !chunk.trim()) return;
        lastF9Error = chunk.trim().slice(-1000);
        ctx.logger.warn(`F9 扩展：${lastF9Error}`);
      });
      c.on("close", (code, signal) => {
        if (f9Child !== c) return;
        if (code !== 0 && !signal && !lastF9Error) lastF9Error = `F9 扩展异常退出，code=${code}`;
        f9Child = null;
      });
      return await new Promise<{ ok: boolean; reason?: string; pid?: number | null; python?: string }>((resolve) => {
        c.on("error", (e: Error) => {
          if (f9Child === c) lastF9Error = e.message;
          resolve({ ok: false, reason: e.message });
        });
        c.once("spawn", () => {
          ctx.logger.info("F9 扩展拉起，pid=" + (c.pid ?? "?") + "，解释器 " + exe);
          resolve({ ok: true, pid: c.pid ?? null, python: exe });
        });
      });
    } catch (error: any) {
      return { ok: false, reason: error?.message ?? String(error) };
    }
  };

  const f9Stop = async () => {
    const c = f9Child;
    if (!c) return { ok: false, reason: "没在跑" };
    try {
      c.kill();
    } catch {}
    await new Promise((r) => setTimeout(r, 400));
    if (f9Child === c && c.exitCode === null && c.signalCode === null) {
      try {
        c.kill("SIGKILL");
      } catch {}
      return { ok: false, reason: "F9 扩展仍在退出，请查看状态" };
    }
    ctx.logger.info("F9 扩展已收");
    return { ok: true };
  };

  const f9State = () => ({
    supported: process.platform === "win32",
    running: !!f9Child,
    dataDir: f9Data,
    pid: f9Child?.pid ?? null,
    uptime: f9Child ? Math.round((Date.now() - f9StartedAt) / 1000) : 0,
    python: f9Interpreter(),
    script: f9Script,
    error: lastF9Error,
  });

  /** 边车公共参数。 */
  const sidecarArgs = (extra: string[], stt: ReturnType<typeof sttSidecar>) => [
    cfg.script,
    ...extra,
    "--device", String(cfg.device),
    "--engine", String(cfg.engine),
    "--model", String(cfg.model),
    "--sensevoice_dir", String(cfg.sensevoice_dir),
    "--language", String(cfg.language),
    "--initial_prompt", String(cfg.initial_prompt),
    ...stt.args,
  ];

  /** 异步跑边车。不能用 spawnSync：它会卡住整个插件进程，心跳断掉就被看门狗切。 */
  const runSidecar = (extra: string[], stt: ReturnType<typeof sttSidecar>, timeout = 240_000) =>
    new Promise<{ stdout: string; stderr: string; status: number | null }>((resolve) => {
      // 地址、模型和凭据必须来自同一份已校验的连接快照。
      const child = spawn(cfg.python, sidecarArgs(extra, stt), {
        cwd: HERE,
        windowsHide: true,
        env: { ...process.env, PYTHONIOENCODING: "utf-8", PYTHONUNBUFFERED: "1", ...stt.env },
      });
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          /* 收不掉就算了，after below 会返回 */
        }
      }, timeout);
      child.stdout?.on("data", (d: Buffer) => (stdout += d.toString("utf8")));
      child.stderr?.on("data", (d: Buffer) => (stderr += d.toString("utf8")));
      child.on("error", (e: Error) => {
        clearTimeout(timer);
        resolve({ stdout, stderr: stderr + "\n" + e.message, status: null });
      });
      child.on("close", (code: number | null) => {
        clearTimeout(timer);
        resolve({ stdout, stderr, status: code });
      });
    });

  const sidecarOut = (out: any) => {
    const text = String(out?.stdout ?? "").trim();
    const line = text.split(/\r?\n/).filter((l) => l.trim().startsWith("{")).pop();
    return line ?? "";
  };

  /** 跑一次 --selftest：加载引擎、量底噪。慢，一分钟上下。 */
  const selftest = async (): Promise<{ ok: boolean; lines: string[] }> => {
    await reload();
    const lines: string[] = [];
    if (!cfg.python) {
      lines.push("[×] 没填 python 解释器。填上之后再测。");
      return { ok: false, lines };
    }
    if (!existsSync(cfg.python)) {
      lines.push(`[×] python 不在：${cfg.python}`);
      return { ok: false, lines };
    }
    if (!existsSync(cfg.script)) {
      lines.push(`[×] 边车脚本不在：${cfg.script}`);
      return { ok: false, lines };
    }
    const stt = sttSidecar();
    if (stt.error !== undefined) {
      lines.push(`[×] 语音转文字模型配置有问题：${stt.error}`);
      return { ok: false, lines };
    }
    lines.push(`[·] python：${cfg.python}`);
    lines.push(`[·] 引擎：${cfg.engine}，设备号 ${cfg.device}`);
    const t0 = Date.now();
    const out = await runSidecar(["--selftest"], stt);
    const ms = Date.now() - t0;
    const line = sidecarOut(out);
    if (!line) {
      const tail = String(out?.stderr ?? "").trim().split(/\r?\n/).slice(-4).join(" / ");
      lines.push(`[×] 自检没吐出结果（${(ms / 1000).toFixed(1)} 秒）${tail ? "：" + tail : ""}`);
      return { ok: false, lines };
    }
    let data: any;
    try {
      data = JSON.parse(line);
    } catch {
      lines.push(`[×] 自检输出解不开：${line.slice(0, 200)}`);
      return { ok: false, lines };
    }
    if (data.ok) {
      lines.push(`[✓] 引擎 ${data.engine} 加载成功，底噪阈值 ${data.threshold}`);
      lines.push(`[✓] 全流程用时 ${(ms / 1000).toFixed(1)} 秒`);
      return { ok: true, lines };
    }
    lines.push(`[×] 自检失败：${explainMissing(String(data.error ?? "没给原因"))}`);
    return { ok: false, lines };
  };

  // 一次只跑一个识别边车：冷启动每个要吃掉好几个 G 的提交内存，两个一起加载会撞上
  // Windows 的虚拟内存耗尽，后一个直接被掐死（日志只有半截 Loading pretrained params）。勘 2026-12-18
  let recognizeChain: Promise<unknown> = Promise.resolve();
  const enqueueRecognize = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = recognizeChain.then(fn, fn);
    recognizeChain = next.then(() => undefined, () => undefined);
    return next;
  };

  /** 用给定的边车参数识别一个 wav 文件（16bit PCM）。 */
  const recognizeWith = async (wavPath: string, stt: { args: string[]; env: Record<string, string> }): Promise<{ ok: boolean; text?: string; error?: string; note?: string }> => {
    const out = await enqueueRecognize(() => runSidecar(["--recognize", wavPath], stt));
    const line = sidecarOut(out);
    if (!line) {
      const tail = String(out?.stderr ?? "").trim().split(/\r?\n/).slice(-3).join(" / ");
      const code = out?.status === null || out?.status === undefined ? "" : `（退出码 ${out.status}）`;
      return { ok: false, error: explainMissing(`边车没给结果${code}${tail ? "：" + tail : ""}`) };
    }
    try {
      const data = JSON.parse(line);
      if (!data.ok) return { ok: false, error: explainMissing(String(data.error ?? "识别失败")) };
      return { ok: true, text: String(data.text ?? ""), note: data.note };
    } catch {
      return { ok: false, error: `输出解不开：${line.slice(0, 160)}` };
    }
  };

  /** 识别一个 wav 文件：按宿主选的语音转文字模型走（没选就本地边车）。 */
  const recognize = async (wavPath: string) => {
    await reload();
    const stt = sttSidecar();
    if (stt.error !== undefined) return { ok: false, error: `语音转文字模型配置有问题：${stt.error}` };
    return recognizeWith(wavPath, stt);
  };

  // 只转写、不投递：给别的插件用（QQ 群聊收语音时调）。勘 2026-12-16
  ctx.provide("ear.stt", {
    apiVersion: "1.0.0",
    transcribe: async (input: Buffer | string): Promise<{ ok: boolean; text?: string; error?: string; note?: string }> => {
      if (typeof input === "string") return recognize(input);
      let dir = "";
      try {
        dir = mkdtempSync(join(tmpdir(), "whalelife-ear-stt-"));
        const file = join(dir, "in.wav");
        writeFileSync(file, input);
        return await recognize(file);
      } catch (error: any) {
        return { ok: false, error: error?.message ?? String(error) };
      } finally {
        if (dir) { try { rmSync(dir, { recursive: true, force: true }); } catch { /* 清理失败不影响结果 */ } }
      }
    },
  });

  // —— OpenAI 兼容的语音转文字口 ——
  // 宿主的 /plugins 路由要登录 cookie，别的插件发 HTTP 过不来（官方 QQ 私聊认
  // protocol=openai-compatible 的 stt 模型，自己拼 URL 发 multipart）。耳朵在
  // 127.0.0.1 上单开一个小口给它：POST /v1/audio/transcriptions -> { text }。
  // 端口取 stt_http_port（默认 9896），填 0 关掉。只绑回环，不对外。
  {
    const portNum = Number((cfg as any).stt_http_port);
    if (Number.isFinite(portNum) && portNum > 0) {
      const sttHttp = createServer(async (req: any, res: any) => {
        const reply = (code: number, body: any) => {
          res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
          res.end(JSON.stringify(body));
        };
        try {
          const url = new URL(req.url ?? "/", "http://127.0.0.1");
          if (req.method === "GET" && url.pathname === "/v1/models") {
            return reply(200, { object: "list", data: [{ id: "ear", object: "model", owned_by: "whalelife" }] });
          }
          if (req.method !== "POST" || url.pathname !== "/v1/audio/transcriptions") {
            return reply(404, { error: { message: "没有这个接口" } });
          }
          const chunks: Buffer[] = [];
          let size = 0;
          for await (const chunk of req) {
            size += chunk.length;
            if (size > 32 * 1024 * 1024) return reply(413, { error: { message: "音频太大（超过 32MB）" } });
            chunks.push(Buffer.from(chunk));
          }
          const raw = Buffer.concat(chunks);
          const ctype = String(req.headers["content-type"] ?? "");
          let audio: Buffer | null = null;
          if (ctype.toLowerCase().includes("multipart/form-data")) audio = pickMultipartFile(raw, ctype);
          else if (raw.length && (ctype.startsWith("audio/") || ctype.startsWith("application/octet-stream"))) audio = raw;
          if (!audio || !audio.length) {
            return reply(400, { error: { message: "没收到音频（multipart 的 file 字段，或 audio/* 请求体）" } });
          }
          let dir = "";
          try {
            dir = mkdtempSync(join(tmpdir(), "whalelife-ear-http-"));
            const file = join(dir, "in.wav");
            writeFileSync(file, audio);
            // 说话走本地边车，不走 stt_model——不然选到「耳朵自己那条」会自己套自己。
            const r = await recognizeWith(file, { args: [], env: {} });
            if (!r.ok) return reply(500, { error: { message: r.error ?? "识别失败" } });
            return reply(200, { text: String(r.text ?? "").trim() });
          } finally {
            if (dir) { try { rmSync(dir, { recursive: true, force: true }); } catch { /* 清理失败不影响结果 */ } }
          }
        } catch (error: any) {
          try { reply(500, { error: { message: error?.message ?? String(error) } }); } catch { /* 连接已断 */ }
        }
      });
      sttHttp.on("error", (error: any) => ctx.logger.warn(`耳朵 OpenAI 兼容接口起不来（${portNum}）：${error?.message ?? error}`));
      sttHttp.listen(portNum, "127.0.0.1", () => ctx.logger.info(`耳朵 OpenAI 兼容接口：http://127.0.0.1:${portNum}/v1`));
      ctx.effect(() => () => { try { sttHttp.close(); } catch { /* 已关 */ } });
    }
  }

  /** 读客户端上传的原始字节，限 8MB。 */
  const readAudio = async (req: any): Promise<Buffer> => {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 8 * 1024 * 1024) throw new Error("音频太大（超过 8MB）");
      chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  };

  /** 把 "No module named 'x'" 翻成能照做的话，别只丢一句英文。 */
  const PY_DEPS = "funasr sounddevice soundfile torch torchaudio kaldi-native-fbank";
  const explainMissing = (error: string): string => {
    const m = /No module named '?([A-Za-z0-9_.\-]+)'?/.exec(error);
    if (!m) return error;
    const mod = m[1].split(".")[0];
    const req = join(HERE, "requirements.txt");
    return (
      error +
      `（缺 Python 包 ${mod}。装依赖：\n` +
      `"${cfg.python}" -m pip install -r "${req}"\n` +
      `或者照 README「装之前」那节手动装：${PY_DEPS}）`
    );
  };

  const replyJson = (res: any, code: number, body: any) => {
    res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify(body));
  };

  ctx.web.api("/plugins/ear/f9/start", async (_req: any, res: any) => {
    try {
      const r = await f9Start();
      return replyJson(res, r.ok ? 200 : 400, { ...r, state: f9State() });
    } catch (error: any) {
      return replyJson(res, 500, { ok: false, reason: error?.message ?? String(error), state: f9State() });
    }
  });

  ctx.web.api("/plugins/ear/f9/stop", async (_req: any, res: any) => {
    try {
      const r = await f9Stop();
      return replyJson(res, r.ok ? 200 : 400, { ...r, state: f9State() });
    } catch (error: any) {
      return replyJson(res, 500, { ok: false, reason: error?.message ?? String(error), state: f9State() });
    }
  });

  ctx.web.api("/plugins/ear/f9/status", async (_req: any, res: any) => {
    return replyJson(res, 200, { ok: true, state: f9State() });
  });

  ctx.web.api("/plugins/ear/test", async (_req: any, res: any) => {
    try {
      const r = await selftest();
      return replyJson(res, 200, r);
    } catch (error: any) {
      return replyJson(res, 500, { ok: false, lines: [`测试本身出错：${error?.message ?? error}`] });
    }
  });

  ctx.web.api("/plugins/ear/utter", async (req: any, res: any) => {
    let dir = "";
    try {
      const buf = await readAudio(req);
      if (!buf.length) return replyJson(res, 400, { ok: false, error: "没收到音频" });
      dir = mkdtempSync(join(tmpdir(), "whalelife-ear-"));
      const file = join(dir, "hold.wav");
      writeFileSync(file, buf);
      const r = await recognize(file);
      if (!r.ok) return replyJson(res, 500, { ok: false, error: r.error });
      const text = String(r.text ?? "").trim();
      if (!text) return replyJson(res, 200, { ok: true, text: "", detail: r.note ?? "没听清说什么" });
      // 投递是异步的一整轮，不能等它跑完再回；但会话被删、会话忙这类会当场抛，
      // 给一小段时间让这类错误浮出来，免得页面显示"已投递"而其实根本没进去。
      const sending = deliver(text);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const early = await Promise.race([
        sending,
        new Promise<null>((r) => { timer = setTimeout(() => r(null), 1500); }),
      ]).finally(() => clearTimeout(timer));
      if (early && !early.ok) return replyJson(res, 500, { ok: false, text, error: `投递失败：${early.error}` });
      return replyJson(res, 200, { ok: true, text, delivery: early ? "done" : "accepted" });
    } catch (error: any) {
      return replyJson(res, 500, { ok: false, error: error?.message ?? String(error) });
    } finally {
      if (dir) {
        try {
          rmSync(dir, { recursive: true, force: true });
        } catch (error) {
          ctx.logger.warn(`耳朵清理识别临时目录失败：${String(error)}`);
        }
      }
    }
  });

  ctx.web.page(
    "/plugins/ear/",
    async (_req: any, res: any) => {
      await reload();
      const sessions = await ctx.sessions.list().catch(() => [] as any[]);
      const currentId = await ctx.sessions.current().catch(() => "");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      let sttModels: { id: string; name: string }[] = [];
      try {
        sttModels = (ctx.models?.list?.("stt") ?? []).map((m: any) => ({ id: m.id, name: m.name || m.model }));
      } catch (error: any) {
        ctx.logger.warn(`耳朵设置页：读不到宿主 STT 模型列表：${String(error?.message ?? error)}`);
      }
      res.end(renderPage(cfg, { mouth: speechPlugin(), sessions, currentId, sttModels }));
    },
    { title: "耳朵", navigation: true },
  );

  let saving: Promise<void> = Promise.resolve();
  ctx.web.api("/plugins/ear/save", async (req: any, res: any) => {
    try {
      const patchIn = sanitize(await readBody(req));
      const keys = Object.keys(patchIn);
      if (!keys.length) throw new Error("没有可保存的字段");
      const write = saving.then(async () => {
        ctx.signal.throwIfAborted();
        const merged = { ...(await ctx.config.read<any>("config.json")), ...patchIn };
        await ctx.config.save("config.json", merged);
      });
      saving = write.catch(() => {});
      await write;
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(JSON.stringify({ ok: true, saved: keys }));
    } catch (error: any) {
      res.writeHead(400, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(JSON.stringify({ ok: false, error: error?.message ?? String(error) }));
    }
  });

  ctx.on("whalelife/ready", async () => {
    await reload();
    if (cfg.auto_start) {
      const r = await start();
      ctx.logger.info(r.ok ? "耳朵已随主程序开始监听" : `耳朵未开：${r.reason}`);
    }
    if (cfg.auto_start_f9) {
      const r = await f9Start();
      ctx.logger.info(r.ok ? `F9 扩展已随主程序启动，pid=${r.pid}` : `F9 扩展未开：${r.reason}`);
    }
  });

  ctx.effect(() => () => {
    if (cfg.stop_f9_on_exit && f9Child) {
      try {
        f9Child.kill();
      } catch {}
      f9Child = null;
    }
    if (child) {
      try {
        child.stdin.write("quit\n");
      } catch {}
      try {
        child.kill();
      } catch {}
      child = null;
    }
    ctx.logger.info("ear 已清理");
  });
}
