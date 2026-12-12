import { randomUUID } from "node:crypto"
import { readKnowledge } from "./knowledge-provider.js"
import { buildChatMessages } from "./prompt-builder.js"
import { recentOptions, messageNamespace } from "./recent-context.js"
import { sessionAllowed } from "./access-policy.js"
import { webSearchOptions } from "./web-search.js"

// The caller owns the jobs. Attach usage and expiry data to the same jobs
// that are checked before each request and delivery.
export async function prepareChatContext(runtime, batch, commandContext) {
  const { config, session, replyBatchMessages, replyBatchEvents, replyBatchImages, replyEvent,
    visionJob, contextJob, researchJob, pendingQuestion } = batch
  const researchEnabled = Boolean(researchJob)
  const knowledgeEnabled = researchJob?.knowledgeEnabled
  const imageContext = visionJob
    ? await runtime.vision.prepare(visionJob, replyBatchMessages, replyBatchEvents, replyBatchImages) : null
  if (visionJob?.controller.signal.aborted || imageContext && !(await runtime.vision.allowed(visionJob)))
    return null
  if (imageContext) await runtime.modelLogger.write("vision_summary", {
    sessionId: session.id, sessionKey: session.sessionKey, requests: visionJob.requests,
    current: imageContext.current.length, previous: imageContext.previous.length,
    unavailable: imageContext.current.filter(item => item.description === "图片未能识别").length,
    omitted: imageContext.omitted, timedOut: visionJob.timedOut,
  }, config)
  let recentContext = null, recentEvidence
  if (contextJob) {
    const latestQuote = [...replyBatchMessages].reverse().find(m => m.replyTo)
    const quoted = runtime.batchQuotes.get(latestQuote?.quoteToken)
    let quote = recentOptions(config).quoted ? quoted?.quote : null
    if (quote?.source === "local" && Date.now() - quote.timestamp >= recentOptions(config).retentionMs) quote = null
    const selected = await runtime.recentStore.select(config, { session, messages: replyBatchMessages, quote })
    if (quote || selected?.batches.length || replyBatchMessages.some(m => m.replyTo)) {
      recentContext = { batches: selected?.batches || [], quotedMessage: quote || null,
        quoteStatus: quoted?.reason || "unavailable" }
      if (quote?.sessionId === session.id && session.sessionBatches.some(b =>
        (b.messages || []).some(m => m.namespace === quote.namespace && m.messageId === quote.messageId) ||
        b.reply?.split("\n").includes(quote.text)))
        recentContext.quotedMessage = { ...quote, text: undefined, source: "active_context" }
      while (JSON.stringify(recentContext).length > 10000 && recentContext.quotedMessage?.text) {
        recentContext.quotedMessage = { ...recentContext.quotedMessage,
          text: recentContext.quotedMessage.text.slice(0, -100), truncated: true }
      }
      contextJob.used = true
      contextJob.quoteUsed = Boolean(quote)
      contextJob.timestamps = (selected?.batches || []).map(b => b.createdAt)
    }
    if (researchEnabled && selected?.evidenceKeys.length)
      recentEvidence = await runtime.webSearchService.readEvidence?.(selected.evidenceKeys, config)
    await runtime.modelLogger.write("recent_context", { sessionKey: session.sessionKey,
      batches: selected?.batches.length || 0, quoted: Boolean(quote),
      retentionMs: recentOptions(config).retentionMs, persisted: recentOptions(config).persist,
      searchCacheTtlMs: webSearchOptions(config).cacheTtlMs }, config)
  }
  const memoryLimit = config.memory?.maxParticipantMemoriesForPrompt || 8
  const participantMemories =
    config.memory?.enabled && config.memory?.userMemoryEnabled
      ? await runtime.memoryStore.readMany(session.participants, memoryLimit)
      : {}
  const knowledgeRequestId = randomUUID()
  const providerArgs = {
    e: replyEvent,
    session,
    replyBatchMessages,
    participantMemories,
    config,
    recentContext,
    knowledgeRequest: {},
  }
  const knowledge = await readKnowledge(runtime.knowledgeProvider, providerArgs,
    { signal: researchJob?.controller.signal })
  if (knowledgeEnabled) await runtime.modelLogger.write('knowledge_lookup', {
    requestId: knowledgeRequestId, sessionId: session.id, sessionKey: session.sessionKey, phase: 'initial', diagnostics: knowledge.diagnostics,
    revision: knowledge.revision, status: knowledge.status, reason: knowledge.retrievalReason, snapshotIssue: knowledge.snapshotIssue,
    sourceIds: knowledge.citations.map(item => item.id), truncated: knowledge.truncated,
  }, config)
  const messages = buildChatMessages({
    session,
    replyBatchMessages,
    participantMemories,
    knowledge: researchEnabled ? { text: "" } : knowledge,
    config,
    persona: runtime.config.getPersona(),
    pendingQuestion,
    imageContext,
    recentContext,
    commandRouting: Boolean(commandContext?.sources.length),
  })
  return { messages, knowledge, knowledgeRequestId, providerArgs, recentEvidence, imageContext }
}

export function archiveReply(runtime, { config, session, messages, replyEvent, contextJob }) {
  if (!recentOptions(config).enabled) return undefined
  const id = randomUUID(), createdAt = Date.now(), replies = []
  return ({ result, value, kind }) => runtime.retentionOperation(async () => {
    if (kind !== "text" || runtime.disposed || contextJob?.controller.signal.aborted) return
    const latest = await runtime.config.load()
    if (!sessionAllowed(session, latest) || !recentOptions(latest).enabled) return
    const ids = Array.isArray(result?.message_id) ? result.message_id :
      [result?.message_id ?? result?.data?.message_id]
    // Only unambiguous single-message receipts provide a quote mapping.
    replies.push({ text: value, timestamp: Date.now(), userId: String(replyEvent.self_id || ""), displayName: "派蒙",
      namespace: messageNamespace(replyEvent), messageId: ids.length === 1 && ids[0] != null ? String(ids[0]) : "" })
    const evidence = runtime.researchContexts.get(session.id)
    const evidenceKey = evidence ? await runtime.webSearchService.saveEvidence?.(evidence, latest) || "" : ""
    await runtime.recentStore.record(latest, { session, messages, replies, id, createdAt, evidenceKey })
  })
}
