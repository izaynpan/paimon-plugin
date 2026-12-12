import { deliveryStatus } from './delivery.js'
import { imageSources, isGroupAllowed, sessionKeyFor } from "./trigger.js"
import { messageNamespace } from "./recent-context.js"
import { messageId, messageTime, requestHistoryPage } from "./history-provider.js"
import { quoteId, readProtocolQuote } from "./quoted-message.js"
import { describeImage, maxImageBytes, readImage } from "./vision-image.js"
import { abortable } from "./web-search.js"

function bounded(value, fallback, min, max) {
  return Number.isFinite(value) ? Math.max(min, Math.min(max, Math.floor(value))) : fallback
}

export function visionOptions(config) {
  const v = config.vision || {}
  return {
    enabled: v.enabled === true, quoted: v.quoted !== false,
    maxImages: bounded(v.maxImages, 3, 1, 5),
    recentBotMs: bounded(v.recentBotMs, 90000, 0, 300000),
    timeoutMs: bounded(v.timeoutMs, 20000, 1000, 60000),
    cacheMs: bounded(v.cacheMs, 86400000, 60000, 86400000),
  }
}

function put(map, key, value, max) {
  map.delete(key)
  map.set(key, value)
  while (map.size > max) map.delete(map.keys().next().value)
}

const scopeFor = e => JSON.stringify([sessionKeyFor(e), messageNamespace(e)])
const linkKey = (scope, id) => JSON.stringify([scope, id])
const asksImage = message => message.mentionsBot || /图片|截图|表情包|这张|那张|刚才发的|刚发的|面板|[这那]图|图[里上中]/.test(message.text)

function fromRow(row, sender) {
  return { id: messageId(row.message_id), sender, images: imageSources(row) }
}

// Only the immediately preceding group message can stand in for a missing reply ID.
function previousBotImage(e, row, windowMs) {
  const time = messageTime(row?.time), end = messageTime(e.time)
  if (!time || !end || time > end || end - time > windowMs || !messageId(row?.message_id) ||
      messageId(row.message_id) === messageId(e.message_id) || !e.self_id ||
      messageId(row.group_id) !== messageId(e.group_id) ||
      messageId(row.sender?.user_id ?? row.user_id) !== String(e.self_id)) return null
  return fromRow(row, String(e.self_id))
}

export class VisionService {
  constructor({ client, getConfig, fetchImpl = globalThis.fetch, now = Date.now }) {
    Object.assign(this, { client, getConfig, fetchImpl, now })
    this.jobs = new Set()
    this.cache = new Map()
    this.links = new Map()
    this.sent = new Map()
    this.contexts = new Map()
    this.verified = new WeakMap()
    this.previous = new WeakMap()
    this.pending = new Map()
    this.busy = 0
  }

  clear() {
    for (const job of this.jobs) job.controller.abort()
    this.jobs.clear()
    for (const map of [this.cache, this.links, this.sent, this.contexts, this.pending]) map.clear()
    this.verified = new WeakMap()
    this.previous = new WeakMap()
  }

  revalidate(config) {
    const signature = JSON.stringify([config.enabled, visionOptions(config), config.groupWhitelist,
      config.deepseek?.apiKey, config.deepseek?.baseUrl])
    if (this.signature !== signature) {
      this.clear()
      this.signature = signature
    }
  }

  prune(config) {
    const cutoff = this.now() - visionOptions(config).cacheMs
    for (const map of [this.cache, this.links, this.sent])
      for (const [key, value] of map) if (value.at <= cutoff) map.delete(key)
  }

  start(session, config) {
    if (!visionOptions(config).enabled || !config.enabled || !config.deepseek?.apiKey ||
        session.scene === "group" && !isGroupAllowed(session.groupId, config)) return null
    const job = { controller: new AbortController(), session, config, used: false, requests: 0 }
    this.jobs.add(job)
    return job
  }

