import { deliveryStatus } from './delivery.js'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { configManager } from './config.js'
import { pluginRoot } from './paths.js'
import { NewsProvider, newsGames, newsNames } from './news-provider.js'
import { NewsStore } from './news-store.js'
import { NewsPush } from './news-push.js'
import { appendNewsVideoCovers } from './news-video-cover.js'
import { restoreNewsImages } from './news-images.js'

const root = fileURLToPath(new URL('../../../', import.meta.url))
export async function readLegacyNewsConfig({ base = root, parse } = {}) {
  parse ||= (await import('yaml')).default.parse
  const defaults = parse(await fs.readFile(path.join(base, 'plugins/genshin/defSet/mys/pushNews.yaml'), 'utf8'))
  const user = parse(await fs.readFile(path.join(base, 'plugins/genshin/config/mys.pushNews.yaml'), 'utf8'))
  if (!defaults || !user || typeof defaults !== 'object' || typeof user !== 'object' ||
      Array.isArray(defaults) || Array.isArray(user)) throw new Error('news_legacy_config')
  // Same shallow merge as gsCfg.getConfig; reread so subscription removal and
  // re-enabling the old sender are checked immediately before delivery.
  return { ...defaults, ...user }
}

export function selectNewsBot(botIds, groupId, bots = globalThis.Bot) {
  for (const botId of botIds) {
    const bot = bots?.[botId]
    if (!bot?.pickGroup) continue
    if (bot.gl instanceof Map && !bot.gl.has(Number(groupId)) && !bot.gl.has(groupId)) continue
    try {
      const group = bot.pickGroup(Number(groupId))
      if (group?.sendMsg) return { botId, bot, group, groupId }
    } catch {}
  }
  return null
}

// In particular, OneBot's wrapper can resolve to { message_id: [], data: [Error] }.
// Resolving a promise alone is not a successful delivery acknowledgement.
export function newsDeliveryStatus(result) {
  return deliveryStatus(result, true)
}

export function createNewsRenderer(provider, importModel = () => import('../../genshin/model/mysNews.js')) {
  return async (item, target, options) => {
    const { default: Model } = await importModel()
    const model = new Model({ isGroup: true, group_id: item.groupId, self_id: target.botId,
      group: target.group, bot: target.bot, isSr: item.game === 'sr', game: item.game })
    if (typeof model.newsDetail !== 'function' || typeof model.render !== 'function' || typeof model.replyMsg !== 'function')
      throw new Error('news_renderer_incompatible')
    // Reuse formatting, not the original scheduler/random delay/cache writes.
    model.postData = (action, params) => provider.request(action, params, options)
    const param = await model.newsDetail(item.id, newsGames[item.game])
    if (!param?.data?.post || options.signal.aborted) throw new Error('news_detail_unavailable')
    param.dataConent = appendNewsVideoCovers(restoreNewsImages(param.dataConent, param.data.post), param.data.post.structured_content)
    // Wait for all image requests, not networkidle2's allowance of two in flight.
    param.pageGotoParams = { ...param.pageGotoParams, waitUntil: 'networkidle0' }
    param.multiPageHeight = 4000
    const image = await model.render(param)
    if (!image || (Array.isArray(image) && (!image.length || image.some(i => !i)))) throw new Error('news_render_failed')
    if (options.signal.aborted) throw new Error('news_render_cancelled')
    return model.replyMsg(image, `${newsNames[item.game]}${item.type === 1 ? '公告' : '资讯'}推送：${item.title}`)
  }
}

export function createNewsRuntime() {
  // One validated snapshot and watcher. Subscription rules remain independent.
  const config = configManager
  const changed = () => service.invalidate()
  const provider = new NewsProvider()
  const logger = (level, message) => globalThis.Bot?.makeLog?.(level, message, 'PaimonNews')
  const service = new NewsPush({
    getConfig: () => config.load(), getLegacy: () => readLegacyNewsConfig(), provider,
    store: new NewsStore(path.join(pluginRoot, 'data/news-push/delivery.json')),
    selectBot: selectNewsBot,
    wasSent: async (item, botIds) => {
      if (!globalThis.redis?.get) throw new Error('news_redis_unavailable')
      for (const botId of botIds)
        if (await globalThis.redis.get(`Yz:${item.game}:mys:newPush:${botId}:${item.groupId}:${item.id}`)) return true
      return false
    },
    render: createNewsRenderer(provider),
    send: async (target, message) => newsDeliveryStatus(await target.group.sendMsg(message)),
    logger,
  })
  return {
    service,
    async initialize() {
      service.disposed = false
      await config.load()
      try {
        const legacy = await readLegacyNewsConfig()
        service.takeoverReady = legacy.maxNum === 0 || legacy.maxNum === '0'
      } catch { service.takeoverReady = false }
      await config.startWatching(changed)
    },
    async dispose() {
      await service.dispose()
      await config.close(changed)
    },
  }
}

export const newsRuntime = createNewsRuntime()
