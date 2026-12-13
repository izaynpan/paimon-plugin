import { randomUUID } from "node:crypto"
import { commandSynthetic } from "./command-bridge.js"
import { batchLimits } from "./conversation-buffer.js"
import { getPreTriggerHistory, historyEnabled, historyOptions, messageTime } from "./history-provider.js"
import { selectiveGroupReplyEnabled } from "./prompt-builder.js"
import { quoteId, readQuotedMessage } from "./quoted-message.js"
import { recentOptions, messageNamespace } from "./recent-context.js"
import { evaluateTrigger, extractText, imageSources, isGroupAllowed, messageFromEvent, sessionKeyFor } from "./trigger.js"

// A screenshot question must not silently turn into a lookup of the sender's account.
export function asksAboutAttachment(e, config, text) {
  return config.vision?.enabled === true && (imageSources(e).length > 0 ||
    config.vision.quoted !== false && quoteId(e) && /这张|这图|图里|图上|截图|分析|评价|这套|这个面板/.test(text ?? extractText(e)))
}

export async function receiveMessage(runtime, e) {
  if (e[commandSynthetic]) return false
  const config = await runtime.config.load()
  if (config.commandRouting?.enabled && config.commandRouting.invoke !== false)
    runtime.commands.captureCancellation?.(e)
  runtime.followUps.revalidate(config)
  runtime.revalidateResearch(config)
  runtime.revalidateStickers(config)
  runtime.commands.revalidate(config)
  runtime.buildAnalysis.revalidate(config)
  await runtime.refreshRetention(config)
  // Configuration changes only affect subsequent work; abort our optional reads on observed revocation.
  for (const pending of runtime.historyInitializations.values())
    if (!config.enabled || !config.deepseek?.apiKey ||
        pending.lookupQuote && (!recentOptions(config).enabled || !recentOptions(config).quoted) ||
        !pending.lookupQuote && !historyEnabled(config) ||
        pending.groupId != null && !isGroupAllowed(pending.groupId, config)) pending.controller.abort()
  if (runtime.disposed || !config.enabled) return false
  const text = extractText(e)
  const sessionKey = sessionKeyFor(e)
  const attachment = asksAboutAttachment(e, config, text)
  const analysis = !attachment && await runtime.buildAnalysis.request(e, config)
  if (analysis?.cancelled) return true
  const panel = !attachment && (analysis || await runtime.commands.panelRequest?.(e, config))
  // Entity/target resolution can outlast a concurrent history lookup.
  if (runtime.disposed) return false
  if (runtime.commands.wasCancelled?.(e)) return true
  const initializing = runtime.historyInitializations.get(sessionKey)
  const hasActiveSession = Boolean(initializing) || runtime.buffer.has(sessionKey)
  const cancelText = /^(?:(?:派蒙)[，,\s]*)?(?:取消|停止)(?:分析|养成分析|属性计算|计算|测算)|(?:别|不要|不用)(?:再)?(?:分析|计算|算)/.test(text)
  const pendingCancel = cancelText && runtime.buildAnalysis.isResolving(e)
  let decision = evaluateTrigger({ e, text, config, hasActiveSession: hasActiveSession || (e.isGroup && pendingCancel) })
  if (!decision.accepted && panel && e.isGroup && isGroupAllowed(e.group_id, config))
    decision = { accepted: true, text, reason: 'panel-request' }
  if (!decision.accepted) return false
  const namespace = messageNamespace(e), id = String(e.message_id ?? "")
  if (id && (runtime.buffer.hasMessage(sessionKey, namespace, id) ||
      initializing?.queue.some(item => String(item.message_id ?? "") === id && messageNamespace(item) === namespace))) return true

  // Cancellation is a control action even when there is no room for another chat message.
  const directed = messageFromEvent(e, text, config.trigger?.nicknames || ["派蒙"])
  const stop = !analysis?.forbid && (e.isPrivate || directed.mentionsBot || directed.matchedBotNames.length > 0) &&
    /(?:别|不要|不用)(?:再)?(?:查了|搜了|联网了|说了|回复了)|(?:停止|取消)(?:查询|搜索|联网|回复)|(?:别|不要|不用)(?:联网|搜索|回复)(?:了|[，。！!?？\s]|$)/.test(text)
  const cancelAnalysis = stop || cancelText
  if (stop) {
    for (const job of runtime.researchJobs)
      if (job.session.sessionKey === sessionKey) job.controller.abort()
    runtime.commands.cancel(sessionKey, e.user_id)
    // A new request can include a no-network constraint of its own.
    runtime.commands.captureCancellation?.(e, true)
  }
  if (cancelAnalysis) runtime.buildAnalysis.cancel(e)
  const limits = batchLimits(config.conversation)
  if (pendingCancel || !runtime.buffer.canAccept(sessionKey, decision.text.length + (initializing?.chars || 0), limits, initializing?.queue.length)) {
    if (cancelAnalysis) {
      runtime.buffer.rememberMessage(sessionKey, namespace, id)
      runtime.cancelStickers(sessionKey)
      return true
    }
    runtime.logger("warn", "聊天批次达到容量上限，本条未接纳")
    return false
  }
  if (analysis && !cancelAnalysis) runtime.buildAnalysis.admit(e, analysis)
  else if (panel && !cancelAnalysis) {
    runtime.buildAnalysis.cancel(e)
    if (panel.id === `${panel.game}.panel.show` && panel.args?.character)
      runtime.buildAnalysis.remember?.(e, { game: panel.game, character: panel.args.character, targetUserId: panel.targetUserId, kind: 'panel' })
  }
  const panelKey = sessionKey + ':' + e.user_id
  if (panel) runtime.panelVersions.set(panelKey, (runtime.panelVersions.get(panelKey) || 0) + 1)
  runtime.messagePanelVersions.set(e, runtime.panelVersions.get(panelKey) || 0)
  while (runtime.panelVersions.size > 2000) runtime.panelVersions.delete(runtime.panelVersions.keys().next().value)
  // Cancel immediately, including while an accepted message waits for optional quote/history reads.
  runtime.cancelStickers(sessionKey)

  if (!config.deepseek?.apiKey) {
    if (!runtime.missingKeyWarned) {
      runtime.logger("error", "paimon-plugin 未配置 DEEPSEEK_API_KEY")
      runtime.missingKeyWarned = true
      if (e.isMaster) await e.reply("paimon-plugin 尚未配置 DeepSeek API key")
    }
    return true
  }
  runtime.missingKeyWarned = false

  if (initializing) {
    if (initializing.queue.length >= 50) {
      initializing.controller.abort()
      await initializing.promise
      return runtime.handleEvent(e)
    }
    if (panel) {
      initializing.panelEvents ??= new Map()
      initializing.panelEvents.set(e, runtime.commands.generation)
    }
    initializing.chars += decision.text.length
    initializing.queue.push(e)
    return true
  }
  const lookupHistory = !panel && e.isGroup && !hasActiveSession && !runtime.buffer.get(sessionKey) && historyEnabled(config)
  // Panel routing uses the current event, never the quoted message. Avoid reapplying the chat-only trigger.
  const lookupQuote = !panel && recentOptions(config).enabled && recentOptions(config).quoted && Boolean(quoteId(e))
  if ((lookupHistory || lookupQuote) && runtime.historyInitializations.size < 8) {
    const pending = { groupId: e.group_id, queue: [e], chars: decision.text.length, controller: new AbortController(),
      lookupHistory, lookupQuote, hadActive: hasActiveSession }
    runtime.historyInitializations.set(sessionKey, pending)
    pending.promise = initializeGroupHistory(runtime, sessionKey, pending, config)
    await pending.promise
    return true
  }
  enqueueEvent(runtime, e, decision.text, config, !hasActiveSession)
  return true
}

