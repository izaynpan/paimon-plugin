import { commandOptions } from "./command-catalog.js"
import { prepareChatContext } from "./context-service.js"
import { asksAboutAttachment } from "./message-intake.js"
import { normalizeChatResponse } from "./prompt-builder.js"
import { completeWithResearch } from "./research.js"
import { deliverChat } from "./response-service.js"
import { sendConversationSticker } from "./sticker-delivery.js"

// Direct routes take precedence. Both direct and model-selected commands
// pass through the same invocation and live permission checks.
export async function runChatBatch(runtime, batch) {
  const { session, config, replyBatchMessages, replyBatchEvents, visionJob,
    researchJob, sendOptions, pacing, pacedReply } = batch
  const recordExternal = (e, receipt, value) => {
    runtime.replyPacer.recordExternal(session.sessionKey)
    runtime.vision.rememberSent(visionJob, e, receipt, value)
  }
  const analysis = runtime.buildAnalysis.select(replyBatchMessages, replyBatchEvents)
  if (analysis && !analysis.cancelled) return await runtime.buildAnalysis.run({ selection: analysis, config,
    client: runtime.client, service: runtime.webSearchService, knowledgeProvider: runtime.knowledgeProvider,
    persona: runtime.config.getPersona?.() || '',
    sessionAllowed: async () => await runtime.isSessionAllowed(session) && runtime.buffer.get(session.sessionKey)?.id === session.id,
    onImage: (receipt, value) => recordExternal(analysis.e, receipt, value),
    onAdvice: batch.stickerJob && (({ data, current, reply, config, allowed }) =>
      sendConversationSticker(runtime, { ...batch, config, replyEvent: analysis.e,
        sendOptions: { ...sendOptions, replyKind: 'guide', canSend: allowed } },
      data, { current, reply, recent: '' })),
    sendText: (e, value, allowed, signal) => runtime.replyPacer.send({ ...sendOptions, value, kind: 'text', signal,
      replyKind: 'guide',
      isBatchFirst: !pacing.some(item => item.success), canSend: allowed, reply: text => e.reply(text) }) })
  // A newer panel request in the same debounce batch must still execute.
  // Remove revoked analysis sources before routing, and never send their
  // original questions through the ordinary model path again.
  const commandIndices = replyBatchMessages.map((_, i) => i).filter(i =>
    (!analysis?.cancelled || !runtime.buildAnalysis.events.has(replyBatchEvents[i])) &&
    !runtime.commands.wasCancelled?.(replyBatchEvents[i]) &&
    !asksAboutAttachment(replyBatchEvents[i], config))
  const commandMessages = commandIndices.map(i => replyBatchMessages[i]), commandEvents = commandIndices.map(i => replyBatchEvents[i])
  const weapon = await runtime.signatureWeapons.select(commandMessages, commandEvents, session, config)
  if (weapon) {
    if (runtime.commands.wasCancelled?.(weapon.e)) return { reply: '', origin: 'command', failed: true }
    const key = session.sessionKey + ':' + weapon.e.user_id
    const generation = runtime.commands.generation, cancellation = runtime.commands.cancellations.get(key)
    const allowed = async () => {
      const latest = await runtime.config.load()
      runtime.commands.revalidate(latest)
      const opts = commandOptions(latest)
      return runtime.commands.enabled(weapon.e, latest) && opts.invoke && !opts.disabledRows.includes(weapon.row) &&
        runtime.commands.generation === generation && runtime.commands.cancellations.get(key) === cancellation &&
        runtime.buffer.get(session.sessionKey)?.id === session.id && await sendOptions.canSend()
    }
    return await runtime.signatureWeapons.run(weapon, { config, service: runtime.webSearchService, signal: researchJob?.controller.signal,
      onSearch: () => { if (researchJob) researchJob.used = true },
      allowed, onReply: (receipt, value) => recordExternal(weapon.e, receipt, value),
      log: (event, data) => runtime.modelLogger.write(event, data, config) })
  }
  const commandContext = await runtime.commands.prepare(commandMessages, commandEvents, config, { acceptedConversation: true })
  if (commandContext?.cancelled) return { reply: '', origin: 'command', failed: true }
  const invoke = async data => {
    batch.commandBatch = true
    const invoked = await runtime.commands.invoke(data, commandContext, config,
      async () => await sendOptions.canSend() && runtime.buffer.get(session.sessionKey)?.id === session.id,
      (e, receipt, value) => runtime.vision.rememberSent(visionJob, e, receipt, value))
    const responded = (invoked.attempts || 0) > 0
    const hasSent = (invoked.successes || 0) > 0
    let summary = hasSent ? '已由游戏功能回复（不代表查询成功）' : ''
    if (!responded && !['duplicate', 'cancelled'].includes(invoked.status) && commandContext?.capabilities.length && await sendOptions.canSend()) {
      summary = invoked.status === 'cooldown' ? '刚刚已经查过啦，稍等一下再试吧'
        : invoked.status === 'rejected' ? '还没确认清楚要查哪项，告诉派蒙具体游戏和角色吧'
          : invoked.status === 'context_busy' ? '你还有其他功能的交互没结束，先完成或退出后再试吧'
            : invoked.command ? `这次没拿到回复，可以稍后手动发送「${invoked.command}」试试`
              : '这次没拿到回复，稍后再试试原来的指令吧'
      if (!(await pacedReply(summary, 'text'))) summary = ''
    }
    return { reply: summary, emotion: 'neutral', origin: 'command', failed: !hasSent && !summary,
      followUpComplete: false, followUpMeta: null }
  }
  if (commandContext?.hint) {
    const sent = await pacedReply(commandContext.hint, 'text')
    return { reply: sent ? commandContext.hint : '', emotion: 'neutral', origin: 'command', failed: !sent }
  }
  if (commandContext?.direct) return await invoke(commandContext.direct)
  if (analysis?.cancelled) return { reply: '', emotion: 'neutral', origin: 'command', failed: true }
  return requestChat(runtime, batch, commandContext, invoke)
}

