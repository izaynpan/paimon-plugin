import test from "node:test"
import assert from "node:assert/strict"
import { ConversationBuffer, batchLimits } from "../lib/conversation-buffer.js"

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const setTimer = (fn, ms) => ({ handle: setTimeout(fn, ms) })
const clearTimer = timer => clearTimeout(timer.handle)

function message(userId, text, event = {}) {
  return {
    userId,
    displayName: "用户" + userId,
    text,
    timestamp: Date.now(),
    event,
  }
}

test("未配置活跃窗口时，回复完成后默认等待 90 秒结束会话", async () => {
  const timers = []
  const buffer = new ConversationBuffer({
    now: () => 1000,
    setTimer: (fn, ms) => {
      const timer = { fn, ms }
      timers.push(timer)
      return timer
    },
    clearTimer: () => {},
    onReplyBatch: async () => ({ reply: "你好" }),
  })
  try {
    buffer.addMessage({ sessionKey: "group:88", scene: "group", message: message("1", "派蒙") })
    assert.equal(timers.at(-1).ms, 3000)
    await buffer.flush("group:88")
    assert.equal(timers.at(-1).ms, 90000)
    assert.equal(buffer.has("group:88"), true)
  } finally {
    buffer.dispose()
  }
})

test("3 秒语义防抖合并消息，活跃窗口结束后只评估一次", async () => {
  const replies = []
  const ended = []
  const buffer = new ConversationBuffer({
    setTimer,
    clearTimer,
    onReplyBatch: async input => {
      replies.push(input)
      return { reply: "统一回复", emotion: "neutral" }
    },
    onSessionEnd: async session => ended.push(session),
  })
  buffer.addMessage({
    sessionKey: "group:88",
    scene: "group",
    groupId: "88",
    message: message("1", "第一条"),
    debounceMs: 8,
    activeWindowMs: 12,
  })
  await wait(2)
  buffer.addMessage({
    sessionKey: "group:88",
    scene: "group",
    groupId: "88",
    message: message("2", "第二条"),
    debounceMs: 8,
    activeWindowMs: 12,
  })
  await wait(40)
  assert.equal(replies.length, 1)
  assert.deepEqual(
    replies[0].replyBatchMessages.map(item => item.text),
    ["第一条", "第二条"],
  )
  assert.equal(ended.length, 1)
  assert.equal(ended[0].sessionBatches.length, 1)
  assert.equal(buffer.has("group:88"), false)
})

test("回复期间的新消息进入下一批，同一 session 不并发调用模型", async () => {
  let active = 0
  let maxActive = 0
  let calls = 0
  let release
  let notifyStarted
  const started = new Promise(resolve => {
    notifyStarted = resolve
  })
  const gate = new Promise(resolve => {
    release = resolve
  })
  const buffer = new ConversationBuffer({
    setTimer,
    clearTimer,
    onReplyBatch: async () => {
      calls++
      active++
      maxActive = Math.max(maxActive, active)
      if (calls === 1) {
        notifyStarted()
        await gate
      }
      active--
      return { reply: "回复" + calls, emotion: "neutral" }
    },
  })
  buffer.addMessage({
    sessionKey: "private:user:1",
    scene: "private",
    message: message("1", "第一批"),
    debounceMs: 3,
    activeWindowMs: 100,
  })
  await started
  buffer.addMessage({
    sessionKey: "private:user:1",
    scene: "private",
    message: message("1", "回复中发来的第二批"),
    debounceMs: 3,
    activeWindowMs: 100,
  })
  release()
  await wait(20)
  assert.equal(calls, 2)
  assert.equal(maxActive, 1)
  assert.equal(buffer.get("private:user:1").sessionBatches.length, 2)
  buffer.dispose()
})

test("普通群聊持续发言也按首条12秒截止，已到期不再接受普通续话", async () => {
  let now = 0, timer
  const b = new ConversationBuffer({ now: () => now, clearTimer: () => {},
    setTimer: (fn, ms) => (timer = { fn, deadline: now + ms }) })
  for (let i = 0; i < 12; i++) {
    now = i * 1000
    b.addMessage({ sessionKey: "g", scene: "group", message: message("1", "你好") })
    assert.equal(timer.deadline, Math.min(12000, now + 3000))
  }
  now = 90000
  assert.equal(b.has("g"), false)
  b.dispose()
})

