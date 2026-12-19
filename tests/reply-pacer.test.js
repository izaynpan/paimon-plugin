import test from "node:test"
import assert from "node:assert/strict"
import { ReplyPacer } from "../lib/reply-pacer.js"
import { sendReplySegments } from "../lib/reply-splitter.js"
import { PaimonRuntime } from "../lib/paimon-runtime.js"

function clock(t, hooks = {}) {
  let time = 1000000
  const waits = [], sent = [], trace = []
  const pacer = new ReplyPacer({ now: () => time, random: () => 0.5,
    sleep: async ms => { waits.push(ms); time += ms; await hooks.afterWait?.() } })
  t.after(() => pacer.dispose())
  const reply = async value => { sent.push({ value, at: time }); return true }
  const send = (text, extra = {}) => sendReplySegments({ e: { reply }, text, pacer,
    key: "group:1", onTiming: item => trace.push(item), ...extra })
  return { pacer, waits, sent, trace, reply, send, advance: ms => { time += ms } }
}

test("每批首条从接收起最多等到第5秒，同批后续分段按字数计时", async t => {
  for (const [length, gap] of [[20, 8000], [40, 14800], [60, 21600]]) {
    const f = clock(t)
    const startedAt = f.pacer.now()
    f.advance(4000) // debounce + API, already elapsed from the user's perspective
    const text = "甲".repeat(length)
    await f.send(text, { startedAt, options: { split: false } })
    assert.equal(f.sent[0].at - startedAt, 5000)
    const nextStartedAt = f.pacer.now()
    f.advance(4000)
    await f.send(text, { startedAt: nextStartedAt, options: { split: false } })
    await f.send(text + "\n" + text)
    assert.deepEqual(f.sent.slice(1).map((item, i) => item.at - f.sent[i].at), [5000, 5000, gap])
    assert.deepEqual(f.waits, [1000, 1000, 5000, gap])
    assert.equal(f.trace[1].previousLength, length)
    assert.equal(f.trace[1].actualGapMs, 5000)
  }
})

test("339字列表按接收时间补等，达到或超过5秒立即发送", async t => {
  const list = "- " + "甲".repeat(167) + "\n- " + "乙".repeat(167)
  for (const elapsed of [3000, 4999, 5000, 5544]) {
    const f = clock(t), startedAt = f.pacer.now()
    f.advance(elapsed)
    await f.send(list, { startedAt })
    assert.equal(f.sent.length, 1)
    assert.equal(f.trace[0].length, 339)
    assert.equal(f.trace[0].firstLatencyMs, Math.max(elapsed, 5000))
    assert.deepEqual(f.waits, elapsed < 5000 ? [5000 - elapsed] : [])
  }
})

test("慢API与长时间停顿只会拉长间隔，不额外叠加完整等待", async t => {
  const f = clock(t), startedAt = f.pacer.now()
  f.advance(30000)
  await f.send("甲".repeat(60), { startedAt })
  const nextStartedAt = f.pacer.now()
  f.advance(30000)
  await f.send("乙".repeat(20), { startedAt: nextStartedAt })
  assert.deepEqual(f.waits, [])
  assert.equal(f.trace[0].firstLatencyMs, 30000)
  assert.equal(f.trace[1].actualGapMs, 30000)
})

test("上一轮长句的阅读期限也受新消息的5秒上限约束", async t => {
  const f = clock(t)
  await f.send("甲".repeat(60))
  f.advance(4000)
  await f.send("乙")
  assert.equal(f.sent[1].at - f.sent[0].at, 9000)
  assert.equal(f.trace[1].targetGapMs, 21600)
  assert.equal(f.waits[1], 5000)
})

test("首条抖动后最多5秒，后续分段仍按±10%和4～24秒限制", async t => {
  for (const [sample, length, gap] of [[0, 40, 13320], [1, 40, 16280], [0, 1, 4000], [1, 180, 24000]]) {
    const f = clock(t)
    f.pacer.random = () => sample
    await f.send("甲".repeat(length) + "\n" + "乙".repeat(length), { options: { minSegmentLength: 1 } })
    assert.deepEqual(f.waits, [Math.min(gap, 5000), gap])
  }
})

