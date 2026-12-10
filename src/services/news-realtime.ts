import type { NewsArticle } from '@shared/types'
import { resolveNewsImage } from '@shared/market-utils'

interface RealtimeNewsEnvelope {
  event?: unknown
  type?: unknown
  channel?: unknown
  data?: unknown
}

export function normalizeRealtimeNewsEvent(payload: unknown): NewsArticle[] {
  if (!payload || typeof payload !== 'object') return []

  const record = payload as RealtimeNewsEnvelope
  const event = typeof record.event === 'string' ? record.event.toLowerCase() : ''
  const type = typeof record.type === 'string' ? record.type.toLowerCase() : ''
  const channel = typeof record.channel === 'string' ? record.channel.toLowerCase() : ''
  const category = event === 'forex_news.new' || channel === 'forex_news'
    ? 'Macro'
    : event === 'stock.news.new' || channel === 'stock_news'
      ? 'Stocks'
      : undefined

  if (!category && !(event.startsWith('news') || type === 'news' || channel === 'news' || channel.startsWith('news.'))) {
    return []
  }

  const data = record.data && typeof record.data === 'object'
    ? (record.data as Record<string, unknown>)
    : record as Record<string, unknown>
  const rawItems = Array.isArray(record.data)
    ? record.data
    : Array.isArray(data.items)
      ? data.items
      : Array.isArray(data.articles)
        ? data.articles
        : data.article && typeof data.article === 'object'
          ? [data.article]
          : typeof data.title === 'string' || typeof data.original_title === 'string'
            ? [data]
            : []

  return rawItems.flatMap((item, index) => {
    if (!item || typeof item !== 'object') return []
    const raw = item as Record<string, unknown>
    const title = typeof raw.title === 'string' && raw.title.trim()
      ? raw.title
      : typeof raw.original_title === 'string' && raw.original_title.trim()
        ? raw.original_title
        : ''
    if (!title) return []

    const summary = typeof raw.summary === 'string'
      ? raw.summary
      : typeof raw.content === 'string'
        ? raw.content
        : typeof raw.original_content === 'string'
          ? raw.original_content
          : ''
    const url = typeof raw.url === 'string' && raw.url
      ? raw.url
      : typeof raw.original_url === 'string'
        ? raw.original_url
        : ''
    const publishedRaw = raw.published_at ?? raw.publishedAt ?? raw.processed_at ?? raw.timestamp
    const parsedPublished = typeof publishedRaw === 'number'
      ? (publishedRaw < 1e11 ? publishedRaw * 1000 : publishedRaw)
      : typeof publishedRaw === 'string'
        ? Date.parse(publishedRaw)
        : Number.NaN
    const source = typeof raw.source_name === 'string' && raw.source_name.trim()
      ? raw.source_name
      : typeof raw.source === 'string' && raw.source.trim()
        ? raw.source
        : 'Financial Wire'
    const idValue = raw.id ?? raw.article_id ?? raw.event_id
    const id = idValue !== undefined && idValue !== null && String(idValue).trim()
      ? String(idValue)
      : url || `news-realtime-${Date.now()}-${index}`
    const imageUrl = typeof raw.media_url === 'string' && raw.media_url.trim()
      ? raw.media_url
      : typeof raw.image_url === 'string' && raw.image_url.trim()
        ? raw.image_url
        : resolveNewsImage(title, summary, category ?? '')

    return [{
      id,
      title,
      summary,
      url,
      source,
      publishedAt: Number.isFinite(parsedPublished) ? parsedPublished : Date.now(),
      category: typeof raw.category === 'string' ? raw.category : category,
      imageUrl
    }]
  })
}