test("排队期间控制数量和总字符，触顶立即调度，保留已接纳消息", async () => {
  let release, timer
  const b = new ConversationBuffer({ onReplyBatch: () => new Promise(resolve => { release = resolve }),
    setTimer: (fn, ms) => (timer = { fn, ms }), clearTimer: () => {} })
  const add = text => b.addMessage({ sessionKey: "g", scene: "group", message: message("1", text),
    limits: batchLimits({ maxBatchMessages: 2, maxBatchChars: 6 }) })
  add("本批")
  const pending = b.flush("g")
  add("一二三")
  assert.equal(add("四五六七"), false)
  add("四")
  assert.equal(add("五"), false)
  release({ reply: "好" })
  await pending
  assert.equal(timer.ms, 0)
  assert.deepEqual(b.get("g").pendingMessages.map(m => m.text), ["一二三", "四"])
  b.dispose()
})

test("近期批次和记忆材料分别有界，早期有效发言不会被后续沉默冲掉", async () => {
  let ended, memory
  const b = new ConversationBuffer({
    onReplyBatch: async ({ session }) => session.completedBatches < 3 ? { reply: "回复" } : { skipped: true },
    onSessionEnd: (snapshot, evaluation) => { ended = snapshot; memory = evaluation },
  })
  for (let i = 0; i < 15; i++) {
    b.addMessage({ sessionKey: "g", scene: "group", message: message(String(i), "消息" + i),
      limits: batchLimits({ maxContextBatches: 2 }),
      memory: { enabled: true, userMemoryEnabled: true, maxSessionMessagesForEvaluation: 4 } })
    await b.flush("g")
    assert.ok(b.get("g").sessionBatches.length <= 2)
  }
  await b.finish("g")
  assert.equal(ended.completedBatches, 15)
  assert.deepEqual(Object.keys(ended.participants), ["13", "14"])
  assert.deepEqual(Object.keys(memory.participants), ["0", "1"])
  assert.equal(memory.sessionBatches.length, 2)
  assert.equal(memory.sessionBatches[0].messages[0].text, "消息0")
  assert.ok(!("event" in memory.sessionBatches[0].messages[0]))
})

test("记忆中途关闭再开启，旧会话不再提供评估材料，新会话可正常评估", async () => {
  const results = []
  const b = new ConversationBuffer({ onReplyBatch: async () => ({ reply: "回复" }),
    onSessionEnd: (snapshot, memory) => results.push(memory) })
  const turn = async text => {
    b.addMessage({ sessionKey: "g", scene: "group", message: message("1", text),
      memory: { enabled: true, userMemoryEnabled: true } })
    await b.flush("g")
  }
  await turn("旧消息")
  b.discardMemory(() => false)
  await turn("同一会话")
  await b.finish("g")
  await turn("新会话")
  await b.finish("g")
  assert.equal(results[0], null)
  assert.deepEqual(results[1].sessionBatches.map(batch => batch.messages[0].text), ["新会话"])
})

test("独立去重只记最近2000个标识，重传不续期，结束会话后清空", async () => {
  let now = 0
  const b = new ConversationBuffer({ now: () => now, setTimer: () => null, onReplyBatch: () => ({ reply: "好" }) })
  const add = async id => {
    b.addMessage({ sessionKey: "g", scene: "group", limits: batchLimits({ maxContextBatches: 1 }),
      message: { ...message("1", "正文"), namespace: "bot", messageId: id } })
    await b.flush("g")
  }
  await add("old")
  await add("new")
  now = 299999
  assert.ok(b.hasMessage("g", "bot", "old"))
  now++
  assert.equal(b.hasMessage("g", "bot", "old"), false)
  assert.ok(b.hasMessage("g", "bot", "new"))
  for (let i = 0; i < 2001; i++) b.rememberMessage("g", "bot", String(i))
  assert.equal(b.hasMessage("g", "bot", "0"), false)
  assert.ok(b.hasMessage("g", "bot", "1"))
  await b.finish("g")
  assert.equal(b.hasMessage("g", "bot", "1"), false)
})

test("会话收集阶段计算回复标签和换行，只有标签的下一位用户不进材料", async () => {
  let material
  const b = new ConversationBuffer({ onReplyBatch: () => ({ reply: "好" }),
    onSessionEnd: (_, memory) => { material = memory } })
  const text = "[用户1 | 1] 甲\n[机器人] 好\n[用户2 | 2] "
  const memory = { enabled: true, userMemoryEnabled: true, maxSessionCharsForEvaluation: text.length }
  for (const id of ["1", "2"]) {
    b.addMessage({ sessionKey: "g", scene: "group", message: message(id, id === "1" ? "甲" : "乙"), memory })
    await b.flush("g")
  }
  await b.finish("g")
  assert.deepEqual(Object.keys(material.participants), ["1"])
  assert.equal(material.sessionBatches.length, 1)
  assert.equal(material.sessionBatches[0].reply, "好")
})