function enqueueEvent(runtime, e, text, config, renewWindow, preceding = []) {
  const sessionKey = sessionKeyFor(e)
  const message = messageFromEvent(e, text, config.trigger?.nicknames || [])
  if (config.vision?.enabled === true) message.images = imageSources(e)
  message.namespace = messageNamespace(e)
  if (quoteId(e)) message.replyTo = quoteId(e)
  const prepared = runtime.preparedQuotes.get(e)
  if (prepared) {
    message.quoteToken = randomUUID()
    runtime.batchQuotes.set(message.quoteToken, prepared)
    while (runtime.batchQuotes.size > 200) runtime.batchQuotes.delete(runtime.batchQuotes.keys().next().value)
    runtime.preparedQuotes.delete(e)
  }
  const limits = batchLimits(config.conversation)
  const batchOptions = {
    limits, memory: config.memory, snapshot: false,
    sessionKey,
    scene: e.isGroup ? "group" : "private",
    groupId: e.group_id || "",
    debounceMs: config.conversation?.debounceMs,
    activeWindowMs: config.conversation?.activeWindowMs,
    selectiveReply: selectiveGroupReplyEnabled(config, e.isGroup ? "group" : "private"),
    renewWindow,
  }
  // Reserve space for the live question before adding optional history.
  for (const item of [...preceding, message]) {
    if (runtime.buffer.hasMessage(sessionKey, item.namespace || message.namespace, item.messageId)) continue
    if (item !== message && !runtime.buffer.canAccept(sessionKey, message.text.length + item.text.length, limits, 1)) continue
    runtime.buffer.addMessage({ ...batchOptions, message: { namespace: messageNamespace(e), ...item, event: item === message ? e : undefined } })
  }
}

