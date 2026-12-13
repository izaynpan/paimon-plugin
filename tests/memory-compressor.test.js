import test from "node:test"
import assert from "node:assert/strict"
import {
  buildMemoryEvaluationMessages,
  evaluateSessionMemory,
  validateMemoryEvaluation,
} from "../lib/memory-compressor.js"

const session = {
  id: "s1",
  scene: "group",
  groupId: "88",
  participants: {
    123456: { userId: "123456", displayName: "甲" },
    654321: { userId: "654321", displayName: "乙" },
  },
  sessionBatches: [
    {
      messages: [{ userId: "123456", displayName: "甲", text: "请记住我喜欢简洁回答" }],
      reply: "记住啦",
    },
  ],
}

const config = {
  deepseek: { apiKey: "x", model: "deepseek-flash" },
  memory: {
    enabled: true,
    userMemoryEnabled: true,
    evaluationModel: "deepseek-flash",
    evaluationMaxTokens: 1600,
    evaluationTemperature: 0.2,
    maxSessionMessagesForEvaluation: 100,
    maxSessionCharsForEvaluation: 12000,
    maxStoredMemoryChars: 8000,
  },
  runtime: { saveFailedMemoryEvaluations: true, maxFailedMemoryEvaluationFiles: 20 },
}

test("记忆评估 Prompt 包含旧记忆和本次有效发言", () => {
  const messages = buildMemoryEvaluationMessages({
    session,
    memories: {
      123456: { memory: "旧记忆" },
      654321: { memory: "" },
    },
    config,
  })
  assert.match(messages[0].content, /合法 JSON/)
  assert.match(messages[1].content, /旧记忆/)
  assert.match(messages[1].content, /喜欢简洁回答/)
})

test("只接受参与用户的合法记忆更新", () => {
  const result = validateMemoryEvaluation(
    {
      sessionSummary: "摘要",
      userMemoryUpdates: [
        {
          userId: "123456",
          shouldUpdateMemory: true,
          updateReason: "明确要求",
          newMemory: "喜欢简洁回答",
        },
        {
          userId: "999999",
          shouldUpdateMemory: true,
          updateReason: "越权",
          newMemory: "不应写入",
        },
      ],
    },
    ["123456", "654321"],
  )
  assert.equal(result.userMemoryUpdates.length, 1)
  assert.equal(result.userMemoryUpdates[0].userId, "123456")
})

test("评估成功应用更新，失败则保留旧记忆并保存材料", async () => {
  const applied = []
  const failed = []
  const memoryStore = {
    readMany: async () => ({
      123456: { memory: "旧记忆" },
      654321: { memory: "" },
    }),
    applySessionEvaluation: async value => applied.push(value),
    saveFailedEvaluation: async (...args) => failed.push(args),
  }
  const successClient = {
    complete: async () => ({
      content: '{"ok":true}',
      data: {
        version: 1,
        sessionSummary: "摘要",
        userMemoryUpdates: [
          {
            userId: "123456",
            shouldUpdateMemory: true,
            updateReason: "明确要求",
            newMemory: "喜欢简洁回答",
          },
        ],
      },
    }),
  }
  await evaluateSessionMemory({ session, config, client: successClient, memoryStore })
  assert.equal(applied.length, 1)
  assert.equal(applied[0].updates[0].newMemory, "喜欢简洁回答")

  const failureClient = { complete: async () => { throw new Error("api down") } }
  await evaluateSessionMemory({ session, config, client: failureClient, memoryStore })
  assert.equal(failed.length, 1)
  assert.equal(applied.length, 2)
  assert.deepEqual(applied[1].updates, [])
})

test("失败聊天不发起记忆评估，混合会话排除仅失败用户", async () => {
  const failed = { failed: true, messages: [{ userId: "654321", text: "失败内容" }] }
  const input = { config, session: { ...session, sessionBatches: [failed] },
    memoryStore: { readMany: async () => ({}), applySessionEvaluation: async () => {} },
    client: { complete: async ({ messages }) => {
      assert.doesNotMatch(messages[1].content, /654321|失败内容/)
      return { data: { userMemoryUpdates: [] } }
    } } }
  assert.equal((await evaluateSessionMemory(input)).skipped, true)
  input.session.sessionBatches.push(...session.sessionBatches)
  assert.ok((await evaluateSessionMemory(input)).evaluation)
})

