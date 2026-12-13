import fs from "node:fs/promises"
import { constants } from "node:fs"
import path from "node:path"
import { pluginRoot } from "./paths.js"
import { memoryLimit } from "./memory-compressor.js"

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

export function deepMerge(base, override) {
  if (!isObject(base)) return override
  const result = { ...base }
  if (!isObject(override)) return result
  for (const [key, value] of Object.entries(override))
    result[key] = isObject(value) && isObject(base[key]) ? deepMerge(base[key], value) : value
  return result
}

async function readYaml(file, parser) {
  const content = await fs.readFile(file, "utf8")
  const parse = parser || (await import("yaml")).default.parse
  const value = parse(content)
  if (!isObject(value)) throw new TypeError("配置必须是 YAML 映射")
  return value
}

// Validate known fields before switching snapshots. Allow extra/legacy keys.
function checkShape(defaults, value) {
  for (const [key, expected] of Object.entries(defaults)) {
    const field = value[key]
    if (Array.isArray(expected)) {
      if (!Array.isArray(field)) throw new TypeError("配置列表格式错误")
    } else if (isObject(expected)) {
      if (!isObject(field)) throw new TypeError("配置分组格式错误")
      checkShape(expected, field)
    } else if (typeof expected === "boolean" && typeof field !== "boolean") {
      throw new TypeError("开关必须为布尔值")
    }
  }
}

export class PaimonConfig {
  constructor({ root = pluginRoot, env = process.env, watcherFactory, yamlParser } = {}) {
    this.root = path.resolve(root)
    this.env = env
    this.watcherFactory = watcherFactory
    this.yamlParser = yamlParser
    this.configDir = path.join(this.root, "config")
    this.defaultFile = path.join(this.configDir, "default.yaml")
    this.userFile = path.join(this.configDir, "config.yaml")
    this.cache = null
    this.persona = ""
    this.stickers = {}
    this.watcher = null
    this.loading = null
    this.refreshOnResume = false
    this.watcherPaused = false
    this.resuming = null
    this.listeners = new Set()
  }

  async ensureUserConfig() {
    await fs.mkdir(this.configDir, { recursive: true })
    try {
      await fs.access(this.userFile)
    } catch (error) {
      if (error.code !== "ENOENT") throw error
      await fs.copyFile(this.defaultFile, this.userFile, constants.COPYFILE_EXCL)
        .catch(e => { if (e.code !== "EEXIST") throw e })
    }
  }

  async load({ force = false } = {}) {
    // Changes while the last watcher was closed have no filesystem event.
    // Chat and news must await the same first read before using the old cache.
    if (!force && this.refreshOnResume) {
      this.refreshOnResume = false
      const read = this.reload().catch(() => {
        globalThis.Bot?.makeLog?.("error", "paimon-plugin 恢复监听时读取配置失败，继续使用上次有效配置", "Paimon")
        return this.cache
      }).finally(() => { if (this.resuming === read) this.resuming = null })
      this.resuming = read
    }
    if (!force && this.resuming) return this.resuming
    if (this.cache && !force) return this.cache
    if (this.loading && !force) return this.loading
    // A second save during a read must start a new read, even if the first fails.
    const previous = this.loading
    const operation = (async () => {
      if (previous) await previous.catch(() => {})
      if (!this.cache) await this.ensureUserConfig()
      const defaults = await readYaml(this.defaultFile, this.yamlParser)
      const user = await readYaml(this.userFile, this.yamlParser)
      const config = deepMerge(defaults, user)
      checkShape(defaults, config)
      if (!isObject(config.deepseek)) throw new TypeError("缺少模型配置")
      for (const key of ["maxSessionMessagesForEvaluation", "maxSessionCharsForEvaluation"])
        if (config.memory?.[key] !== undefined) config.memory[key] = memoryLimit(config.memory[key])
      // Older installations may have copied these inactive defaults. Only
      // remove them from the effective configuration, never rewrite user YAML.
      delete config.deepseek.stream
      delete config.memory?.updateMode
      delete config.runtime?.persistActiveSessions
      const personaFile = path.resolve(this.configDir, config.persona?.file || "persona.md")
      const persona = await fs.readFile(personaFile, "utf8")
      if (!persona.trim()) throw new TypeError("人设文件为空")
      const stickers = config.stickers?.enabled === true && config.stickers.mode === "legacy"
        ? await readYaml(path.resolve(this.configDir, config.stickers.configFile || "stickers.yaml"), this.yamlParser)
        : {}
      const envName = String(config.deepseek?.apiKeyEnv || "DEEPSEEK_API_KEY")
      config.deepseek.apiKey = String(this.env[envName] || config.deepseek?.apiKey || "").trim()
      this.persona = persona
      this.stickers = stickers
      this.cache = config
      return config
    })()
    this.loading = operation
    try { return await operation }
    finally { if (this.loading === operation) this.loading = null }
  }

  reload() {
    return this.load({ force: true })
  }

  async startWatching(onReload) {
    // An observer may have read the cache before the last edit during downtime.
    if (this.watcherPaused) {
      this.watcherPaused = false
      this.refreshOnResume = true
    }
    await this.load()
    const watch = this.watcherFactory || (await import("chokidar")).default.watch
    if (!this.watcher) {
      const watcher = watch(this.configDir, { ignoreInitial: true })
      this.watcher = watcher
      const changed = async () => {
        try {
          const config = await this.reload()
          if (this.watcher !== watcher) return
          for (const listener of this.listeners) {
            try { await listener?.(config) }
            catch { globalThis.Bot?.makeLog?.("warn", "paimon-plugin 配置变更通知失败", "Paimon") }
          }
          globalThis.Bot?.makeLog?.("mark", "paimon-plugin 配置已重新加载", "Paimon")
        } catch {
          // Parser exceptions may contain whole YAML lines, including secrets.
          globalThis.Bot?.makeLog?.("error", "paimon-plugin 配置重载失败，继续使用上次有效配置，请检查配置、人设与表情文件", "Paimon")
        }
      }
      for (const event of ["change", "add", "unlink"]) watcher.on(event, changed)
    }
    this.listeners.add(onReload)
    return this.watcher
  }

  async close(onReload) {
    if (arguments.length) this.listeners.delete(onReload)
    else this.listeners.clear()
    if (this.listeners.size) return
    const watcher = this.watcher
    this.watcher = null
    if (watcher && this.cache) {
      this.refreshOnResume = true
      this.watcherPaused = true
    }
    await watcher?.close?.()
  }

  getPersona() {
    return this.persona
  }

  getStickers() {
    return this.stickers
  }
}

export const configManager = new PaimonConfig()
export { pluginRoot }
