import test from "node:test"
import assert from "node:assert/strict"
import { commandSynthetic } from "../lib/command-bridge.js"
import { PaimonRuntime } from "../lib/paimon-runtime.js"

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

test("热重载移出白名单后不调用排队请求、不发送在途回复或评估记忆", async () => {
  const cfg = {
    enabled: true,
    groupWhitelist: { enabled: true, groups: ["88"] },
    trigger: { groupMentionTrigger: true },
    deepseek: { apiKey: "test" },
    conversation: { debounceMs: 100000, activeWindowMs: 100000 },
    memory: { enabled: true, userMemoryEnabled: true },
  }
  let calls = 0
  let reads = 0
  let resolveResponse
  const runtime = new PaimonRuntime({
    config: { load: async () => cfg, getPersona: () => "派蒙", getStickers: () => ({}) },
    client: { complete: async () => {
      calls++
      return new Promise(resolve => { resolveResponse = resolve })
    } },
    memoryStore: { readMany: async () => { reads++; return {} } },
    modelLogger: { write: async () => {} },
    knowledgeProvider: async () => ({}),
    stickerSender: async () => { throw new Error("不应发送表情") },
    logger: () => {},
  })
  const replies = []
  const e = { isGroup: true, group_id: "88", user_id: "1", self_id: "2", atBot: true, msg: "你好", reply: async text => replies.push(text) }
  try {
    assert.equal(await runtime.handleEvent({ ...e, group_id: "99" }), false)
    assert.equal(runtime.hasSession("group:99"), false)
    assert.equal(await runtime.handleEvent(e), true)
    cfg.groupWhitelist.groups = []
    await runtime.buffer.flush("group:88")
    assert.equal(calls, 0)
    assert.equal(reads, 0)
    cfg.groupWhitelist.groups = ["88"]
    await runtime.handleEvent(e)
    const flushing = runtime.buffer.flush("group:88")
    while (!resolveResponse) await wait(1)
    cfg.groupWhitelist.groups = []
    resolveResponse({ data: { reply: "不应发送", emotion: "neutral" } })
    await flushing
    assert.deepEqual(replies, [])
    await runtime.buffer.finish("group:88")
    assert.equal(calls, 1)
  } finally {
    await runtime.dispose()
  }
})

