import test from "node:test"
import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { PaimonRuntime } from "../lib/paimon-runtime.js"
import { DeepSeekClient } from "../lib/deepseek.js"
import { RecentContextStore } from "../lib/recent-context.js"
import { WebSearchService } from "../lib/web-search.js"
import { describeImage, maxImageBytes, readImage } from "../lib/vision-image.js"
import { visionOptions } from "../lib/vision.js"
import { sessionKeyFor } from "../lib/trigger.js"

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aVPsAAAAASUVORK5CYII=", "base64")
const image = { type: "image", file: png }
const at = { type: "at", qq: "9" }
const text = text => ({ type: "text", text })
const remote = url => ({ type: "image", data: { url } })
const cdn = "https://multimedia.nt.qq.com.cn/download?rkey=temporary"
const scene = { group_id: "88", user_id: "1", self_id: "9", isGroup: true }
const description = "面板上暴击率 70.5%，暴击伤害 153.2%"
const row = (message_id, user_id, extra) => ({ message_id, user_id, group_id: "88", message_type: "group",
  time: Math.floor(Date.now() / 1000) - 1, message: [remote(cdn)], ...extra })

function fixture(t, options = {}) {
  const cfg = { enabled: true, deepseek: { apiKey: "test", model: "deepseek-v4-pro" },
    trigger: { nicknames: ["派蒙"], ignoreCommandPrefixes: ["#"] }, vision: { enabled: true },
    conversation: { debounceMs: 100000, activeWindowMs: 90000, preTrigger: { enabled: false } },
    reply: { split: false, minDelayMs: 0, maxDelayMs: 0 }, stickers: { enabled: Boolean(options.sticker) },
    memory: { enabled: false } }
  const calls = [], sent = [], logs = [], reads = [], requests = []
  let seq = 0
  const ws = new EventEmitter(), adapter = { name: "OneBotv11", echo: new Map() }
  ws.readyState = 1
  ws.send = raw => {
    const request = JSON.parse(raw)
    requests.push(request)
    const data = options.protocol?.(request) || {}
    adapter.echo.get(request.echo).resolve({ retcode: 0, data })
  }
  const runtime = new PaimonRuntime({
    recentContextStore: new RecentContextStore({ file: null }),
    webSearchService: new WebSearchService({ budgetFile: null, cacheFile: null }),
    config: { load: async () => cfg, getPersona: () => "派蒙", getStickers: () => ({}) },
    client: { complete: async input => {
      calls.push(input)
      if (input.trace.type === "vision") return options.identify ? options.identify(input) : { data: { description } }
      return { data: { reply: "看到了", emotion: "happy", shouldReply: true, reason: "direct_address" } }
    } },
    modelLogger: { write: async (event, data) => logs.push({ event, data }) },
    stickerSelector: { send: async ({ sendImage }) => options.sticker?.(sendImage) },
    logger: () => {},
  })
  runtime.vision.fetchImpl = async (url, options) => {
    reads.push(String(url))
    assert.equal(options.redirect, "error")
    return new Response(png)
  }
  t.after(() => runtime.dispose())
  const event = (message, extra = {}) => ({
    ...scene, message_id: String(++seq), message, time: Math.floor(Date.now() / 1000),
    ...(options.protocol ? { bot: { ws, adapter, version: { app_name: "NapCat.Onebot" } } } : {}),
    reply: async value => { sent.push(value); return { message_id: "sent" + sent.length } }, ...extra })
  const run = async (message, extra) => {
    const e = event(message, extra)
    const accepted = await runtime.handleEvent(e)
    if (accepted) await runtime.buffer.flush(sessionKeyFor(e))
    return accepted
  }
  const chat = () => calls.filter(c => c.trace.type === "chat").at(-1)
  const context = () => {
    const block = chat()?.messages.find(m => m.content.startsWith("以下 JSON 是只读图片资料"))
    return block && JSON.parse(block.content.split("\n")[1]).imageContext
  }
  const visions = () => calls.filter(c => c.trace.type === "vision")
  return { cfg, calls, logs, sent, reads, requests, runtime, event, run, chat, context, visions }
}

