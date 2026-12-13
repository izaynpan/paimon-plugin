import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { PaimonConfig } from "../lib/config.js"

test("配置深合并、环境变量优先并支持热重载", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "paimon-config-"))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const dir = path.join(root, "config")
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(
    path.join(dir, "default.yaml"),
    JSON.stringify({
      enabled: true,
      deepseek: {
        apiKey: "file-key",
        apiKeyEnv: "TEST_DEEPSEEK_KEY",
        model: "deepseek-flash",
        timeoutMs: 60000,
      },
      persona: { file: "persona.md" },
      stickers: { enabled: true, mode: "legacy", configFile: "stickers.yaml" },
    }),
  )
  await fs.writeFile(
    path.join(dir, "config.yaml"),
    JSON.stringify({ deepseek: { timeoutMs: 1234 } }),
  )
  await fs.writeFile(path.join(dir, "persona.md"), "测试人设")
  await fs.writeFile(path.join(dir, "stickers.yaml"), JSON.stringify({ happy: ["a.jpg"] }))

  let changeHandler
  let closed = false
  const watcher = {
    on(event, handler) {
      if (event === "change") changeHandler = handler
      return this
    },
    async close() {
      closed = true
    },
  }
  const config = new PaimonConfig({
    root,
    env: { TEST_DEEPSEEK_KEY: "env-key" },
    yamlParser: JSON.parse,
    watcherFactory: () => watcher,
  })
  const loaded = await config.load()
  assert.equal(loaded.deepseek.model, "deepseek-flash")
  assert.equal(loaded.deepseek.timeoutMs, 1234)
  assert.equal(loaded.deepseek.apiKey, "env-key")
  assert.equal(config.getPersona(), "测试人设")
  assert.deepEqual(config.getStickers(), { happy: ["a.jpg"] })

  await config.startWatching()
  await fs.writeFile(
    path.join(dir, "config.yaml"),
    JSON.stringify({ deepseek: { timeoutMs: 4321 } }),
  )
  await changeHandler()
  assert.equal((await config.load()).deepseek.timeoutMs, 4321)
  await config.close()
  assert.equal(closed, true)
})

test("用户配置不存在时从默认配置创建", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "paimon-config-create-"))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const dir = path.join(root, "config")
  await fs.mkdir(dir, { recursive: true })
  const defaults = {
    deepseek: { apiKey: "", apiKeyEnv: "NONE", model: "deepseek-flash" },
    persona: { file: "persona.md" },
    stickers: { configFile: "stickers.yaml" },
  }
  await fs.writeFile(path.join(dir, "default.yaml"), JSON.stringify(defaults))
  await fs.writeFile(path.join(dir, "persona.md"), "人设")
  await fs.writeFile(path.join(dir, "stickers.yaml"), "{}")
  const config = new PaimonConfig({ root, env: {}, yamlParser: JSON.parse })
  await config.load()
  const created = JSON.parse(await fs.readFile(path.join(dir, "config.yaml"), "utf8"))
  assert.equal(created.deepseek.model, "deepseek-flash")
})

test("整组重载失败保留有效快照，连续保存、增删事件和不同订阅者互不影响", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "paimon-watch-"))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const dir = path.join(root, "config")
  await fs.mkdir(dir)
  const write = (name, data) => fs.writeFile(path.join(dir, name), data)
  await write("default.yaml", JSON.stringify({ enabled: true, deepseek: {}, groupWhitelist: { enabled: false, groups: [] },
    stickers: { enabled: true, mode: "legacy" } }))
  await write("config.yaml", '{"enabled":false}')
  await write("persona.md", "旧人设")
  await write("stickers.yaml", "{}")
  let closed = 0, created = 0, count = 0, reads = 0
  const handlers = {}, observe = () => count++
  const c = new PaimonConfig({ root, env: {}, yamlParser: data => { reads++; return JSON.parse(data) },
    watcherFactory: () => { created++; return { on: (type, fn) => { handlers[type] = fn }, close: () => closed++ } } })
  const broken = () => { throw Error("listener") }
  await Promise.all([c.startWatching(broken), c.startWatching(observe)])
  assert.equal(created, 1)
  const initial = await c.load()
  await write("persona.md", "新人设")
  await write("stickers.yaml", "[")
  await handlers.change()
  assert.equal(c.getPersona(), "旧人设")
  await write("stickers.yaml", "{}")
  for (const raw of ["{", "[]", '{"groupWhitelist":{"groups":"bad"}}']) {
    await write("config.yaml", raw)
    await handlers.change()
    assert.equal(await c.load(), initial)
  }
  await fs.unlink(c.userFile)
  await handlers.unlink()
  await assert.rejects(fs.stat(c.userFile), { code: "ENOENT" })
  assert.equal(count, 0)
  await write("config.yaml", '{"enabled":true}')
  await handlers.add()
  assert.equal(c.getPersona(), "新人设")
  assert.equal((await c.load()).enabled, true)
  assert.equal(count, 1)
  await c.close(broken)
  assert.equal(closed, 0)
  reads = 0
  await Promise.all([handlers.change(), handlers.change()])
  assert.equal(reads, 6)
  assert.equal(count, 3)
  await c.close(observe)
  assert.equal(closed, 1)
})