test("关闭拆分及结构保护的单条回复也等待，旧预算不会压缩长回复", async t => {
  const f = clock(t)
  await f.send("甲".repeat(60), { options: { split: false, maxTotalDelayMs: 0 } })
  await f.send("{\"text\":\"" + "乙".repeat(60) + "\"}")
  await f.send(Array(6).fill("丙".repeat(80)).join("\n"), { options: { maxTotalDelayMs: 30000 } })
  assert.equal(f.sent.length, 8)
  assert.deepEqual(f.waits, [5000, 5000, 5000, 24000, 24000, 24000, 24000, 24000])
})

test("同一会话并发发送串行限速，不同群私聊各自计时", async t => {
  const f = clock(t)
  const startedAt = f.pacer.now()
  await Promise.all([f.send("甲".repeat(20), { startedAt }), f.send("乙".repeat(20), { startedAt })])
  assert.deepEqual(f.sent.map(s => s.value[0]), ["甲", "乙"])
  assert.equal(f.trace[1].previousSentAt, f.sent[0].at)
  assert.equal(f.trace[1].waitMs, 0)
  await f.send("丙", { key: "group:2" })
  await f.send("丁", { key: "private:1" })
  assert.deepEqual(f.waits, [5000, 4000, 4000])
})

test("协议确认完成后才更新时钟；发送失败和重试不会伪造最近发言", async t => {
  const f = clock(t)
  await f.send("甲".repeat(20), { e: { reply: async value => {
    f.advance(500)
    return f.reply(value)
  } } })
  let attempts = 0
  const failed = await f.send("乙".repeat(40), { e: { reply: async () => { attempts++; return false } },
    options: { sendRetries: 1 } })
  assert.deepEqual(failed, [])
  assert.equal(attempts, 2)
  const previous = f.pacer.states.get("group:1")
  assert.equal(previous.lastSentAt, f.sent[0].at)
  assert.equal(previous.lastLength, 20)
  await f.send("丙".repeat(20))
  assert.equal(f.trace[2].previousSentAt, f.sent[0].at)
  assert.equal(f.trace[2].waitMs, 5000)
  assert.equal(f.trace[2].firstLatencyMs, 5000)
})

test("等待中撤销允许或dispose，不再发消息、不更新发送记录", async t => {
  for (const dispose of [false, true]) {
    let allowed = true
    const f = clock(t, { afterWait: () => { allowed = false; if (dispose) f.pacer.dispose() } })
    assert.deepEqual(await f.send("甲".repeat(20), { canSend: () => allowed }), [])
    assert.deepEqual(f.sent, [])
    assert.equal(f.trace[0].success, false)
    assert.equal(f.trace[0].sentAt, null)
  }
})

test("dispose能立即取消真实定时器，清理会话状态和排队发送", async () => {
  const pacer = new ReplyPacer({ random: () => 0.5 })
  let replies = 0
  let entered
  const ready = new Promise(resolve => { entered = resolve })
  const input = { key: "g", value: "甲", reply: async () => { replies++; return true },
    canSend: () => { entered(); return true } }
  const first = pacer.send(input), second = pacer.send(input)
  await ready
  pacer.dispose()
  assert.deepEqual(await Promise.all([first, second]), [false, false])
  assert.equal(replies, 0)
  assert.equal(pacer.states.size, 0)
})

function runtimeFixture(t, f, { stickers = false, before = false } = {}) {
  const cfg = { enabled: true, deepseek: { apiKey: "test" }, memory: { enabled: false },
    trigger: { privateTrigger: true },
    conversation: { debounceMs: 100000, activeWindowMs: 90000 },
    reply: { split: false }, stickers: { enabled: stickers, mode: "legacy", sendAfterText: !before } }
  const logs = []
  let response = { reply: "甲".repeat(20), emotion: "happy" }
  const runtime = new PaimonRuntime({ replyPacer: f.pacer,
    config: { load: async () => cfg, getPersona: () => "派蒙", getStickers: () => ({}) },
    client: { complete: async () => { f.advance(1000); return { data: response } } },
    modelLogger: { write: async (event, data) => logs.push({ event, data }) },
    stickerSender: async ({ e }) => stickers && e.reply({ type: "image" }), logger: () => {},
  })
  t.after(() => runtime.dispose())
  const e = { isGroup: false, isPrivate: true, user_id: "1", self_id: "9", msg: "派蒙", reply: f.reply }
  const turn = async (event = e) => {
    await runtime.handleEvent(event)
    f.advance(3000)
    await runtime.buffer.flush(event.isGroup ? "group:" + event.group_id : "private:user:1")
  }
  return { cfg, logs, runtime, e, turn, respond: value => { response = value } }
}

