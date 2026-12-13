import { memoryBudget, retainMemoryBatch } from "./memory-compressor.js"

const limit = (n, fallback, max) => Number.isFinite(n) && n > 0 ? Math.max(1, Math.min(max, Math.floor(n))) : fallback
export function batchLimits(options = {}) {
  return {
    wait: limit(options.maxDebounceMs, 12000, 120000),
    count: limit(options.maxBatchMessages, 64, 200),
    chars: limit(options.maxBatchChars, 16000, 64000),
    batches: limit(options.maxContextBatches, 6, 24),
  }
}

// Keep the first eligible transcript within the evaluation budget, separately
// from the sliding context. Never retain events, attachments or skipped batches.
function retainBatch(session, batch) {
  session.completedBatches++
  session.sessionBatches.push(batch)
  if (session.sessionBatches.length > session.limits.batches)
    session.sessionBatches.splice(0, session.sessionBatches.length - session.limits.batches)
  if (session.memory) retainMemoryBatch(session.memory, batch, session.participants)
  const active = new Set(session.pendingMessages.map(m => String(m.userId)))
  for (const b of session.sessionBatches) for (const m of b.messages) active.add(String(m.userId))
  for (const id of Object.keys(session.participants)) if (!active.has(id)) delete session.participants[id]
}

function makeId(now) {
  return now + "-" + Math.random().toString(36).slice(2, 10)
}

function cleanMessage(message) {
  const { event, receivedAt, images, ...clean } = message
  return clean
}

export class ConversationBuffer {
  constructor({
    isCancelled,
    onReplyBatch,
    onSessionEnd,
    onBatchComplete,
    onMessage,
    logger,
    setTimer = setTimeout,
    clearTimer = clearTimeout,
    now = () => Date.now(),
  } = {}) {
    this.sessions = new Map()
    this.isCancelled = isCancelled
    this.onReplyBatch = onReplyBatch
    this.onSessionEnd = onSessionEnd
    this.onBatchComplete = onBatchComplete
    this.onMessage = onMessage
    this.logger = logger
    this.setTimer = setTimer
    this.clearTimer = clearTimer
    this.now = now
  }

  has(sessionKey) {
    const session = this.sessions.get(sessionKey)
    return Boolean(session) && this.now() < session.expiresAt
  }

  get(sessionKey) {
    const session = this.sessions.get(sessionKey)
    return session ? this.snapshot(session) : null
  }

  // Once revoked, never rebuild evaluation material from this session's history.
  discardMemory(allowed) {
    for (const session of this.sessions.values()) if (!allowed(session)) session.memory = null
  }

  // Keep only protocol identities outside the rolling context. Reading a
  // duplicate never renews its lifetime. Pending and visible batches still count.
  rememberMessage(sessionKey, namespace, messageId) {
    const session = this.sessions.get(sessionKey)
    if (!session || !messageId) return
    const keys = session.recentKeys, now = this.now()
    for (const [key, expires] of keys) {
      if (expires > now) break
      keys.delete(key)
    }
    const key = (namespace || "") + ":" + messageId
    if (!keys.has(key)) keys.set(key, now + 300000)
    while (keys.size > 2000) keys.delete(keys.keys().next().value)
  }

  hasMessage(sessionKey, namespace, messageId) {
    const session = this.sessions.get(sessionKey)
    if (!session || !messageId) return false
    const key = (namespace || "") + ":" + messageId
    if (session.recentKeys.get(key) > this.now() || session.inFlightMessageKeys.includes(key)) return true
    const matches = m => m.messageId === messageId && (m.namespace || "") === (namespace || "")
    return session.pendingMessages.some(matches) || session.sessionBatches.some(b => b.messages.some(matches))
  }

  canAccept(sessionKey, length, limits, extraCount = 0) {
    const session = this.sessions.get(sessionKey)
    return (session?.pendingMessages.length || 0) + extraCount < limits.count &&
      (session?.pendingChars || 0) + length <= limits.chars
  }

