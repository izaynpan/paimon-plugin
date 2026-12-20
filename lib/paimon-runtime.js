import { configManager, pluginRoot } from "./config.js"
import { ConversationBuffer } from "./conversation-buffer.js"
import { DeepSeekClient } from "./deepseek.js"
import { getKnowledgeContext } from "./knowledge-provider.js"
import { knowledgeOptions } from './knowledge/options.js'
import { WebSearchService, webSearchOptions, searchApiKey } from "./web-search.js"
import { evaluateSessionMemory } from "./memory-compressor.js"
import { MemoryStore } from "./memory-store.js"
import { ModelLogger } from "./model-logger.js"
import { selectiveGroupReplyEnabled } from "./prompt-builder.js"
import { UnansweredFollowUp } from "./unanswered-follow-up.js"
import { ReplyPacer } from "./reply-pacer.js"
import { CommandRouter } from "./command-router.js"
import { BuildAnalysis } from './build-analysis.js'
import { SignatureWeaponAtlas } from './signature-weapon-atlas.js'
import { RecentContextStore, recentOptions } from "./recent-context.js"
import { VisionService } from "./vision.js"
import { maybeSendSticker } from "./sticker-provider.js"
import { ContextualStickerSelector } from "./sticker-selector.js"
import { StickerCatalog } from "./sticker-catalog.js"
import { stickerOptions } from "./sticker-intent.js"
import { hasCommandPrefix, isGroupAllowed, sessionKeyFor } from "./trigger.js"
import { commandSynthetic } from "./command-bridge.js"
import { sessionAllowed, modelJobAllowed } from "./access-policy.js"
import { receiveMessage } from "./message-intake.js"
import { runChatBatch } from "./chat-service.js"
import { handleChatError } from "./response-service.js"

function safeDetails(details) {
  if (details instanceof Error)
    return {
      name: details.name,
      message: details.message,
      code: details.code,
      status: details.status,
    }
  return details
}

export function paimonLog(level, message, details) {
  const payload = details === undefined ? message : [message, safeDetails(details)]
  globalThis.Bot?.makeLog?.(level, payload, "Paimon")
}

export class PaimonRuntime {
  constructor({
    config = configManager,
    memoryStore,
    client,
    modelLogger,
    knowledgeProvider = getKnowledgeContext,
    webSearchService,
    recentContextStore,
    stickerSender = maybeSendSticker,
    stickerSelector,
    replyPacer,
    commandRouter,
    buildAnalysis,
    followUpTimers = {},
    logger = paimonLog,
  } = {}) {
    this.config = config
    this.logger = logger
    this.modelLogger = modelLogger || new ModelLogger({ logger })
    this.commands = commandRouter || new CommandRouter({ getConfig: () => this.config.load(),
      disposed: () => this.disposed, log: (...args) => this.modelLogger.write(...args),
      onReply: key => this.replyPacer.recordExternal(key),
      onCommand: e => {
        if (!this.eventTurns.has(e)) this.interruptStickers(e)
      } })
    this.buildAnalysis = buildAnalysis || new BuildAnalysis({ commands: this.commands,
      getConfig: () => this.config.load(), disposed: () => this.disposed,
      log: (...args) => this.modelLogger.write(...args) })
    this.signatureWeapons = new SignatureWeaponAtlas(this.commands)
    this.memoryStore = memoryStore || new MemoryStore({ logger })
    this.client =
      client ||
      new DeepSeekClient({
        getConfig: () => this.config.load(),
        logger,
        modelLogger: this.modelLogger,
      })
    this.knowledgeProvider = knowledgeProvider
    this.vision = new VisionService({ client: this.client, getConfig: () => this.config.load() })
    this.webSearchService = webSearchService || new WebSearchService({ logger })
    this.researchJobs = new Set()
    this.researchContexts = new Map()
    this.recentStore = recentContextStore || new RecentContextStore({ logger })
    this.contextJobs = new Set()
    this.preparedQuotes = new WeakMap()
    this.batchQuotes = new Map()
    this.retentionQueue = Promise.resolve()
    this.stickerSender = stickerSender
    this.stickerSelector = stickerSelector || new ContextualStickerSelector({ catalog: new StickerCatalog({ root: config.root || pluginRoot }) })
    this.stickerJobs = new Set()
    this.stickerTurns = new Map()
    this.eventTurns = new WeakMap()
    this.stickerMigrationWarned = false
    this.replyPacer = replyPacer || new ReplyPacer()
    this.initialized = false
    this.missingKeyWarned = false
    this.historyInitializations = new Map()
    this.panelVersions = new Map()
    this.messagePanelVersions = new WeakMap()
    this.disposed = false
    this.followUps = new UnansweredFollowUp({ runtime: this, ...followUpTimers })
    this.buffer = new ConversationBuffer({
      isCancelled: e => this.commands.cancelledRequest?.(e),
      onReplyBatch: input => this.replyBatch(input),
      onSessionEnd: (session, memory) => this.endSession(session, memory),
      onBatchComplete: input => this.followUps.afterBatch(input),
      onMessage: key => { this.followUps.onMessage(key); this.cancelStickers(key) },
      logger,
      now: () => this.replyPacer.now(),
    })
  }