test("真实runtime跨批次计时，消息合并/API耗时计入，结束session后仍记得上一条", async t => {
  const f = clock(t), r = runtimeFixture(t, f)
  await r.turn()
  await r.turn()
  await r.runtime.buffer.finish("private:user:1")
  await r.turn()
  assert.deepEqual(f.sent.map(x => x.at), [1005000, 1010000, 1015000])
  assert.deepEqual(f.waits, [1000, 1000, 1000])
  const records = r.logs.filter(x => x.event === "reply_sent").map(x => x.data.pacing[0])
  assert.deepEqual(records.map(x => x.waitMs), [1000, 1000, 1000])
  assert.equal(records[1].actualGapMs, 5000)
  assert.equal(records[0].firstLatencyMs, 5000)
})

test("主动沉默不重置最近成功发送时间", async t => {
  const f = clock(t), r = runtimeFixture(t, f)
  r.cfg.trigger.groupMentionTrigger = true
  r.cfg.conversation.selectiveGroupReply = true
  const event = { ...r.e, isGroup: true, isPrivate: false, group_id: "88", atBot: true }
  const answer = { shouldReply: true, reason: "direct_address", reply: "甲".repeat(40), emotion: "neutral" }
  r.respond(answer)
  await r.turn(event)
  const sentAt = f.sent[0].at
  r.respond({ shouldReply: false, reason: "talking_to_others", reply: "", emotion: "neutral" })
  await r.turn(event)
  assert.equal(f.pacer.states.get("group:88").lastSentAt, sentAt)
  r.respond(answer)
  await r.turn(event)
  assert.equal(f.sent[1].at - sentAt, 9000)
  assert.equal(r.logs.at(-1).data.pacing[0].firstLatencyMs, 5000)
  assert.ok(r.logs.some(x => x.event === "reply_skipped"))
})

test("表情包也使用同一发送时钟，前置或后置都不会紧贴文字", async t => {
  for (const before of [true, false]) {
    const f = clock(t), r = runtimeFixture(t, f, { stickers: true, before })
    await r.turn()
    await r.turn()
    assert.equal(f.sent.length, 4)
    assert.deepEqual(f.sent.slice(1).map((x, i) => x.at - f.sent[i].at),
      before ? [8000, 5000, 8000] : [7200, 5000, 7200])
    assert.ok(r.logs[0].data.pacing.some(x => x.kind === "sticker"))
  }
})

test("runtime等待期间白名单撤销或关闭插件，不会发送迟到回复", async t => {
  for (const revokeGroup of [true, false]) {
    let r
    const f = clock(t, { afterWait: () => {
      if (revokeGroup) r.cfg.groupWhitelist.groups = []
      else r.cfg.enabled = false
    } })
    r = runtimeFixture(t, f)
    r.cfg.groupWhitelist = { enabled: true, groups: ["88"] }
    r.cfg.trigger.groupMentionTrigger = true
    r.cfg.conversation.preTrigger = { enabled: false }
    await r.turn({ ...r.e, isGroup: true, group_id: "88", atBot: true })
    assert.deepEqual(f.sent, [])
    assert.equal(r.logs.find(x => x.event === "reply_sent").data.failed, true)
  }
})

test("错误兜底也遵循跨轮节奏并记录实际间隔", async t => {
  const f = clock(t), r = runtimeFixture(t, f)
  await r.turn()
  r.runtime.client.complete = async () => { f.advance(1000); throw new Error("test error") }
  await r.turn()
  assert.equal(f.sent[1].at - f.sent[0].at, 5000)
  const record = r.logs.at(-1).data
  assert.equal(record.failed, true)
  assert.equal(record.pacing[0].kind, "fallback")
  assert.equal(record.pacing[0].actualGapMs, 5000)
})