  addMessage({
    sessionKey,
    scene,
    groupId = "",
    message,
    debounceMs = 3000,
    activeWindowMs = 90000,
    selectiveReply = false,
    renewWindow = false,
    limits = batchLimits(),
    memory,
    snapshot = true,
  }) {
    if (!sessionKey || !message?.text) throw new TypeError("sessionKey 和文本消息不能为空")
    if (!this.canAccept(sessionKey, message.text.length, limits)) return false
    let session = this.sessions.get(sessionKey)
    const now = this.now()
    if (!session) {
      session = {
        id: makeId(now),
        sessionKey,
        scene,
        groupId: groupId ? String(groupId) : "",
        startedByUserId: String(message.userId),
        participants: {},
        pendingMessages: [],
        inFlightMessageIds: [],
        inFlightMessageKeys: [],
        recentKeys: new Map(),
        replyBatchTimer: null,
        sessionBatches: [],
        completedBatches: 0,
        pendingChars: 0,
        memory: memory?.enabled && memory.userMemoryEnabled ? memoryBudget(memory) : null,
        sessionEndTimer: null,
        endGeneration: 0,
        startedAt: now,
        updatedAt: now,
        lastReplyAt: 0,
        isReplying: false,
        debounceMs,
        activeWindowMs,
        expiresAt: now + Math.max(0, Number(activeWindowMs) || 0),
        selectiveReply,
      }
      this.sessions.set(sessionKey, session)
    }

    if (!memory?.enabled || !memory.userMemoryEnabled) session.memory = null
    session.limits = limits
    session.debounceMs = Math.max(0, Number(debounceMs) || 0)
    session.activeWindowMs = Math.max(0, Number(activeWindowMs) || 0)
    session.selectiveReply = selectiveReply
    if (renewWindow) session.expiresAt = now + session.activeWindowMs
    session.updatedAt = now
    session.endGeneration++
    if (session.sessionEndTimer) {
      this.clearTimer(session.sessionEndTimer)
      session.sessionEndTimer = null
    }

    const id = String(message.userId)
    const existing = session.participants[id]
    session.participants[id] = {
      userId: id,
      displayName: String(message.displayName || id),
      nickname: message.nickname ?? existing?.nickname ?? "",
      firstSeenAt: existing?.firstSeenAt || now,
      lastSeenAt: now,
    }
    this.rememberMessage(sessionKey, message.namespace, message.messageId)
    session.pendingChars += message.text.length
    session.pendingMessages.push({ ...message, receivedAt: now })
    this.onMessage?.(sessionKey)
    if (!session.isReplying) this.scheduleReply(session)
    // Ordinary messages must not postpone the deadline while waiting for model judgment.
    if (session.selectiveReply) this.scheduleEnd(session)
    return snapshot ? this.snapshot(session) : true
  }

  scheduleReply(session) {
    if (session.replyBatchTimer) this.clearTimer(session.replyBatchTimer)
    const limits = session.limits
    const full = session.pendingMessages.length >= limits.count || session.pendingChars >= limits.chars
    const deadline = Math.min(session.expiresAt, session.pendingMessages[0].receivedAt + limits.wait)
    session.replyBatchTimer = this.setTimer(() => {
      session.replyBatchTimer = null
      void this.flush(session.sessionKey)
    }, full ? 0 : Math.min(session.debounceMs, Math.max(0, deadline - this.now())))
    session.replyBatchTimer?.unref?.()
  }

  async flush(sessionKey) {
    const session = this.sessions.get(sessionKey)
    if (!session || session.isReplying || !session.pendingMessages.length) return
    if (session.replyBatchTimer) this.clearTimer(session.replyBatchTimer)
    session.replyBatchTimer = null
    // Drop revoked requests before building model input, history or memory.
    // Keep the other speakers' events, images and messages aligned.
    const rawMessages = session.pendingMessages.splice(0).filter(m => !this.isCancelled?.(m.event))
    session.pendingChars = 0
    if (!rawMessages.some(m => !m.preTrigger)) {
      this.scheduleEnd(session)
      return
    }
    const messages = rawMessages.map(cleanMessage)
    session.inFlightMessageIds = messages.map(message => message.messageId).filter(Boolean)
    session.inFlightMessageKeys = messages.filter(message => message.messageId)
      .map(message => (message.namespace || "") + ":" + message.messageId)
    const replyEvent = rawMessages[rawMessages.length - 1].event
    session.isReplying = true
    let result = { reply: "", emotion: "neutral", failed: true }
    try {
      const value = await this.onReplyBatch?.({
        session: this.snapshot(session),
        replyBatchMessages: messages,
        replyBatchEvents: rawMessages.map(message => message.event),
        replyBatchImages: rawMessages.map(message => message.images),
        replyEvent,
        replyStartedAt: rawMessages[rawMessages.length - 1].receivedAt,
      })
      result = { ...result, ...(value || {}) }
      result.failed = !value || value.failed === true
    } catch (error) {
      this.logger?.("error", "session 回复批次处理失败", error)
    } finally {
      session.inFlightMessageIds = []
      session.inFlightMessageKeys = []
    }

    if (this.sessions.get(sessionKey) !== session) { session.isReplying = false; return }
    const skipped = result.skipped === true && result.failed !== true
    const sentReply = !skipped && (Array.isArray(result.sentSegments)
      ? result.sentSegments.length > 0 : result.failed !== true && Boolean(result.reply))
    retainBatch(session, {
      messages,
      reply: skipped ? "" : Array.isArray(result.sentSegments)
        ? result.sentSegments.join("\n") : typeof result.reply === "string" ? result.reply : "",
      emotion: result.emotion || "neutral",
      failed: result.failed === true,
      skipped,
      ...(result.origin ? { origin: result.origin } : {}),
      ...(result.signatureWeapon ? { signatureWeapon: result.signatureWeapon } : {}),
      ...(result.reason ? { reason: result.reason } : {}),
      createdAt: this.now(),
    })
    if (sentReply) session.lastReplyAt = this.now()
    session.updatedAt = this.now()
    // A valid silent decision is activity too, but must not pretend we sent a reply.
    if (sentReply || skipped)
      session.expiresAt = this.now() + session.activeWindowMs
    try {
      await this.onBatchComplete?.({ session: this.snapshot(session), result, replyEvent })
    } catch (error) {
      this.logger?.("error", "回复后处理失败", error)
    } finally {
      session.isReplying = false
    }
    if (this.sessions.get(sessionKey) !== session) return
    if (session.pendingMessages.length) this.scheduleReply(session)
    else this.scheduleEnd(session)
  }

