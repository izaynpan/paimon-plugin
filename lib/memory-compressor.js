function clip(text, max) {
  const value = String(text || "")
  return value.length > max ? value.slice(0, max) + "…" : value
}

export function memoryEligible(batch) {
  return !batch.failed && !batch.skipped && !["unanswered_follow_up", "command"].includes(batch.origin)
}

const userLabel = m => "[" + m.displayName + " | " + m.userId + "] "
const botLabel = "[机器人] "

export function memoryLimit(value) {
  const n = typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value) : value
  if (!Number.isSafeInteger(n) || n <= 0) throw new TypeError("记忆评估条数和字符上限必须是正整数")
  return n
}

export function memoryBudget(options = {}) {
  const limit = (n, fallback) => n === undefined ? fallback : Math.min(fallback * 10, memoryLimit(n))
  return { batches: [], participants: {},
    remaining: limit(options.maxSessionMessagesForEvaluation, 100),
    chars: limit(options.maxSessionCharsForEvaluation, 12000) }
}

// Charge exactly the same labels and separators that the evaluator will see.
export function retainMemoryBatch(memory, batch, participants) {
  if (!memory.remaining || !memory.chars || !memoryEligible(batch)) return
  const messages = []
  const take = (label, text) => {
    if (!memory.remaining || !text) return ""
    const overhead = label.length + (memory.batches.length || messages.length ? 1 : 0)
    const part = text.slice(0, Math.max(0, memory.chars - overhead))
    memory.chars = Math.max(0, memory.chars - overhead - part.length)
    memory.remaining--
    return part
  }
  for (const message of batch.messages || []) {
    const { userId, displayName, text } = message
    if (!Object.hasOwn(participants, userId) || !participants[userId]) continue
    const part = take(userLabel(message), text)
    if (!part.trim()) break
    messages.push({ userId, displayName, text: part })
    memory.participants[userId] = participants[userId]
  }
  if (messages.length) memory.batches.push({ messages, reply: take(botLabel, batch.reply) })
}

function evaluationSession(session, config) {
  // Limits may have been reduced while the session was active.
  const memory = memoryBudget(config.memory)
  for (const batch of session.sessionBatches || []) retainMemoryBatch(memory, batch, session.participants || {})
  return { ...session, participants: memory.participants, sessionBatches: memory.batches }
}

export function buildMemoryEvaluationMessages({ session, memories, config }) {
  return evaluationMessages(evaluationSession(session, config), memories)
}

function evaluationMessages(session, memories) {
  const participants = Object.values(session.participants || {}).map(participant => ({
    userId: participant.userId,
    displayName: participant.displayName,
    oldMemory: memories[participant.userId]?.memory || "",
  }))
  const transcript = session.sessionBatches.flatMap(batch => {
    const lines = batch.messages.map(m => userLabel(m) + m.text)
    if (batch.reply) lines.push(botLabel + batch.reply)
    return lines
  }).join("\n")
  const system = [
    "你负责评估一次 QQ 对话 session 是否包含值得长期记住的用户信息。",
    "只保存与具体用户明确相关、对未来对话有帮助的信息，例如稳定偏好、长期项目、称呼或明确要求记住的约定。",
    "不要保存短期闲聊、猜测、敏感凭据、群体信息或无法归属到具体用户的信息。",
    "派蒙未回复的旁听批次不参与本次记忆提取；不要推测缺失对话，不将沉默当作同意、承诺或用户偏好。",
    "输出必须是合法 JSON，不要使用 Markdown 代码围栏。",
    '固定格式：{"version":1,"sessionSummary":"摘要","userMemoryUpdates":[{"userId":"123","shouldUpdateMemory":true,"updateReason":"理由","newMemory":"合并旧记忆后的完整长期记忆"}]}',
    "不需要更新时 shouldUpdateMemory 为 false 且 newMemory 为 null。",
    "只能返回本次参与用户；newMemory 必须是合并旧记忆后的完整文本，而不是增量补丁。",
  ].join("\n")
  const user = JSON.stringify(
    {
      scene: session.scene,
      groupId: session.groupId,
      participants,
      transcript,
    },
    null,
    2,
  )
  return [
    { role: "system", content: system },
    { role: "user", content: user },
  ]
}

