import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { MemoryStore } from "../lib/memory-store.js"

async function makeStore(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "paimon-memory-"))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  return { store: new MemoryStore({ root }), root }
}

test("同一用户并发更新通过 Promise 队列串行化", async t => {
  const { store, root } = await makeStore(t)
  await Promise.all(
    Array.from({ length: 12 }, (_, index) =>
      store.update("123456", async record => {
        await new Promise(resolve => setTimeout(resolve, index % 3))
        record.stats.sessionCount++
        return record
      }),
    ),
  )
  const record = await store.read("123456")
  assert.equal(record.stats.sessionCount, 12)
  const files = await fs.readdir(path.join(root, "memory", "users"))
  assert.deepEqual(files, ["123456.json"])
})

test("session 评估只更新参与用户并合并统计", async t => {
  const { store } = await makeStore(t)
  const session = {
    groupId: "88",
    participants: {
      123456: { userId: "123456", displayName: "甲" },
      654321: { userId: "654321", displayName: "乙" },
    },
    sessionBatches: [{}, {}],
  }
  await store.applySessionEvaluation({
    session,
    updates: [
      { userId: "123456", shouldUpdateMemory: true, newMemory: "喜欢简短回答" },
      { userId: "999999", shouldUpdateMemory: true, newMemory: "不应写入" },
    ],
  })
  const first = await store.read("123456")
  const second = await store.read("654321")
  assert.equal(first.memory, "喜欢简短回答")
  assert.equal(first.stats.memoryUpdateCount, 1)
  assert.equal(first.stats.sessionCount, 1)
  assert.equal(first.stats.replyBatchCount, 2)
  assert.equal(first.stats.lastGroupId, "88")
  assert.equal(second.memory, "")
  assert.equal(second.stats.sessionCount, 1)
  await assert.rejects(store.read("../escape"), /非法 QQ 用户 ID/)
})

test("失败评估材料单独保存且按上限清理", async t => {
  const { store } = await makeStore(t)
  for (let index = 0; index < 3; index++) {
    await store.saveFailedEvaluation(
      { id: "session-" + index, participants: {}, sessionBatches: [] },
      new Error("boom"),
      {},
      2,
    )
    await new Promise(resolve => setTimeout(resolve, 4))
  }
  const files = await fs.readdir(store.failedDir)
  assert.equal(files.length, 2)
  assert.ok(files.every(file => file.endsWith(".json")))
})

test("损坏记忆首次写入前隔离原文件", async t => {
  const { store } = await makeStore(t)
  await fs.mkdir(store.usersDir, { recursive: true })
  await fs.writeFile(store.userFile("1"), "{broken")
  assert.equal((await store.read("1")).memory, "")
  await store.update("1", r => ({ ...r, memory: "new" }))
  const backup = (await fs.readdir(store.usersDir)).find(name => name.endsWith(".corrupt"))
  assert.equal(await fs.readFile(path.join(store.usersDir, backup), "utf8"), "{broken")
  assert.equal((await store.read("1")).memory, "new")
})

test("同一用户跨群评估从读取到写入串行，其他用户独立执行", async t => {
  const { store } = await makeStore(t)
  const { evaluateSessionMemory } = await import("../lib/memory-compressor.js")
  let release
  const gate = new Promise(resolve => { release = resolve })
  const seen = []
  const run = (id, userId) => evaluateSessionMemory({
    session: { id, participants: { [userId]: { userId } },
      sessionBatches: [{ messages: [{ userId, text: id }], reply: "ok" }] },
    config: { memory: { enabled: true, userMemoryEnabled: true } }, memoryStore: store,
    client: { complete: async ({ messages }) => {
      const old = JSON.parse(messages[1].content).participants[0].oldMemory
      seen.push(id)
      if (id === "A") await gate
      return { data: { userMemoryUpdates: [{ userId, shouldUpdateMemory: true, newMemory: old + id }] } }
    } },
  })
  const a = run("A", "1"), b = run("B", "1")
  await run("C", "2")
  assert.ok(!seen.includes("B"))
  release()
  await Promise.all([a, b])
  assert.equal((await store.read("1")).memory, "AB")
  assert.equal(store.evaluations.size, 0)
})