  async initialize({ watch = true } = {}) {
    if (this.replyPacer.controller.signal.aborted)
      this.replyPacer = new ReplyPacer({ now: this.replyPacer.now,
        sleep: this.replyPacer.sleep, random: this.replyPacer.random })
    this.disposed = false
    this.revalidateStickers(await this.config.load())
    await this.prewarmKnowledge(await this.config.load())
    clearInterval(this.knowledgeTimer)
    this.knowledgeTimer = setInterval(() => {
      void this.config.load().then(config => this.prewarmKnowledge(config)).catch(() => {})
    }, 15000)
    this.knowledgeTimer.unref?.()
    await this.refreshRetention(await this.config.load(), true)
    clearInterval(this.retentionTimer)
    this.retentionTimer = setInterval(() => {
      void this.config.load().then(config => this.refreshRetention(config)).catch(() =>
        this.logger("warn", "近期缓存定期清理失败"))
    }, 60000)
    this.retentionTimer.unref?.()
    this.onReload ||= config => {
      this.buffer.discardMemory(session => config.memory?.enabled && config.memory.userMemoryEnabled &&
        sessionAllowed(session, config))
      this.followUps.revalidate(config)
      this.revalidateResearch(config)
      void this.prewarmKnowledge(config)
      this.revalidateStickers(config)
      this.commands.revalidate(config)
      this.buildAnalysis.revalidate(config)
      void this.refreshRetention(config).catch(() => this.logger("warn", "近期缓存配置更新失败"))
    }
    if (watch) await this.config.startWatching?.(this.onReload)
    this.initialized = true
    return this
  }

  handleEvent(e) {
    if (!e[commandSynthetic] && !this.eventTurns.has(e)) {
      const key = sessionKeyFor(e)
      if (hasCommandPrefix(e)) this.interruptStickers(e)
      else if (key) {
        if (!this.stickerTurns.has(key)) this.stickerTurns.set(key, Symbol())
        this.eventTurns.set(e, this.stickerTurns.get(key))
        if (this.stickerTurns.size > 2000) this.stickerTurns.delete(this.stickerTurns.keys().next().value)
      }
    }
    return receiveMessage(this, e)
  }