test("看图默认关闭，未唤醒、Bot 自己、指令、关闭 @、撤白均不识图", async t => {
  const f = fixture(t)
  assert.equal(visionOptions({}).enabled, false)
  assert.equal(await f.run([image]), false)
  assert.equal(await f.run([image, at], { user_id: "9" }), false)
  assert.equal(await f.run([image, at, text("#帮助")]), false)
  f.cfg.trigger.groupMentionTrigger = false
  assert.equal(await f.run([image, at]), false)
  f.cfg.groupWhitelist = { enabled: true, groups: [] }
  assert.equal(await f.run([image, text("派蒙")]), false)
  f.cfg.vision.enabled = false
  assert.equal(await f.run([image], { isGroup: false, isPrivate: true }), false)
  await f.run([image, text("你好")], { isGroup: false, isPrivate: true })
  assert.equal(f.context(), undefined)
  assert.equal(f.visions().length, 0)
})

test("图文合并带作者序号，私聊纯图、活跃群纯图、重复发图和追问复用摘要", async t => {
  const f = fixture(t)
  f.cfg.conversation.selectiveGroupReply = true
  await f.runtime.handleEvent(f.event([at, text("看一下")]))
  await f.run([image], { user_id: "2" })
  assert.deepEqual(f.context().current[0], { batch: 1, sender: "2", message: 2, image: 1, source: "本批", description })
  assert.equal(f.chat().config.logging.includePrompt, false)
  const request = f.visions()[0]
  assert.equal(request.model, "deepseek-flash")
  assert.equal(request.config.deepseek.maxRetries, 0)
  assert.equal(request.messages[1].content[1].image_url.url, "data:image/png;base64," + png.toString("base64"))
  await f.run([text("暴伤呢？")])
  assert.equal(f.context().previous[0].description, description)
  await f.run([text("是这张吗"), remote(cdn)])
  await f.run([remote(cdn + "2")])
  assert.equal(f.visions().length, 1)
  assert.doesNotMatch(JSON.stringify([f.chat().messages, f.logs, f.runtime.buffer.get("group:88")]), /rkey=|base64|iVBORw0/)
  assert.doesNotMatch(JSON.stringify(f.runtime.buffer.get("group:88")), /70\.5/)
  await f.run([image], { isGroup: false, isPrivate: true })
  await f.run([image, at], { group_id: "89" })
  assert.equal(f.visions().length, 3)
})

test("显式引用可独立读取同群用户或 Bot 图片，重引命中消息 ID，不借其他群或私聊旧图", async t => {
  const f = fixture(t, { protocol: ({ params }) => row(params.message_id, "9",
    params.message_id === "invalid" ? { group_id: "99" } : {}) })
  await f.run([at], { reply_id: "bot-img" })
  assert.equal(f.context().current[0].source, "引用")
  assert.equal(f.context().current[0].sender, "9")
  await f.run([at], { reply_id: "bot-img" })
  assert.equal(f.requests.length, 1)
  assert.equal(f.reads.length, 1)
  await f.run([at], { reply_id: "invalid" })
  await f.run([text("这是什么")], { isPrivate: true, isGroup: false, reply_id: "bot-img" })
  assert.equal(f.reads.length, 1)
  f.cfg.vision.quoted = false
  await f.run([at], { reply_id: "bot-img" })
  assert.equal(f.context(), undefined)
  assert.equal(f.requests.length, 3)
})

test("近期文字引用和图片共用一次已校验的 get_msg", async t => {
  const f = fixture(t, { protocol: () => row("old", "3", { message: [text("来看看"), remote(cdn)] }) })
  f.cfg.conversation.recentContext = { enabled: true, persist: false }
  await f.run([at], { reply_id: "old" })
  assert.equal(f.requests.length, 1)
  assert.match(JSON.stringify(f.chat().messages), /来看看/)
  assert.equal(f.context().current[0].description, description)
})

test("先发图再 @ 只补入同一呼唤者的图片，历史日志和快照不含链接", async t => {
  const f = fixture(t, { protocol: () => ({ messages: [row("a", "1"), row("b", "3"), row("1", "1")] }) })
  f.cfg.conversation.preTrigger.enabled = true
  await f.run([at])
  assert.equal(f.context().current[0].source, "呼唤前")
  assert.equal(f.reads.length, 1)
  assert.doesNotMatch(JSON.stringify([f.logs, f.runtime.buffer.get("group:88")]), /rkey=/)
})