export function validateMemoryEvaluation(value, participantIds) {
  if (!value || typeof value !== "object" || !Array.isArray(value.userMemoryUpdates))
    throw new TypeError("记忆评估响应结构无效")
  const allowed = new Set(participantIds.map(String))
  const seen = new Set()
  const updates = []
  for (const item of value.userMemoryUpdates) {
    const userId = String(item?.userId || "")
    if (!allowed.has(userId) || seen.has(userId) || typeof item.shouldUpdateMemory !== "boolean")
      continue
    seen.add(userId)
    if (item.shouldUpdateMemory && (typeof item.newMemory !== "string" || !item.newMemory.trim()))
      continue
    updates.push({
      userId,
      shouldUpdateMemory: item.shouldUpdateMemory,
      updateReason: typeof item.updateReason === "string" ? item.updateReason : "",
      newMemory: item.shouldUpdateMemory ? item.newMemory.trim() : null,
    })
  }
  return {
    version: 1,
    sessionSummary: typeof value.sessionSummary === "string" ? value.sessionSummary : "",
    userMemoryUpdates: updates,
  }
}

export async function evaluateSessionMemory(input) {
  const { config, memoryStore } = input
  if (!config.memory?.enabled || !config.memory.userMemoryEnabled)
    return { skipped: true, reason: "disabled" }
  const session = evaluationSession(input.session, config)
  if (!session.sessionBatches.length) return { skipped: true, reason: "no_replied_batches" }
  const evaluate = () => evaluateLocked({ ...input, session })
  return memoryStore.withEvaluationLock
    ? memoryStore.withEvaluationLock(Object.keys(session.participants), evaluate) : evaluate()
}

async function evaluateLocked({ session, config, client, memoryStore, logger, modelLogger, allowed }) {
  const memoryConfig = config.memory
  const participantIds = Object.keys(session.participants)
  if (allowed && !(await allowed())) return { skipped: true, reason: "revoked" }
  const memories = await memoryStore.readMany(session.participants)
  if (allowed && !(await allowed())) return { skipped: true, reason: "revoked" }
  let rawContent = ""
  try {
    const response = await client.complete({
      messages: evaluationMessages(session, memories),
      json: true,
      model: memoryConfig.evaluationModel || "deepseek-flash",
      maxTokens: memoryConfig.evaluationMaxTokens || 1600,
      temperature: memoryConfig.evaluationTemperature ?? 0.2,
      config,
      trace: {
        type: "memory_evaluation",
        sessionId: session.id,
        sessionKey: session.sessionKey,
        scene: session.scene,
        groupId: session.groupId,
        participantIds,
      },
    })
    if (allowed && !(await allowed())) return { skipped: true, reason: "revoked" }
    rawContent = response.content
    const evaluation = validateMemoryEvaluation(response.data, participantIds)
    await memoryStore.applySessionEvaluation({
      session,
      updates: evaluation.userMemoryUpdates,
      evaluationAttempted: true,
      maxMemoryChars: memoryConfig.maxStoredMemoryChars || 8000,
    })
    await modelLogger?.write?.(
      "memory_applied",
      {
        type: "memory_evaluation",
        sessionId: session.id,
        sessionKey: session.sessionKey,
        sessionSummary: evaluation.sessionSummary,
        updates: evaluation.userMemoryUpdates,
      },
      config,
    )
    return { skipped: false, evaluation }
  } catch (error) {
    if (allowed && !(await allowed())) return { skipped: true, reason: "revoked" }
    logger?.("error", "session 记忆评估失败", error)
    if (config.runtime?.saveFailedMemoryEvaluations !== false)
      await memoryStore
        .saveFailedEvaluation(
          session,
          error,
          {
            rawContent: clip(rawContent, 20000),
            participantMemories: memories,
          },
          config.runtime?.maxFailedMemoryEvaluationFiles || 20,
        )
        .catch(saveError => logger?.("error", "保存失败记忆评估材料时出错", saveError))
    await memoryStore.applySessionEvaluation({
      session,
      updates: [],
      evaluationAttempted: true,
      maxMemoryChars: memoryConfig.maxStoredMemoryChars || 8000,
    })
    await modelLogger?.write?.(
      "memory_failed",
      {
        type: "memory_evaluation",
        sessionId: session.id,
        sessionKey: session.sessionKey,
        error: {
          name: error?.name || "Error",
          message: String(error?.message || error),
          code: error?.code || "",
          status: Number(error?.status) || 0,
        },
      },
      config,
    )
    return { skipped: false, error }
  }
}