test("旧会话持久化字段不影响失败材料开关，关闭留档时只更新评估统计", async () => {
  const applied = []
  let saves = 0
  const result = await evaluateSessionMemory({
    session,
    config: { ...config, runtime: { persistActiveSessions: true, saveFailedMemoryEvaluations: false } },
    client: { complete: async () => { throw Error("offline") } },
    memoryStore: {
      readMany: async () => ({ 123456: { memory: "旧记忆" } }),
      saveFailedEvaluation: async () => { saves++ },
      applySessionEvaluation: async value => applied.push(value),
    },
  })
  assert.equal(result.error.message, "offline")
  assert.equal(saves, 0)
  assert.equal(applied.length, 1)
  assert.deepEqual(applied[0].updates, [])
  assert.equal(applied[0].evaluationAttempted, true)
})

test("默认字符预算包含昵称和换行，截掉发言的用户不读旧记忆、不加锁、不更新", async () => {
  const input = { ...session, sessionBatches: [{ messages: [
    { userId: "123456", displayName: "甲", text: "字".repeat(11990) },
    { userId: "654321", displayName: "乙", text: "已截掉" },
  ], reply: "好" }] }
  let locked, read, payload, applied
  const result = await evaluateSessionMemory({ config, session: input, memoryStore: {
    withEvaluationLock: (ids, run) => { locked = ids; return run() },
    readMany: async participants => { read = Object.keys(participants); return { 654321: { memory: "旧记忆" } } },
    applySessionEvaluation: async data => { applied = data },
  }, client: { complete: async ({ messages }) => {
    payload = JSON.parse(messages[1].content)
    return { data: { userMemoryUpdates: [{ userId: "654321", shouldUpdateMemory: true, newMemory: "越权" }] } }
  } } })
  assert.deepEqual(locked, ["123456"])
  assert.deepEqual(read, locked)
  assert.deepEqual(payload.participants.map(p => p.userId), locked)
  assert.ok(payload.transcript.length <= 12000)
  assert.doesNotMatch(payload.transcript, /654321|已截掉/)
  assert.deepEqual(result.evaluation.userMemoryUpdates, [])
  assert.deepEqual(Object.keys(applied.session.participants), locked)
  assert.deepEqual(applied.updates, [])
})

test("预算只够发言者标签时不调用记忆模型，缩短条数时同步收窄参与者", async () => {
  const first = session.sessionBatches[0].messages[0]
  const input = { ...session, sessionBatches: [{ messages: [first, { userId: "654321", text: "第二条" }] }] }
  const limited = { memory: { ...config.memory, maxSessionCharsForEvaluation: "[甲 | 123456] ".length } }
  assert.equal((await evaluateSessionMemory({ session: input, config: limited })).skipped, true)
  const messages = buildMemoryEvaluationMessages({ session: input, memories: {},
    config: { memory: { ...config.memory, maxSessionMessagesForEvaluation: 1 } } })
  assert.doesNotMatch(messages[1].content, /654321|第二条/)
})

test("字符串预算与数值预算截取相同的文本和参与者", () => {
  const input = { ...session, sessionBatches: [{ messages: [
    { userId: "123456", displayName: "甲", text: "字".repeat(100) },
    { userId: "654321", displayName: "乙", text: "第二条" },
  ], reply: "好" }] }
  const prompt = (count, chars) => JSON.parse(buildMemoryEvaluationMessages({
    session: input, memories: {}, config: { memory: {
      maxSessionMessagesForEvaluation: count, maxSessionCharsForEvaluation: chars,
    } },
  })[1].content)
  assert.deepEqual(prompt(" 2 ", "40"), prompt(2, 40))
  assert.deepEqual(prompt("1", "500"), prompt(1, 500))
  assert.equal(prompt("2", "40").transcript.length, 40)
  assert.deepEqual(prompt("1", "500").participants.map(p => p.userId), ["123456"])
})