  finish(job) {
    if (job) { job.controller.abort(); this.jobs.delete(job) }
  }

  async allowed(job) {
    if (job.controller.signal.aborted) return false
    this.revalidate(await this.getConfig())
    return !job.controller.signal.aborted
  }

  // Store only a bounded set of delivered images. No model call at send time.
  rememberSent(job, e, result, value) {
    if (!job || !e || job.controller.signal.aborted || deliveryStatus(result) !== 'sent') return
    const source = Array.isArray(value) || value?.type === "image"
      ? imageSources({ message: Array.isArray(value) ? value : [value] })[0] : value
    const bytes = typeof source === "string" && source.startsWith("base64://") && source.length < maxImageBytes * 1.4
      ? Buffer.from(source.slice(9), "base64") : source
    if (!Buffer.isBuffer(bytes) || bytes.length > maxImageBytes) return
    const scope = scopeFor(e)
    const raw = result?.message_id ?? result?.data?.message_id
    const id = messageId(Array.isArray(raw) && raw.length === 1 ? raw[0] : raw)
    put(this.sent, linkKey(scope, id), { scope, id, sender: messageId(e.self_id), images: [bytes], at: this.now() }, 32)
    let total = 0
    for (const [key, item] of [...this.sent].reverse()) {
      total += item.images[0].length
      if (total > 24 * 1024 * 1024) this.sent.delete(key)
    }
  }

  captureQuote(e, row, sender) {
    this.verified.set(e, fromRow(row, sender))
  }

  capturePrevious(e, row, config) {
    this.previous.set(e, previousBotImage(e, row, visionOptions(config).recentBotMs))
  }

  async quoted(e, signal) {
    const key = linkKey(scopeFor(e), quoteId(e))
    const known = this.links.get(key)
    if (known && known.keys.every(k => this.cache.has(k))) return known
    if (this.sent.has(key)) return this.sent.get(key)
    if (!this.verified.has(e)) await readProtocolQuote({ e, signal,
      onVerified: (row, sender) => this.captureQuote(e, row, sender) })
    return this.verified.get(e)
  }

  async recentBot(e, message, options, signal) {
    if (!options.recentBotMs) return
    const scope = scopeFor(e)
    const local = [...this.sent.values()].reverse().find(v => v.scope === scope &&
      this.now() - v.at <= options.recentBotMs && v.at <= message.timestamp)
    let previous = this.previous.get(e)
    if (previous === undefined && e.isGroup && messageId(e.message_id) && messageTime(e.time)) {
      try {
        const rows = await requestHistoryPage(e, { group_id: e.group_id, message_seq: e.message_id,
          count: 2, reverseOrder: true }, { timeoutMs: 1500, signal })
        if (rows.length === 2 && messageId(rows[1]?.message_id) === messageId(e.message_id))
          previous = previousBotImage(e, rows[0], options.recentBotMs)
      } catch { /* unsupported adapter, timeout or missing anchor */ }
    }
    if (previous?.images.length) {
      const key = linkKey(scope, previous.id)
      return this.sent.get(key) || previous
    }
    return local
  }