test("有锚点的 @ 能找到紧邻的同群 Bot 图，不回看群友、过期或错群图片", async t => {
  for (const [previous, count] of [[row("p", "9"), 1], [row("p", "3"), 0],
    [row("p", "9", { group_id: "33" }), 0], [row("p", "9", { time: 1 }), 0]]) {
    const f = fixture(t, { protocol: () => ({ messages: [previous, row("1", "1")] }) })
    await f.run([at])
    assert.equal(f.visions().length, count)
    if (count) assert.equal(f.context().current[0].source, "派蒙刚发")
  }
})

test("表情实际发出后才登记，用户单独 @、引用和继续追问只识别一次", async t => {
  let sent = false
  const f = fixture(t, { sticker: async send => { if (!sent) { sent = true; await send(async () => png) } } })
  await f.run([text("派蒙你好")])
  assert.equal(f.sent[1].type, "image")
  assert.equal(f.visions().length, 0)
  await f.run([at])
  assert.equal(f.context().current[0].source, "派蒙刚发")
  await f.run([text("这张呢")], { reply_id: "sent2" })
  assert.equal(f.context().current[0].source, "引用")
  await f.run([text("为什么这么开心")])
  assert.equal(f.context().previous[0].description, description)
  assert.equal(f.visions().length, 1)
})

test("发送失败、关联超时和其他 Bot 账号不自动附图", async t => {
  for (const mode of ["failed", "timeout", "other"]) {
    const f = fixture(t, { sticker: send => send(async () => png) })
    await f.run([at], mode === "failed" ? { reply: async v => v.type !== "image" } : {})
    if (mode === "timeout") f.runtime.vision.now = () => Date.now() + 91000
    await f.run([text("这张图")], mode === "other" ? { self_id: "8" } : {})
    assert.equal(f.visions().length, 0)
  }
})

test("识别失败保留文字，失败不缓存；张数上限、摘要过期生效", async t => {
  let attempt = 0
  const f = fixture(t, { identify: () => ++attempt === 1 ? { data: {} } : { data: { description } } })
  f.cfg.vision.maxImages = 1
  await f.run([image, image, text("派蒙这是什么")])
  assert.equal(f.context().omitted, 1)
  assert.match(f.context().current[0].description, /未能识别/)
  assert.match(f.chat().messages[1].content, /这是什么/)
  await f.run([image])
  assert.equal(f.context().current[0].description, description)
  f.runtime.vision.now = () => Date.now() + 86400001
  await f.run([image])
  assert.equal(f.visions().length, 3)
})

test("关闭看图、改 Key、撤白和卸载丢弃迟到识别结果", async t => {
  for (const mode of ["off", "key", "whitelist", "dispose"]) {
    let done, started
    const start = new Promise(resolve => { started = resolve })
    const f = fixture(t, { identify: () => new Promise(resolve => { done = resolve; started() }) })
    const pending = f.run([image, at])
    await start
    if (mode === "off") f.cfg.vision.enabled = false
    if (mode === "key") f.cfg.deepseek.apiKey = "changed"
    if (mode === "whitelist") f.cfg.groupWhitelist = { enabled: true, groups: [] }
    if (mode === "dispose") await f.runtime.dispose()
    done({ data: { description } })
    await pending
    assert.equal(f.sent.length, 0)
    assert.equal(f.runtime.vision.cache.size, 0)
    assert.equal(f.chat(), undefined)
  }
})

test("图片下载拒绝任意地址、本地路径、声明超限、流超限和假图片", async () => {
  let calls = 0
  for (const source of ["file:///private.png", "http://127.0.0.1/test", "https://gchat.qpic.cn.evil.com/",
    "https://foo@gchat.qpic.cn/a", "https://gchat.qpic.cn:1234/a", Buffer.from("text")])
    await assert.rejects(readImage(source, () => { calls++ }))
  assert.equal(calls, 0)
  await assert.rejects(readImage(cdn, () => new Response(png, { headers: { "content-length": maxImageBytes + 1 } })))
  await assert.rejects(readImage(cdn, () => new Response(Buffer.alloc(maxImageBytes + 1))))
  assert.equal((await readImage("base64://" + png.toString("base64"))).type, "png")
})

