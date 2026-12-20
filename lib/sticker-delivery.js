import { pluginRoot } from "./config.js"

// Call only from conversational paths. A sticker failure must never retry the text.
export async function sendConversationSticker(runtime, batch, data, context) {
  const { config, session, replyEvent, sendOptions, pacing, stickerJob, visionJob } = batch
  if (!stickerJob) return
  const { signal } = stickerJob.controller
  const allowed = async () => await runtime.stickersAllowed(stickerJob) && await sendOptions.canSend() && !signal.aborted
  const send = (value, readImage) => runtime.replyPacer.send({
    ...sendOptions, value, kind: "sticker", signal, canSend: allowed,
    isBatchFirst: !pacing.some(item => item.success), options: { ...config.reply, sendRetries: 0 },
    reply: async image => {
      const bytes = readImage ? await readImage() : image?.file
      if ((readImage && !bytes) || !(await allowed())) return false
      const receipt = await replyEvent.reply(readImage
        ? globalThis.segment?.image?.(bytes) || { type: "image", file: bytes } : image)
      runtime.vision.rememberSent(visionJob, replyEvent, receipt, bytes)
      return receipt
    },
  })
  try {
    if (!(await allowed())) return
    if (stickerJob.mode === "legacy") {
      const emotion = ["happy", "confused", "angry", "comfort", "surprised"].includes(data.emotion) ? data.emotion : "neutral"
      await runtime.stickerSender({ e: { reply: image => send(image) }, emotion, config,
        stickers: runtime.config.getStickers(), root: runtime.config.root || pluginRoot, logger: runtime.logger })
      return
    }
    await runtime.stickerSelector.send({ config, rawIntent: data.stickerIntent, context, client: runtime.client,
      signal, allowed, trace: { sessionId: session.id, sessionKey: session.sessionKey },
      log: (event, details) => runtime.modelLogger.write(event, details, config),
      sendImage: readImage => send(null, readImage) })
  } catch { runtime.logger("warn", "可选表情处理失败，文字回复不受影响") }
}