  async sources(job, messages, events, history, signal) {
    const options = visionOptions(job.config), groups = []
    const add = (index, source, item) => {
      if (!item?.keys?.length && !item?.images?.length) return
      const m = messages[index]
      const scope = JSON.stringify([job.session.sessionKey, m.namespace || ""])
      const known = item.id && this.links.get(linkKey(scope, item.id))
      const cached = known && known.sender === item.sender && known.keys.every(k => this.cache.has(k))
      groups.push({ ...(cached ? known : item), scope, message: index + 1, source,
        fromBot: source === "派蒙刚发" || item.sender === messageId(events[index]?.self_id) })
    }
    const direct = (m, i) => add(i, m.preTrigger ? "呼唤前" : "本批",
      { sender: m.userId, id: m.messageId, images: history[i] || [] })
    messages.forEach((m, i) => { if (!m.preTrigger) direct(m, i) })
    const quoted = messages.findLastIndex(m => m.replyTo)
    if (quoted >= 0 && options.quoted && events[quoted])
      add(quoted, "引用", await this.quoted(events[quoted], signal))
    if (!groups.length && quoted < 0) {
      const i = messages.findLastIndex((m, i) => events[i] && asksImage(m))
      const hasPreImage = history.some(images => images?.length)
      if (i >= 0 && (!hasPreImage || this.previous.get(events[i])?.images.length))
        add(i, "派蒙刚发", await this.recentBot(events[i], messages[i], options, signal))
    }
    if (quoted < 0 && !groups.some(g => g.fromBot))
      messages.forEach((m, i) => { if (m.preTrigger) direct(m, i) })
    return groups
  }

  async recognize(job, scope, source, signal) {
    if (signal.aborted || this.busy >= 4) return null
    this.busy++
    try {
      const image = await abortable(readImage(source, this.fetchImpl, signal), signal)
      const key = scope + image.hash
      if (this.cache.has(key)) return key
      if (this.pending.has(key)) return await abortable(this.pending.get(key), signal)
      const identify = async () => {
        if (!await this.allowed(job) || signal.aborted) return null
        job.requests++
        const description = await abortable(describeImage({ client: this.client, config: job.config, signal, image }), signal)
        if (!await this.allowed(job) || signal.aborted) return null
        put(this.cache, key, { at: this.now(), description }, 512)
        return key
      }
      const task = identify()
      this.pending.set(key, task)
      try { return await task }
      finally { if (this.pending.get(key) === task) this.pending.delete(key) }
    } catch { return null }
    finally { this.busy-- }
  }

  async prepare(job, messages, events, history) {
    if (!await this.allowed(job)) return null
    const { config, session } = job, options = visionOptions(config)
    this.prune(config)
    const controller = new AbortController(), stop = () => controller.abort()
    const timer = setTimeout(stop, options.timeoutMs)
    job.controller.signal.addEventListener("abort", stop, { once: true })
    const items = []
    let omitted = 0
    try {
      const groups = await this.sources(job, messages, events, history, controller.signal)
      for (const group of groups) {
        const keys = []
        const inputs = group.keys || group.images
        for (const [index, input] of inputs.entries()) {
          if (items.length >= options.maxImages) { omitted++; continue }
          const key = group.keys ? input : await this.recognize(job, group.scope, input, controller.signal)
          keys.push(key)
          items.push({ key, source: group.source, sender: group.sender, message: group.message, image: index + 1,
            ...(group.fromBot ? { fromBot: true } : {}) })
        }
        if (group.id && keys.length === inputs.length && keys.every(Boolean) && !job.controller.signal.aborted)
          put(this.links, linkKey(group.scope, group.id), { keys, sender: group.sender, at: this.now() }, 1024)
      }
    } finally {
      job.timedOut = controller.signal.aborted && !job.controller.signal.aborted
      clearTimeout(timer)
      job.controller.signal.removeEventListener("abort", stop)
    }
    const batch = (session.completedBatches ?? session.sessionBatches.length) + 1
    const previous = (this.contexts.get(session.id) || []).filter(item => this.cache.has(item.key) &&
      batch - item.batch <= (config.conversation?.maxContextBatches || 6) &&
      !items.some(current => current.key === item.key))
    if (!items.length && !previous.length) return null
    const current = items.map(item => ({ ...item, batch }))
    const combined = [...previous, ...current.filter(item => item.key)].slice(-5)
    if (!job.controller.signal.aborted) put(this.contexts, session.id, combined, 200)
    const describe = ({ key, ...item }) => ({ ...item, description: this.cache.get(key)?.description || "图片未能识别" })
    job.used = true
    return { current: current.map(describe), previous: previous.slice(-3).map(describe), omitted }
  }
}