  async replyBatch({ session, replyBatchMessages, replyBatchEvents = [], replyBatchImages = [],
    replyEvent, replyStartedAt = this.replyPacer.now() }) {
    const config = await this.config.load()
    this.revalidateResearch(config)
    this.revalidateStickers(config)
    const stickerJob = this.startStickerJob(session, config, replyEvent)
    await this.refreshRetention(config)
    const contextJob = recentOptions(config).enabled ? { controller: new AbortController(), session,
      apiKey: config.deepseek?.apiKey, used: false, quoteUsed: false, timestamps: [] } : null
    if (contextJob) this.contextJobs.add(contextJob)
    const webEnabled = webSearchOptions(config).enabled
    const localOptions = knowledgeOptions(config)
    const knowledgeEnabled = localOptions.enabled && localOptions.provider !== 'none'
    const researchEnabled = webEnabled || knowledgeEnabled
    const researchJob = researchEnabled ? { controller: new AbortController(), session,
      apiKey: config.deepseek?.apiKey, searchApiKey: searchApiKey(config), used: knowledgeEnabled,
      webEnabled, knowledgeEnabled, knowledgeProvider: localOptions.provider,
      knowledgeCollections: [localOptions.lore, localOptions.characters, localOptions.university].join(':') } : null
    if (researchJob) this.researchJobs.add(researchJob)
    // Keep the original request snapshot and mutable send state local to this batch.
    // Live authorization is checked separately by canSend before delivery.
    const pacing = []
    const batch = {
      config, session, replyBatchMessages, replyBatchEvents, replyBatchImages, replyEvent,
      pendingQuestion: this.followUps.describe(session.sessionKey),
      pacing, stickerJob, contextJob, researchJob, commandBatch: false,
    }
    const panelVersions = replyBatchMessages.map((message, i) => {
      const key = session.sessionKey + ':' + message.userId
      return [key, this.messagePanelVersions.get(replyBatchEvents[i]) ?? this.panelVersions.get(key) ?? 0]
    })
    const sendOptions = {
      pacer: this.replyPacer, key: session.sessionKey, startedAt: replyStartedAt,
      options: config.reply, pace: this.replyPacer.sample(config.reply),
      canSend: async () => (batch.commandBatch || panelVersions.every(([key, version]) => version === (this.panelVersions.get(key) || 0))) &&
        (await this.isSessionAllowed(session)) &&
        (!batch.visionJob?.used || await this.vision.allowed(batch.visionJob)) &&
        (!contextJob || !contextJob.used || await this.contextAllowed(contextJob)) &&
        (!researchJob || !researchJob.used || await this.researchAllowed(researchJob)),
      onTiming: timing => pacing.push(timing), logger: this.logger,
    }
    batch.pacedReply = (value, kind) => sendOptions.pacer.send({ ...sendOptions,
      value, kind, isBatchFirst: !pacing.some(item => item.success), reply: text => replyEvent.reply(text) })
    batch.selective = selectiveGroupReplyEnabled(config, session.scene)
    batch.sendOptions = sendOptions
    if (!(await this.isSessionAllowed(session))) {
      this.finishStickerJob(stickerJob)
      if (researchJob) this.researchJobs.delete(researchJob)
      if (contextJob) this.contextJobs.delete(contextJob)
      return { reply: "", emotion: "neutral", failed: true }
    }
    try {
      batch.visionJob = this.vision.start(session, config)
      return await runChatBatch(this, batch)
    } catch (error) {
      return await handleChatError(this, batch, error)
    } finally {
      this.vision.finish(batch.visionJob)
      this.finishStickerJob(stickerJob)
      for (const message of replyBatchMessages) this.batchQuotes.delete(message.quoteToken)
      if (contextJob) { contextJob.controller.abort(); this.contextJobs.delete(contextJob) }
      if (researchJob) {
        researchJob.controller.abort()
        this.researchJobs.delete(researchJob)
      }
    }
  }

  retentionOperation(task) {
    const operation = this.retentionQueue.then(task)
    this.retentionQueue = operation.catch(() => {})
    return operation
  }