  scheduleEnd(session) {
    if (session.sessionEndTimer) this.clearTimer(session.sessionEndTimer)
    const generation = ++session.endGeneration
    session.sessionEndTimer = this.setTimer(() => {
      session.sessionEndTimer = null
      if (session.endGeneration === generation) void this.finish(session.sessionKey)
    }, Math.max(0, session.expiresAt - this.now()))
    session.sessionEndTimer?.unref?.()
  }

  // Reserve the same session lane as normal replies; never invent a user message.
  async runIdle(sessionKey, sessionId, task) {
    const session = this.sessions.get(sessionKey)
    if (!session || session.id !== sessionId || session.isReplying ||
        session.pendingMessages.length || this.now() >= session.expiresAt) return false
    session.isReplying = true
    try {
      const result = await task(this.snapshot(session))
      if (this.sessions.get(sessionKey) === session && result?.sentSegments?.length) {
        retainBatch(session, { messages: [], reply: result.sentSegments.join("\n"),
          emotion: "neutral", failed: false, origin: "unanswered_follow_up", createdAt: this.now() })
        session.lastReplyAt = session.updatedAt = this.now()
        session.expiresAt = this.now() + session.activeWindowMs
      }
      return true
    } finally {
      session.isReplying = false
      if (this.sessions.get(sessionKey) === session) {
        if (session.pendingMessages.length) this.scheduleReply(session)
        else this.scheduleEnd(session)
      }
    }
  }

  async finish(sessionKey) {
    const session = this.sessions.get(sessionKey)
    if (!session) return
    if (session.isReplying || session.pendingMessages.length) {
      if (!session.isReplying) this.scheduleReply(session)
      return
    }
    if (session.replyBatchTimer) this.clearTimer(session.replyBatchTimer)
    if (session.sessionEndTimer) this.clearTimer(session.sessionEndTimer)
    this.sessions.delete(sessionKey)
    try {
      const ended = this.snapshot(session)
      const memory = session.memory
      await this.onSessionEnd?.(ended, memory ? { ...ended, participants: memory.participants, sessionBatches: memory.batches } : null)
    } catch (error) {
      this.logger?.("error", "session 结束处理失败", error)
    }
  }

  snapshot(session) {
    return {
      id: session.id,
      sessionKey: session.sessionKey,
      scene: session.scene,
      groupId: session.groupId,
      startedByUserId: session.startedByUserId,
      participants: structuredClone(session.participants),
      pendingMessages: session.pendingMessages.map(cleanMessage),
      inFlightMessageIds: [...session.inFlightMessageIds],
      inFlightMessageKeys: [...session.inFlightMessageKeys],
      completedBatches: session.completedBatches,
      sessionBatches: structuredClone(session.sessionBatches),
      startedAt: session.startedAt,
      updatedAt: session.updatedAt,
      lastReplyAt: session.lastReplyAt,
      expiresAt: session.expiresAt,
      isReplying: session.isReplying,
    }
  }

  dispose() {
    for (const session of this.sessions.values()) {
      if (session.replyBatchTimer) this.clearTimer(session.replyBatchTimer)
      if (session.sessionEndTimer) this.clearTimer(session.sessionEndTimer)
    }
    this.sessions.clear()
  }
}