test("私聊事件贯通触发、回复、session 结束和记忆评估", async () => {
  const cfg = {
    enabled: true,
    trigger: {
      nicknames: ["派蒙"],
      privateTrigger: true,
      groupMentionTrigger: true,
      groupNicknameTrigger: true,
      ignoreBotSelf: true,
      ignoreCommandPrefixes: ["#", "＃", "*", "%"],
    },
    conversation: {
      debounceMs: 5,
      activeWindowMs: 10,
      collectAllNonCommandInActiveGroupSession: true,
      collectPrivateFollowupWithoutTrigger: true,
      maxContextBatches: 4,
    },
    deepseek: {
      apiKey: "test",
      model: "deepseek-flash",
      thinking: { type: "disabled" },
    },
    memory: {
      enabled: true,
      userMemoryEnabled: true,
      maxParticipantMemoriesForPrompt: 8,
      maxMemoryCharsForPrompt: 1000,
      evaluationModel: "deepseek-flash",
      evaluationMaxTokens: 1000,
      evaluationTemperature: 0.2,
      maxSessionMessagesForEvaluation: 100,
      maxSessionCharsForEvaluation: 10000,
      maxStoredMemoryChars: 8000,
    },
    runtime: { saveFailedMemoryEvaluations: true, maxFailedMemoryEvaluationFiles: 20 },
    reply: { split: false, minDelayMs: 0, maxDelayMs: 0, sendRetries: 0 },
    stickers: { enabled: false, sendAfterText: true },
  }
  const config = {
    load: async () => cfg,
    getPersona: () => "派蒙人设",
    getStickers: () => ({}),
    close: async () => {},
  }
  let apiCalls = 0
  const client = {
    complete: async ({ messages }) => {
      apiCalls++
      if (messages[0].content.includes("评估一次 QQ"))
        return {
          content: '{"version":1}',
          data: {
            version: 1,
            sessionSummary: "测试",
            userMemoryUpdates: [
              {
                userId: "123456",
                shouldUpdateMemory: true,
                updateReason: "明确要求",
                newMemory: "喜欢简洁回答",
              },
            ],
          },
        }
      return {
        content: '{"reply":"你好呀","emotion":"happy"}',
        data: { reply: "你好呀", emotion: "happy" },
      }
    },
  }
  const applied = []
  const logged = []
  const modelLogger = {
    write: async (event, data) => {
      logged.push({ event, data })
      return true
    },
  }
  const memoryStore = {
    readMany: async participants =>
      Object.fromEntries(
        Object.values(participants).map(item => [
          item.userId,
          { userId: item.userId, displayName: item.displayName, memory: "" },
        ]),
      ),
    applySessionEvaluation: async value => applied.push(value),
    saveFailedEvaluation: async () => {},
  }
  const runtime = new PaimonRuntime({
    config,
    client,
    memoryStore,
    modelLogger,
    stickerSender: async () => false,
    logger: () => {},
  })
  const replies = []
  const event = {
    isPrivate: true,
    isGroup: false,
    self_id: "999999",
    user_id: "123456",
    sender: { nickname: "旅行者" },
    message: [{ type: "text", text: "请记住我喜欢简洁回答" }],
    reply: async value => {
      replies.push(value)
      return { message_id: String(replies.length) }
    },
  }
  assert.equal(await runtime.handleEvent(event), true)
  await wait(60)
  assert.deepEqual(replies, ["你好呀"])
  assert.equal(apiCalls, 2)
  assert.equal(applied.length, 1)
  assert.equal(applied[0].updates[0].newMemory, "喜欢简洁回答")
  assert.deepEqual(
    logged.map(item => item.event),
    ["reply_sent", "memory_applied"],
  )
  assert.equal(logged[0].data.reply, "你好呀")
  assert.equal(runtime.hasSession("private:user:123456"), false)
  await runtime.dispose()
})

test("指令与养成共用事件准入，保留各功能的开关、游戏及凭据限制", async t => {
  const runtime = new PaimonRuntime()
  t.after(() => runtime.dispose())
  const cfg = {
    enabled: true, commandRouting: { enabled: true }, buildAnalysis: { enabled: true, games: ["gs"] },
    deepseek: { apiKey: "test" }, groupWhitelist: { enabled: true, groups: ["88"] },
    trigger: { privateTrigger: false },
  }
  const group = { isGroup: true, group_id: "88", self_id: "9", user_id: "1" }
  const direct = { isPrivate: true, self_id: "9", user_id: "1" }
  const check = e => [runtime.commands.enabled(e, cfg), runtime.buildAnalysis.enabled(e, cfg, "gs")]
  assert.deepEqual(check(group), [true, true])
  assert.equal(runtime.buildAnalysis.enabled(group, cfg, "sr"), false)
  for (const e of [direct, { ...group, group_id: "99" }, { ...group, user_id: "9" },
    { ...group, [commandSynthetic]: true }, { self_id: "9", user_id: "1" }])
    assert.deepEqual(check(e), [false, false])
  cfg.trigger.privateTrigger = true
  assert.deepEqual(check(direct), [true, true])
  cfg.deepseek.apiKey = ""
  assert.deepEqual(check(group), [true, false])
  cfg.enabled = false
  assert.deepEqual(check(group), [false, false])
})