  async refreshRetention(config, force = false) {
    this.vision.revalidate(config)
    if (force || !this.visionCheckedAt || Date.now() - this.visionCheckedAt >= 60000) {
      this.vision.prune(config)
      this.visionCheckedAt = Date.now()
    }
    const o = recentOptions(config)
    const quoteScope = JSON.stringify([config.enabled, o.enabled, o.quoted, o.retentionMs, config.groupWhitelist])
    if (!config.enabled || !o.enabled || !o.quoted || this.quoteScope !== undefined && this.quoteScope !== quoteScope) {
      this.batchQuotes.clear()
      this.preparedQuotes = new WeakMap()
    }
    this.quoteScope = quoteScope
    for (const job of this.contextJobs)
      if (this.disposed || !modelJobAllowed(job, config) || !o.enabled || job.quoteUsed && !o.quoted ||
          job.timestamps.some(t => Date.now() - t >= o.retentionMs)) job.controller.abort()
    for (const pending of this.historyInitializations.values())
      if (pending.lookupQuote && (!config.enabled || !o.enabled || !o.quoted ||
          pending.groupId != null && !isGroupAllowed(pending.groupId, config))) pending.controller.abort()
    if (force || o.enabled || this.retentionStarted) {
      this.retentionStarted = true
      const signature = JSON.stringify([config.enabled, o, config.groupWhitelist,
        webSearchOptions(config), searchApiKey(config)])
      // Ordinary untriggered group traffic must not serialize every saved conversation.
      // Actual reads still prune immediately; idle cleanup runs at least once per minute.
      if (!force && this.retentionSignature === signature && Date.now() - this.retentionCheckedAt < 60000) return
      this.retentionSignature = signature
      this.retentionCheckedAt = Date.now()
      await this.retentionOperation(async () => {
        const latest = await this.config.load()
        await this.recentStore.configure(latest)
        await this.webSearchService.configure?.(latest)
      })
    }
  }

  async contextAllowed(job) {
    await this.refreshRetention(await this.config.load())
    return !job.controller.signal.aborted
  }

  revalidateResearch(config) {
    const partition = searchApiKey(config)
    const { enabled: webEnabled, cacheTtlMs: ttl } = webSearchOptions(config)
    if (this.lastSearchKey !== undefined && this.lastSearchKey !== partition ||
        !config.enabled || !webEnabled) this.researchContexts.clear()
    this.lastSearchKey = partition
    for (const context of this.researchContexts.values()) context.sources = context.sources
      .filter(s => Date.now() - Date.parse(s.fetchedAt) < ttl)
      .map(s => ({ ...s, expiresAt: Date.parse(s.fetchedAt) + ttl }))
    if (!this.researchJobs.size) return
    const local = knowledgeOptions(config)
    const knowledgeEnabled = local.enabled && local.provider !== 'none'
    const collections = [local.lore, local.characters, local.university].join(':')
    for (const job of this.researchJobs)
      if (this.disposed || !modelJobAllowed(job, config) || webEnabled !== job.webEnabled ||
          knowledgeEnabled !== job.knowledgeEnabled || local.provider !== job.knowledgeProvider ||
          collections !== job.knowledgeCollections || job.webEnabled && partition !== job.searchApiKey)
        job.controller.abort()
  }

  async researchAllowed(job) {
    const config = await this.config.load()
    this.revalidateResearch(config)
    return !job.controller.signal.aborted
  }

  interruptStickers(e) {
    const key = sessionKeyFor(e)
    if (!key || e[commandSynthetic] || String(e.user_id) === String(e.self_id)) return
    // Invalidate earlier events still waiting for history, debounce or a follow-up timer.
    this.stickerTurns.delete(key)
    this.eventTurns.set(e, null)
    this.cancelStickers(key)
  }

  startStickerJob(session, config, e) {
    const { enabled, mode } = stickerOptions(config)
    if (!enabled || (this.eventTurns.has(e) && this.eventTurns.get(e) !== this.stickerTurns.get(session.sessionKey))) return null
    const job = { controller: new AbortController(), session, mode,
      apiKey: config.deepseek?.apiKey, baseUrl: config.deepseek?.baseUrl }
    this.stickerJobs.add(job)
    return job
  }

  finishStickerJob(job) {
    if (!job) return
    job.controller.abort()
    this.stickerJobs.delete(job)
  }

  cancelStickers(sessionKey) {
    for (const job of this.stickerJobs) if (job.session.sessionKey === sessionKey) job.controller.abort()
  }