async function requestChat(runtime, batch, commandContext, invoke) {
  const { session, config, sendOptions, contextJob, researchJob, visionJob, selective } = batch
  const researchEnabled = Boolean(researchJob)
  const context = await prepareChatContext(runtime, batch, commandContext)
  if (!context) return { reply: "", emotion: "neutral", failed: true }
  const { messages, knowledge, knowledgeRequestId, providerArgs, recentEvidence, imageContext } = context
  if (!(await sendOptions.canSend()))
    return { reply: "", emotion: "neutral", failed: true }
  const request = {
    messages,
    signal: contextJob?.controller.signal,
    json: true,
    config: imageContext ? { ...config, logging: { ...config.logging, includePrompt: false } } : config,
    trace: {
      requestId: knowledgeRequestId,
      type: "chat",
      sessionId: session.id,
      sessionKey: session.sessionKey,
      scene: session.scene,
      groupId: session.groupId,
      participantIds: Object.keys(session.participants || {}),
    },
  }
  if (!researchEnabled && commandContext?.prompt) messages[0].content += '\n' + commandContext.prompt
  const response = researchEnabled ? await completeWithResearch({
    commandContext,
    ...request, client: runtime.client, service: runtime.webSearchService, knowledge,
    provider: runtime.knowledgeProvider, providerArgs, signal: researchJob.controller.signal,
    allowed: async () => await runtime.researchAllowed(researchJob) &&
      (!visionJob?.used || await runtime.vision.allowed(visionJob)) &&
      (!contextJob || !contextJob.used || await runtime.contextAllowed(contextJob)),
    onUse: () => { researchJob.used = true },
    previousContext: runtime.researchContexts.get(session.id) || recentEvidence,
    saveContext: context => {
      if (context.sources.length) runtime.researchContexts.set(session.id, context)
      else runtime.researchContexts.delete(session.id)
      while (runtime.researchContexts.size > 100) runtime.researchContexts.delete(runtime.researchContexts.keys().next().value)
    },
    log: (event, data) => runtime.modelLogger.write(event, { ...data, requestId: knowledgeRequestId, sessionId: session.id,
      sessionKey: session.sessionKey }, config),
  }) : await runtime.client.complete(request)
  if (response.data?.action === 'invoke_command') return await invoke(response.data)
  // Use the same config snapshot that produced this request, even during hot reload.
  const result = normalizeChatResponse(response.data, { selective })
  return deliverChat(runtime, batch, result, response)
}