test("同批上下文、搜索和表情按实时凭据与白名单复核，关表情只取消表情", async t => {
  const cfg = {
    enabled: true, groupWhitelist: { enabled: true, groups: ["88"] },
    deepseek: { apiKey: "test" }, stickers: { enabled: true }, webSearch: { enabled: true, apiKey: "search" },
    reply: { minDelayMs: 0, maxDelayMs: 0 },
    conversation: { recentContext: { enabled: true, persist: false } },
  }
  const runtime = new PaimonRuntime({
    config: { load: async () => cfg },
    recentContextStore: { configure: async () => {}, chats: new Map() },
    webSearchService: { configure: async () => {} },
  })
  t.after(() => runtime.dispose())
  const session = { id: "s", scene: "group", groupId: "88", sessionKey: "group:88" }
  const checks = [], sent = []
  // Change the settings after registration, before a direct command hint is sent.
  runtime.commands.prepare = async () => {
    const [context] = runtime.contextJobs, [search] = runtime.researchJobs, [sticker] = runtime.stickerJobs
    cfg.stickers.enabled = false
    runtime.revalidateStickers(cfg)
    const states = async () => [await runtime.contextAllowed(context), await runtime.researchAllowed(search)]
    checks.push(sticker.controller.signal.aborted, await states())
    cfg.deepseek.apiKey = "changed"
    checks.push(await states())
    cfg.deepseek.apiKey = "test"
    checks.push(await states())
    cfg.groupWhitelist.groups = []
    return { hint: "撤白后不能发送" }
  }
  const result = await runtime.replyBatch({ session, replyBatchMessages: [{ userId: "1", text: "看看面板" }],
    replyEvent: { reply: async text => sent.push(text) } })
  assert.deepEqual(checks, [true, [true, true], [false, false], [false, false]])
  assert.equal(result.origin, "command")
  assert.equal(result.failed, true)
  assert.deepEqual(sent, [])
  assert.equal(runtime.stickerJobs.size + runtime.contextJobs.size + runtime.researchJobs.size, 0)
})

test("直接路由提前返回，普通批次先组织上下文再请求模型，异常仅发一次兜底", async t => {
  const calls = []
  let mode = "direct"
  const cfg = { enabled: true, deepseek: { apiKey: "test" }, memory: { enabled: true, userMemoryEnabled: true },
    reply: { minDelayMs: 0, maxDelayMs: 0, split: false }, stickers: { enabled: false } }
  const runtime = new PaimonRuntime({
    config: { load: async () => cfg, getPersona: () => "派蒙", getStickers: () => ({}) },
    memoryStore: { readMany: async () => { calls.push("memory"); return {} } },
    knowledgeProvider: async () => { calls.push("knowledge"); return { text: "" } },
    client: { complete: async () => {
      calls.push("model")
      if (mode === "error") throw Error("offline")
      return { data: { reply: "正常回复", emotion: "neutral" } }
    } },
    modelLogger: { write: async event => calls.push(event) }, logger: () => {},
  })
  t.after(() => runtime.dispose())
  runtime.buildAnalysis.select = () => { calls.push("analysis"); return null }
  runtime.signatureWeapons.select = async () => { calls.push("atlas"); return null }
  runtime.commands.prepare = async () => {
    calls.push("route")
    return mode === "direct" ? { direct: { action: "invoke_command" } } : null
  }
  runtime.commands.invoke = async () => { calls.push("command"); return { attempts: 1, successes: 1 } }
  const session = { id: "s", scene: "private", sessionKey: "private:user:1", participants: {}, sessionBatches: [] }
  const e = { isPrivate: true, user_id: "1", self_id: "2", reply: async text => { calls.push(text); return true } }
  const run = () => runtime.replyBatch({ session, replyBatchEvents: [e], replyEvent: e,
    replyBatchMessages: [{ userId: "1", text: "派蒙你好", displayName: "甲" }] })
  assert.equal((await run()).origin, "command")
  const route = ["analysis", "atlas", "route"]
  assert.deepEqual(calls.splice(0), [...route, "command"])
  mode = "chat"
  assert.deepEqual((await run()).sentSegments, ["正常回复"])
  const chat = [...route, "memory", "knowledge", "model"]
  assert.deepEqual(calls.splice(0), [...chat, "正常回复", "reply_sent"])
  mode = "error"
  assert.equal((await run()).failed, true)
  assert.deepEqual(calls, [...chat, "派蒙有点困了，稍后再聊吧", "reply_sent"])
})