  revalidateStickers(config) {
    const { enabled, mode } = stickerOptions(config)
    if (enabled && mode === "contextual" && config.stickers?.sendAfterText === false && !this.stickerMigrationWarned) {
      this.stickerMigrationWarned = true
      this.logger("warn", "语境表情模式只在文字全部成功后发送；sendAfterText:false 不适用。要保留先图后文，请显式设置 stickers.mode: legacy")
    }
    for (const job of this.stickerJobs)
      if (this.disposed || !modelJobAllowed(job, config) || !enabled || job.mode !== mode ||
          config.deepseek.baseUrl !== job.baseUrl) job.controller.abort()
  }

  async stickersAllowed(job) {
    this.revalidateStickers(await this.config.load())
    // A message may have arrived between flush taking its snapshot and this job registering.
    const current = this.buffer.get(job.session.sessionKey)
    if (current && (current.id !== job.session.id || current.pendingMessages.length)) job.controller.abort()
    return !job.controller.signal.aborted
  }

  async endSession(session, memory = session) {
    this.vision.contexts.delete(session.id)
    this.buildAnalysis.endSession(session.sessionKey)
    this.cancelStickers(session.sessionKey)
    this.researchContexts.delete(session.id)
    this.followUps.cancel(session.sessionKey, "session_end")
    const config = await this.config.load()
    if (!memory || !(await this.isSessionAllowed(session))) return
    return evaluateSessionMemory({
      allowed: async () => {
        const latest = await this.config.load()
        return latest.memory?.enabled && latest.memory.userMemoryEnabled &&
          latest.deepseek?.apiKey === config.deepseek?.apiKey && latest.deepseek?.baseUrl === config.deepseek?.baseUrl &&
          await this.isSessionAllowed(session)
      },
      session: memory,
      config,
      client: this.client,
      memoryStore: this.memoryStore,
      logger: this.logger,
      modelLogger: this.modelLogger,
    })
  }

  hasSession(sessionKey) {
    return this.buffer.has(sessionKey)
  }

  async isSessionAllowed(session) {
    const config = await this.config.load()
    return !this.disposed && sessionAllowed(session, config)
  }

  async prewarmKnowledge(config) {
    if (this.disposed || !config.enabled || !knowledgeOptions(config).enabled || knowledgeOptions(config).provider === 'none') return
    try { await this.knowledgeProvider.prewarm?.(); this.knowledgeWarmWarning = false }
    catch {
      if (!this.knowledgeWarmWarning) this.logger('warn', '知识索引预热失败，请检查构建与版本状态')
      this.knowledgeWarmWarning = true
    }
  }

  async dispose() {
    this.vision.clear()
    this.buildAnalysis.dispose()
    clearInterval(this.knowledgeTimer)
    this.commands.dispose()
    this.disposed = true
    for (const job of this.stickerJobs) job.controller.abort()
    this.stickerJobs.clear()
    this.stickerTurns.clear()
    clearInterval(this.retentionTimer)
    for (const job of this.contextJobs) job.controller.abort()
    this.contextJobs.clear()
    this.batchQuotes.clear()
    this.preparedQuotes = new WeakMap()
    for (const job of this.researchJobs) job.controller.abort()
    this.researchJobs.clear()
    this.researchContexts.clear()
    this.followUps.dispose()
    this.replyPacer.dispose()
    for (const pending of this.historyInitializations.values()) pending.controller.abort()
    this.historyInitializations.clear()
    this.buffer.dispose()
    await this.retentionQueue
    await this.recentStore.tail
    await this.webSearchService.file?.tail
    this.recentStore.chats.clear()
    this.recentStore.loaded = false
    this.recentStore.saved = false
    this.webSearchService.cache?.clear()
    this.webSearchService.evidence?.clear()
    this.webSearchService.loaded = false
    await this.config.close?.(this.onReload)
    this.initialized = false
  }
}

export const paimonRuntime = new PaimonRuntime()