test("异步权限检查期间dispose，也不会绕过取消继续发送", async t => {
  const f = clock(t)
  const sent = await f.send("甲", { canSend: async () => { f.pacer.dispose(); return true } })
  assert.deepEqual(sent, [])
  assert.deepEqual(f.sent, [])
  assert.deepEqual(f.waits, [])
})

test("用户停顿后再问，短句可以早于5秒发送，长句最多补等至5秒", async t => {
  for (const [length, gap] of [[5, 4000], [10, 4600], [60, 5000]]) {
    const f = clock(t), r = runtimeFixture(t, f)
    r.respond({ reply: "甲".repeat(length), emotion: "neutral" })
    await r.turn()
    f.advance(34000)
    const receivedAt = f.pacer.now()
    await r.turn()
    assert.equal(f.sent[1].at - receivedAt, gap)
    const timing = r.logs.at(-1).data.pacing[0]
    assert.equal(timing.isBatchFirst, true)
    assert.equal(timing.reactionStartedAt, receivedAt)
    assert.equal(timing.reactionTargetMs, gap)
    assert.equal(timing.firstLatencyMs, gap)
    assert.equal(timing.waitMs, gap - 4000)
  }
})

test("批次合并以最后一条用户消息接收时间为准，不使用第一条或协议历史时间", async t => {
  const f = clock(t), r = runtimeFixture(t, f)
  await r.runtime.handleEvent({ ...r.e, time: 1 })
  f.advance(5000)
  const lastReceivedAt = f.pacer.now()
  await r.runtime.handleEvent({ ...r.e, time: 1, msg: "再补充一句" })
  f.advance(3000)
  await r.runtime.buffer.flush("private:user:1")
  assert.equal(f.sent[0].at - lastReceivedAt, 5000)
  assert.equal(r.logs.at(-1).data.pacing[0].reactionStartedAt, lastReceivedAt)
  const messages = r.runtime.buffer.get("private:user:1").sessionBatches[0].messages
  assert.equal(messages.length, 2)
  assert.ok(messages.every(message => !("receivedAt" in message)))
})

test("首条期限只限制本批第一条，后续仍按上一条阅读长度等待", async t => {
  const f = clock(t)
  await f.send("甲".repeat(20))
  const previousSentAt = f.sent[0].at
  f.advance(1000)
  const startedAt = f.pacer.now()
  f.advance(4000)
  await f.send("乙".repeat(60) + "\n" + "丙".repeat(20), { startedAt })
  assert.equal(f.sent[1].at - startedAt, 5000)
  assert.equal(f.sent[1].at - previousSentAt, 6000)
  assert.equal(f.sent[2].at - f.sent[1].at, 21600)
  assert.deepEqual(f.trace.map(x => x.isBatchFirst), [true, true, false])
  assert.equal(f.trace[2].reactionTargetMs, null)
  assert.equal(f.trace[2].firstLatencyMs, null)
})

test("攻略首条最多补等一秒且受5秒期限限制，后续每条仍等一秒", async t => {
  for (const [elapsed, extra] of [[3000, 1000], [4750, 250], [5000, 0], [15000, 0]]) {
    const f = clock(t), startedAt = f.pacer.now()
    f.advance(elapsed)
    const options = { guideDelayScale: 0.5, minDelayMs: 6000, maxDelayMs: 6000 }
    await f.send("甲\n" + "乙".repeat(160), { replyKind: "guide", startedAt, options })
    assert.deepEqual(f.trace.map(item => item.waitMs), [extra, 1000])
    assert.equal(f.trace[0].firstLatencyMs, elapsed + extra)
  }
})