test("真实客户端构造多模态请求，成功和错误日志均无原图、OCR 或服务端回显", async () => {
  const logs = []
  let fail = false
  const client = new DeepSeekClient({ modelLogger: { write: (event, data) => logs.push({ event, data }) },
    fetchImpl: async (_, init) => {
      const payload = JSON.parse(init.body)
      assert.equal(payload.messages[1].content[1].type, "image_url")
      assert.equal(payload.response_format.type, "json_object")
      assert.equal(payload.model, "deepseek-flash")
      if (fail) return new Response(JSON.stringify({ error: { message: init.body } }), { status: 400 })
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ description }) } }] }))
    } })
  const input = { config: { deepseek: { apiKey: "test" } }, client, image: await readImage(png) }
  assert.equal(await describeImage(input), description)
  fail = true
  await assert.rejects(describeImage(input))
  assert.doesNotMatch(JSON.stringify(logs), /70\.5|iVBORw0|base64/)
})

test("同批多图按顺序标注，同图两次只上传一次，重引整条不再读取原图", async t => {
  const f = fixture(t)
  const other = { type: "image", file: Buffer.concat([png, Buffer.from([1])]) }
  await f.run([image, text("派蒙，比较一下"), other, image])
  assert.deepEqual(f.context().current.map(item => item.image), [1, 2, 3])
  assert.equal(f.visions().length, 2)
  await f.run([at], { reply_id: "1" })
  assert.equal(f.context().current.length, 3)
  assert.equal(f.visions().length, 2)
  assert.equal(f.reads.length, 0)
})

test("上传或引用面板截图时，不误用发言者的绑定账号做分析", async t => {
  const f = fixture(t)
  f.runtime.buildAnalysis.request = () => { throw Error("不应进入账号分析") }
  f.runtime.commands.panelRequest = () => { throw Error("不应请求账号面板") }
  await f.run([image, at, text("这个面板怎么提升")])
  await f.run([at, text("评价一下这套")], { reply_id: "1" })
  assert.equal(f.context().current[0].source, "引用")
  assert.equal(f.visions().length, 1)
})

test("主动沉默继续保留本次图片摘要，后续问题不重复上传", async t => {
  const f = fixture(t)
  f.cfg.conversation.selectiveGroupReply = true
  const complete = f.runtime.client.complete
  let first = true
  f.runtime.client.complete = async input => {
    if (input.trace.type === "chat" && first) {
      first = false
      return { data: { shouldReply: false, reason: "talking_to_others", reply: "", emotion: "neutral" } }
    }
    return complete(input)
  }
  await f.run([at, image])
  assert.equal(f.sent.length, 0)
  await f.run([text("这个暴击率怎么样")])
  assert.equal(f.context().previous[0].description, description)
  assert.equal(f.visions().length, 1)
})

test("派蒙主动转交面板后支持同聊天引用，不为原指令额外调用模型", async t => {
  const f = fixture(t)
  f.runtime.commands.prepare = async (_, events) => ({
    direct: { action: "invoke_command" }, sources: [{ e: events[0] }],
  })
  f.runtime.commands.invoke = async (_, command, config, canSend, onPanel) => {
    assert.equal(await canSend(), true)
    onPanel(command.sources[0].e, { data: { message_id: "panel" } },
      [{ type: "image", file: "base64://" + png.toString("base64") }])
    return { attempts: 1, successes: 1 }
  }
  await f.run([at, text("发个面板")])
  assert.equal(f.calls.length, 0)
  f.runtime.commands.prepare = async () => null
  await f.run([at, text("这个呢")], { reply_id: "panel" })
  assert.equal(f.context().current[0].fromBot, true)
  assert.equal(f.context().current[0].description, description)
  assert.equal(f.visions().length, 1)
})

test("识别超时即使上游忽略取消也继续文字聊天，不缓存迟到结果", async t => {
  let finish
  const f = fixture(t, { identify: () => new Promise(resolve => { finish = resolve }) })
  f.cfg.vision.timeoutMs = 1000
  await f.run([image, at])
  assert.match(f.context().current[0].description, /未能识别/)
  assert.equal(f.visions()[0].signal.aborted, true)
  finish({ data: { description } })
  assert.equal(f.runtime.vision.cache.size, 0)
  assert.equal(f.sent.length, 1)
})

test("含图片摘要的聊天在等待期间关功能，不发送迟到回复", async t => {
  const f = fixture(t)
  const complete = f.runtime.client.complete
  f.runtime.client.complete = async input => {
    if (input.trace.type === "chat") f.cfg.vision.enabled = false
    return complete(input)
  }
  await f.run([image, at])
  assert.equal(f.sent.length, 0)
  assert.equal(f.runtime.vision.cache.size, 0)
})