async function initializeGroupHistory(runtime, sessionKey, pending, config) {
  const e = pending.queue[0]
  try {
    const start = performance.now()
    if (pending.lookupQuote) {
      const quoted = await readQuotedMessage({ e, config, store: runtime.recentStore,
        onVerified: config.vision?.enabled && config.vision.quoted !== false
          ? (row, sender) => runtime.vision.captureQuote(e, row, sender) : undefined,
        signal: pending.controller.signal, timeoutMs: 1500 })
      const latest = await runtime.config.load()
      if (!runtime.disposed && !pending.controller.signal.aborted && recentOptions(latest).enabled && recentOptions(latest).quoted)
        runtime.preparedQuotes.set(e, quoted)
      await runtime.modelLogger.write("quote_lookup", { reason: quoted.reason,
        found: Boolean(quoted.quote), elapsedMs: Math.round(performance.now() - start), sessionKey }, latest)
    }
    const budget = recentOptions(config).enabled ? Math.max(0, Math.min(historyOptions(config).timeoutMs,
      1500 - (performance.now() - start))) : historyOptions(config).timeoutMs
    const result = pending.lookupHistory ? await getPreTriggerHistory({ e,
      onPrevious: config.vision?.enabled ? row => runtime.vision.capturePrevious(e, row, config) : undefined,
      config: { ...config, conversation: { ...config.conversation, preTrigger: {
        ...config.conversation?.preTrigger, historyTimeoutMs: budget } } }, signal: pending.controller.signal })
      : { messages: [], status: "skipped", reason: "not_needed" }
    const latest = await runtime.config.load()
    if (runtime.disposed || runtime.historyInitializations.get(sessionKey) !== pending) return
    const allowed = latest.enabled && latest.deepseek?.apiKey && (!e.isGroup || isGroupAllowed(e.group_id, latest))
    const firstDecision = evaluateTrigger({ e, text: extractText(e), config: latest, hasActiveSession: pending.hadActive })
    // Delete before synchronous queue draining so subsequent messages use the normal session path.
    runtime.historyInitializations.delete(sessionKey)
    let preceding = result.messages
    if (!allowed || !firstDecision.accepted || pending.controller.signal.aborted || !historyEnabled(latest)) {
      preceding = []
      result.status = "skipped"
      result.reason = "revoked"
    }
    const options = historyOptions(latest)
    const queuedIds = new Set(pending.queue.map(event => String(event.message_id ?? "")).filter(Boolean))
    preceding = preceding.filter(message => !queuedIds.has(message.messageId) &&
      message.timestamp >= messageTime(e.time) - options.windowMs).slice(-options.maxMessages)
    const limits = batchLimits(latest.conversation)
    let available = limits.chars - pending.chars
    preceding = preceding.slice().reverse().filter((m, i) => {
      if (pending.queue.length + i >= limits.count || m.text.length > available) return false
      available -= m.text.length
      return true
    }).reverse()
    if (allowed && firstDecision.accepted) {
      enqueueEvent(runtime, e, firstDecision.text, latest, !pending.hadActive, preceding)
      for (const next of pending.queue.slice(1)) {
        const decision = evaluateTrigger({ e: next, text: extractText(next), config: latest, hasActiveSession: true })
        if (pending.panelEvents?.has(next)) {
          runtime.commands.revalidate(latest)
          if (pending.panelEvents.get(next) !== runtime.commands.generation) continue
          enqueueEvent(runtime, next, extractText(next), latest, false)
        } else if (decision.accepted) enqueueEvent(runtime, next, decision.text, latest, false)
      }
    }
    const { messages, ...trace } = result
    if (pending.lookupHistory) await runtime.modelLogger.write("history_lookup", { ...trace, selected: preceding.length,
      sessionKey, sessionId: runtime.buffer.get(sessionKey)?.id, groupId: String(e.group_id) }, latest)
  } finally {
    if (runtime.historyInitializations.get(sessionKey) === pending) runtime.historyInitializations.delete(sessionKey)
    pending.controller.abort()
  }
}