test("runtime攻略每段等一秒，切回闲聊使用普通节奏且共用成功发送时钟", async t => {
  const f = clock(t), r = runtimeFixture(t, f)
  r.cfg.reply.split = true
  r.respond({ reply: "甲".repeat(40) + "\n" + "乙".repeat(20), emotion: "neutral", replyKind: "guide" })
  await r.turn()
  assert.deepEqual(f.waits, [1000, 1000])
  const guide = r.logs.at(-1).data
  assert.equal(guide.replyKind, "guide")
  assert.deepEqual(guide.pacing.map(x => x.waitMs), [1000, 1000])
  const previousSentAt = f.sent.at(-1).at
  r.respond({ reply: "丙".repeat(20), emotion: "neutral", replyKind: "chat" })
  await r.turn()
  const chat = r.logs.at(-1).data
  assert.equal(chat.replyKind, "chat")
  assert.equal(chat.pacing[0].replyKind, "chat")
  assert.equal(chat.pacing[0].previousSentAt, previousSentAt)
  assert.equal(f.sent.at(-1).at - previousSentAt, 5000)
  // Old user overrides must not reintroduce length-based guide delays.
  r.cfg.reply.guideDelayScale = 1
  r.respond({ reply: "丁".repeat(20), emotion: "neutral", replyKind: "guide" })
  await r.turn()
  assert.equal(r.logs.at(-1).data.pacing[0].waitMs, 1000)
})

test("攻略本地直接答可补等一秒，联网超过5秒则就绪即发送", async t => {
  for (const web of [false, true]) {
    const f = clock(t), r = runtimeFixture(t, f)
    r.cfg.webSearch = { enabled: web }
    r.cfg.knowledge = { enabled: true }
    let calls = 0, lookups = 0
    r.runtime.knowledgeProvider = async () => web ? { status: "miss" } :
      { status: "complete", freshness: "applicable", text: "合成攻略依据" }
    r.runtime.webSearchService = { lookup: async () => { lookups++; f.advance(1000); return [] } }
    r.runtime.client.complete = async () => {
      f.advance(1000)
      if (web && calls++ === 0) return { data: { action: "search", scope: "teyvat", reason: "missing",
        query: "原神 配队", missingFacts: ["角色机制"] } }
      return { data: { reply: "甲".repeat(40), emotion: "neutral", replyKind: "guide" } }
    }
    await r.turn()
    const timing = r.logs.find(x => x.event === "reply_sent").data.pacing[0]
    assert.equal(timing.replyKind, "guide")
    assert.equal(timing.waitMs, web ? 0 : 1000)
    assert.equal(lookups, web ? 1 : 0)
  }
})

test("攻略同批表情同步加速，之后错误兜底仍用普通节奏", async t => {
  const f = clock(t), r = runtimeFixture(t, f, { stickers: true })
  r.respond({ reply: "甲".repeat(40), emotion: "happy", replyKind: "guide" })
  await r.turn()
  assert.deepEqual(r.logs.at(-1).data.pacing.map(x => x.waitMs), [1000, 1000])
  r.runtime.client.complete = async () => { throw Error("test error") }
  await r.turn()
  assert.equal(r.logs.at(-1).data.pacing[0].replyKind, "chat")
})

test('发送未确认时不重试、不归档、不更新时钟，明确拒绝仍有限重试', async t => {
  const pacer = new ReplyPacer({ sleep: async () => {} })
  t.after(() => pacer.dispose())
  for (const receipt of [null, undefined, {}, { message_id: [], data: [Error('unknown')] },
    { message_id: [1], data: [{ message_id: 1 }, Error('partial')] }, { retcode: 1 }, { error: [Error('timeout')] },
    { message_id: '42', data: [{ retcode: 1400 }] }, { retcode: 1, message_id: '42' },
    { status: 'failed', data: [{ message_id: '42' }] }, { retcode: 1400, data: [{ message_id: '42' }] }]) {
    let sends = 0, archives = 0, timing
    assert.equal(await pacer.send({ value: 'test', options: { sendRetries: 1 },
      reply: async () => { sends++; return receipt }, onSent: () => archives++, onTiming: t => { timing = t } }), false)
    assert.equal(sends, 1)
    assert.equal(archives, 0)
    assert.equal(timing.delivery, 'uncertain')
    assert.equal(timing.previousSentAt, null)
  }
  let sends = 0
  assert.equal(await pacer.send({ value: 'test', options: { sendRetries: 1 },
    reply: async () => ++sends === 1 ? { retcode: 1400 } : { data: { message_id: 42 } } }), true)
  assert.equal(sends, 2)
})