test("发行模板只列有效选项，保留记忆评估、失败留档及近期归档开关", async () => {
  const template = await fs.readFile(new URL("../config/default.yaml", import.meta.url), "utf8")
  assert.doesNotMatch(template, /^\s*(stream|updateMode|persistActiveSessions|groupSessionKey|privateSessionKey|guideDelayScale|maxTotalDelayMs|maxSegments)\s*:/m)
  assert.match(template, /^  evaluationModel: deepseek-flash\s*$/m)
  assert.match(template, /^  saveFailedMemoryEvaluations: true\b/m)
  assert.match(template, /^    persist: true\b/m)
})

test("旧配置冷启动与热重载忽略无效字段，保留有效覆盖、扩展项及原文件", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "paimon-legacy-"))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const config = new PaimonConfig({ root, env: {}, yamlParser: JSON.parse })
  await fs.mkdir(config.configDir)
  await fs.writeFile(config.defaultFile, JSON.stringify({
    deepseek: { model: "deepseek-flash", maxRetries: 1 },
    memory: { enabled: true, evaluationModel: "deepseek-flash" },
    runtime: { saveFailedMemoryEvaluations: true },
    conversation: { recentContext: { enabled: false, persist: true } },
  }))
  await fs.writeFile(path.join(config.configDir, "persona.md"), "测试人设")
  await fs.writeFile(path.join(config.configDir, "stickers.yaml"), "{}")
  for (const force of [false, true]) {
    const original = JSON.stringify({
      deepseek: { stream: true, maxRetries: force ? 2 : 0 },
      memory: { updateMode: "immediate", enabled: force },
      runtime: { persistActiveSessions: true, saveFailedMemoryEvaluations: false },
      conversation: { recentContext: { enabled: true, persist: force } },
      extension: { stream: true, updateMode: "custom" },
    })
    await fs.writeFile(config.userFile, original)
    const loaded = force ? await config.reload() : await config.load()
    assert.equal(Object.hasOwn(loaded.deepseek, "stream"), false)
    assert.equal(Object.hasOwn(loaded.memory, "updateMode"), false)
    assert.equal(Object.hasOwn(loaded.runtime, "persistActiveSessions"), false)
    assert.equal(loaded.deepseek.maxRetries, force ? 2 : 0)
    assert.equal(loaded.memory.enabled, force)
    assert.equal(loaded.memory.evaluationModel, "deepseek-flash")
    assert.equal(loaded.runtime.saveFailedMemoryEvaluations, false)
    assert.deepEqual(loaded.conversation.recentContext, { enabled: true, persist: force })
    assert.deepEqual(loaded.extension, { stream: true, updateMode: "custom" })
    assert.equal(await fs.readFile(config.userFile, "utf8"), original)
  }
})

test("仅启用 legacy 时要求旧表情映射有效，切换失败保留原快照", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "paimon-legacy-"))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const c = new PaimonConfig({ root, yamlParser: JSON.parse })
  await fs.mkdir(c.configDir)
  await fs.writeFile(c.defaultFile, '{"deepseek":{},"stickers":{"enabled":true,"mode":"contextual"}}')
  await fs.writeFile(path.join(c.configDir, "persona.md"), "人设")
  const write = (enabled, mode) => fs.writeFile(c.userFile, JSON.stringify({ stickers: { enabled, mode } }))
  await write(false, "legacy")
  assert.equal((await c.load()).stickers.enabled, false)
  await write(true, "contextual")
  await fs.writeFile(path.join(c.configDir, "stickers.yaml"), "[")
  const snapshot = await c.reload()
  assert.deepEqual(c.getStickers(), {})
  await write(true, "legacy")
  await assert.rejects(c.reload())
  assert.equal(await c.load(), snapshot)
  await fs.writeFile(path.join(c.configDir, "stickers.yaml"), '{"happy":["ok"]}')
  await c.reload()
  assert.deepEqual(c.getStickers(), { happy: ["ok"] })
  await write(true, "contextual")
  await c.reload()
  assert.deepEqual(c.getStickers(), {})
})

test("最后一个订阅者退出后重新初始化先重读公告配置，读取失败保留快照并恢复监听", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "paimon-resume-"))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const handlers = {}
  const c = new PaimonConfig({ root, yamlParser: JSON.parse,
    watcherFactory: () => ({ on: (event, listener) => { handlers[event] = listener }, close() {} }) })
  await fs.mkdir(c.configDir)
  await fs.writeFile(c.defaultFile, '{"deepseek":{},"newsPush":{"enabled":false}}')
  await fs.writeFile(path.join(c.configDir, "persona.md"), "人设")
  await fs.writeFile(path.join(c.configDir, "stickers.yaml"), "{}")
  const write = enabled => fs.writeFile(c.userFile, JSON.stringify({ newsPush: { enabled } }))
  await write(true)
  const listener = () => {}
  await c.startWatching(listener)
  assert.equal((await c.load()).newsPush.enabled, true)
  await c.close(listener)
  await write(false)
  const [first, second] = await Promise.all([c.load(), c.load()])
  assert.equal(first.newsPush.enabled, false)
  assert.equal(second, first)
  await c.startWatching(listener)
  await c.close(listener)
  await fs.writeFile(c.userFile, "[")
  await c.startWatching(listener)
  assert.equal(await c.load(), first)
  await write(true)
  await handlers.change()
  assert.equal((await c.load()).newsPush.enabled, true)
  await c.close(listener)
})
