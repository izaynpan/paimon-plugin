import { pluginRoot } from "./config.js"
import { archiveReply } from "./context-service.js"
import { DeepSeekError } from "./deepseek.js"
import { sendReplySegments, splitReply } from "./reply-splitter.js"
import { stickerOptions } from "./sticker-intent.js"
import { followUpMetadata, followUpOptions } from "./unanswered-follow-up.js"

export async function deliverChat(runtime, batch, result, response) {
  const { session, config, replyBatchMessages, replyEvent, sendOptions, pacing,
    pendingQuestion, stickerJob, visionJob, contextJob } = batch
  const replyKind = response.data.replyKind === "guide" ? "guide" : "chat"
  sendOptions.replyKind = replyKind
  const followUpMeta = followUpOptions(config).enabled
    ? followUpMetadata(response.data, { pending: pendingQuestion, session, reply: result.reply }) : null
  if (!(await sendOptions.canSend()))
    return { reply: "", emotion: "neutral", failed: true }
  if (result.shouldReply === false) {
    await runtime.modelLogger.write("reply_skipped", {
      type: "chat", sessionId: session.id, sessionKey: session.sessionKey,
      scene: session.scene, groupId: session.groupId,
      batchNumber: (session.completedBatches ?? session.sessionBatches?.length ?? 0) + 1,
      participantIds: [...new Set(replyBatchMessages.map(message => message.userId))],
      messageCount: replyBatchMessages.length, decisionSource: "model",
      shouldReply: false, reason: result.reason, failed: false,
    }, config)
    return { ...result, followUpMeta, skipped: true, sentSegments: [], failed: false }
  }
  const rememberImage = (receipt, bytes) => runtime.vision.rememberSent(visionJob, replyEvent, receipt, bytes)
  const stickerInput = {
    e: { reply: value => runtime.replyPacer.send({ ...sendOptions, value, kind: "sticker",
      isBatchFirst: !pacing.some(item => item.success),
      options: { ...config.reply, sendRetries: 0 },
      canSend: async () => {
        const latest = await runtime.config.load()
        return stickerOptions(latest).enabled && stickerOptions(latest).mode === "legacy" && await sendOptions.canSend()
      }, reply: image => replyEvent.reply(image),
      onSent: ({ result }) => rememberImage(result, value?.file) }) },
    emotion: result.emotion,
    config,
    stickers: runtime.config.getStickers(),
    root: runtime.config.root || pluginRoot,
    logger: runtime.logger,
  }
  const legacyStickers = stickerOptions(config).enabled && stickerOptions(config).mode === "legacy"
  if (legacyStickers && config.stickers?.sendAfterText === false) await runtime.stickerSender(stickerInput)
  const sent = await sendReplySegments({
    ...sendOptions,
    e: replyEvent,
    text: result.reply,
    firstReply: !pacing.some(item => item.success),
    onSent: archiveReply(runtime, { config, session, messages: replyBatchMessages, replyEvent, contextJob }),
  })
  const textComplete = sent.length > 0 && sent.length === splitReply(result.reply, config.reply).length
  if (legacyStickers && config.stickers?.sendAfterText !== false && textComplete && (await sendOptions.canSend()))
    await runtime.stickerSender(stickerInput)
  if (stickerJob && textComplete) {
    const stickerAllowed = async () => await runtime.stickersAllowed(stickerJob) && await sendOptions.canSend()
    const previous = session.sessionBatches?.at(-1)
    // No long-term memory or imported history is copied into this optional selection request.
    const context = { current: replyBatchMessages.filter(m => !m.preTrigger).map(m => m.text).join("\n"),
      reply: sent.join("\n"), recent: previous ? [...(previous.messages || []).map(m => m.text), previous.reply || ""].join("\n") : "" }
    try {
      await runtime.stickerSelector.send({ config, rawIntent: response.data.stickerIntent, context, client: runtime.client,
        signal: stickerJob.controller.signal, allowed: stickerAllowed,
        trace: { sessionId: session.id, sessionKey: session.sessionKey },
        log: (event, data) => runtime.modelLogger.write(event, data, config),
        sendImage: readImage => runtime.replyPacer.send({ ...sendOptions, value: null, kind: "sticker",
          signal: stickerJob.controller.signal,
          isBatchFirst: false, options: { ...config.reply, sendRetries: 0 }, canSend: stickerAllowed,
          reply: async () => {
            const bytes = await readImage()
            if (!bytes || !(await stickerAllowed())) return false
            const receipt = await replyEvent.reply(globalThis.segment?.image?.(bytes) || { type: "image", file: bytes })
            rememberImage(receipt, bytes)
            return receipt
          } }),
      })
    } catch { runtime.logger("warn", "可选表情处理失败，已发送文字不受影响") }
  }
  await runtime.modelLogger.write(
    "reply_sent",
    {
      type: "chat",
      sessionId: session.id,
      sessionKey: session.sessionKey,
      scene: session.scene,
      groupId: session.groupId,
      reply: result.reply,
      replyKind,
      emotion: result.emotion,
      segments: sent,
      pacing,
      failed: sent.length === 0,
      ...(result.shouldReply === true ? { shouldReply: true, reason: result.reason } : {}),
    },
    config,
  )
  return { ...result, followUpMeta, sentSegments: sent, failed: sent.length === 0,
    followUpComplete: textComplete,
    followUpSentAt: pacing.filter(item => item.kind === "text" && item.success).at(-1)?.sentAt }
}

export async function handleChatError(runtime, batch, error) {
  const { config, session, sendOptions, researchJob, contextJob, pacing, replyEvent, pacedReply } = batch
  sendOptions.replyKind = "chat"
  if (researchJob?.controller.signal.aborted || contextJob?.controller.signal.aborted || error?.code === "search_cancelled")
    return { reply: "", emotion: "neutral", failed: true }
  runtime.logger("error", "DeepSeek 聊天回复失败", error)
  if (!(await runtime.isSessionAllowed(session)))
    return { reply: "", emotion: "neutral", failed: true }
  if (error instanceof DeepSeekError && error.silent) {
    if (replyEvent?.isMaster)
      await pacedReply("DeepSeek API 鉴权或余额异常，请检查配置与账户状态", "error")
    await runtime.modelLogger.write(
      "reply_sent",
      {
        type: "chat",
        sessionId: session.id,
        sessionKey: session.sessionKey,
        reply: "",
        emotion: "neutral",
        segments: [],
        pacing,
        failed: true,
        errorCode: error.code,
      },
      config,
    )
    return { reply: "", emotion: "neutral", failed: true }
  }
  const fallback = "派蒙有点困了，稍后再聊吧"
  const fallbackSent = Boolean(replyEvent?.reply) && await pacedReply(fallback, "fallback")
  await runtime.modelLogger.write(
    "reply_sent",
    {
      type: "chat",
      sessionId: session.id,
      sessionKey: session.sessionKey,
      reply: fallback,
      emotion: "neutral",
      segments: fallbackSent ? [fallback] : [],
      pacing,
      failed: true,
      errorCode: error?.code || "chat_error",
    },
    config,
  )
  return { reply: fallback, emotion: "neutral", sentSegments: fallbackSent ? [fallback] : [], failed: true }
}
