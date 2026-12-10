import { describe, it, expect, vi, beforeEach } from 'vitest'
import { PiaProvider } from './pia-provider'
import { normalizeRealtimeNewsEvent } from './news-realtime'

describe('PiaProvider - 15m Fallback and Aggregation', () => {
  let provider: PiaProvider

  beforeEach(() => {
    vi.restoreAllMocks()
    const mockCredManager = {
      getApiKey: vi.fn().mockReturnValue(''),
      getBaseUrl: vi.fn().mockReturnValue('https://api.pia.test'),
      getWsUrl: vi.fn().mockReturnValue('wss://ws.pia.test')
    } as any
    provider = new PiaProvider(mockCredManager)
  })

  it.each([
    ['forex_news.new', 'forex_news', 'Forex headline', 'Macro'],
    ['stock.news.new', 'stock_news', 'Stock headline', 'Stocks']
  ])('normalizes backend %s news push events', (event, channel, title, category) => {
    const articles = normalizeRealtimeNewsEvent({
      event,
      channel,
      data: {
        id: `event-${event}`,
        original_title: title,
        summary: 'Breaking market update',
        original_url: `https://example.com/${event}`,
        source_name: 'Reuters',
        published_at: '2026-12-10T12:00:00Z'
      }
    })

    expect(articles).toHaveLength(1)
    expect(articles[0]).toMatchObject({
      id: `event-${event}`,
      title,
      category,
      url: `https://example.com/${event}`,
      publishedAt: Date.parse('2026-12-10T12:00:00Z')
    })
  })

  it('forwards backend forex and stock news push envelopes to news listeners', () => {
    const socketListeners = new Map<string, (payload: unknown) => void>()
    ;(provider as any).client = {
      realtime: {
        on: (event: string, listener: (payload: unknown) => void) => socketListeners.set(event, listener),
        getState: () => 'AUTHENTICATED'
      }
    }
    ;(provider as any).setupRealtimeListeners()
    const received: unknown[] = []
    provider.on('news:on-update', (payload) => received.push(payload))

    socketListeners.get('raw')?.({
      event: 'forex_news.new',
      channel: 'forex_news',
      data: { id: 'forex-1', original_title: 'EUR/USD jumps' }
    })
    socketListeners.get('raw')?.({
      event: 'stock.news.new',
      channel: 'stock_news',
      data: { id: 'stock-1', original_title: 'Stocks rally' }
    })

    expect(received).toHaveLength(2)
    expect((received[0] as any[])[0]).toMatchObject({ id: 'forex-1', title: 'EUR/USD jumps' })
    expect((received[1] as any[])[0]).toMatchObject({ id: 'stock-1', title: 'Stocks rally' })
  })

  it('ignores market data that is not a news event', () => {
    expect(normalizeRealtimeNewsEvent({
      event: 'market.trade',
      channel: 'market_data',
      data: { tick: { symbol: 'EURUSD' } }
    })).toEqual([])
  })

  it('uses recorded cTrader receipt time only for live ticks and protects them from late snapshots', () => {
    const listeners = new Map<string, (value: any) => void>()
    ;(provider as any).client = { realtime: {
      on: (event: string, listener: (value: any) => void) => listeners.set(event, listener),
      getState: () => 'AUTHENTICATED'
    } }
    ;(provider as any).setupRealtimeListeners()
    const updates: any[] = []
    provider.on('market:on-price-update', quote => updates.push(quote))
    const time = Date.now() - 3000
    listeners.get('snapshot')?.({ items: [{ symbol: 'XAUUSD', price: 2990, timestamp_ms: time - 1000 }] })
    const tick = { symbol: 'XAUUSD', price: 3010, provider_source: 'ctrader_fix', received_at: new Date(time).toISOString() }
    listeners.get('tick')?.(tick)
    expect(updates.at(-1)).toMatchObject({ price: 3010, timestamp: time, timestampEstimated: true, timestampBasis: 'receipt' })
    // Reject both sourced and timestamp-less snapshots after a live quote.
    listeners.get('snapshot')?.({ items: [{ ...tick, price: 2900, timestamp_ms: time + 2000 }] })
    listeners.get('snapshot')?.({ items: [{ ...tick, price: 2901 }] })
    listeners.get('tick')?.({ ...tick, price: 3020, received_at: new Date(time + 1000).toISOString() })
    expect(updates.map(quote => quote.price)).toEqual([2990, 3010, 3020])
    listeners.get('tick')?.({ ...tick, price: 2800, received_at: new Date(time - 1000).toISOString() })
    expect(updates.at(-1).price).toBe(3020)
  })

  it('allows bootstrap snapshots again after the live socket disconnects', () => {
    const listeners = new Map<string, (value?: any) => void>()
    ;(provider as any).client = { realtime: {
      on: (event: string, listener: (value?: any) => void) => listeners.set(event, listener),
      getState: () => 'AUTHENTICATED'
    } }
    ;(provider as any).setupRealtimeListeners()
    const updates: any[] = []
    provider.on('market:on-price-update', quote => updates.push(quote))
    const time = Date.now() - 3000
    listeners.get('tick')?.({ symbol: 'XAUUSD', price: 3010, provider_source: 'ctrader_fix', received_at: new Date(time).toISOString() })
    listeners.get('disconnect')?.()
    listeners.get('snapshot')?.({ items: [{ symbol: 'XAUUSD', price: 3020, timestamp_ms: time + 1000 }] })
    expect(updates.map(quote => quote.price)).toEqual([3010, 3020])
  })

  it('returns the live cached quote when recovery REST is suppressed', async () => {
    const time = Date.now() - 6000
    const live = (provider as any).normalizeMarketPrice({ symbol: 'XAUUSD', price: 3010, provider_source: 'ctrader_fix', received_at: new Date(time).toISOString() }, true)
    ;(provider as any).client = { market: {
      getPrice: async () => ({ symbol: 'XAUUSD', price: 2900 }),
      getPrices: async () => ({ items: [{ symbol: 'XAUUSD', price: 2900 }] })
    } }
    expect(await provider.getPrices()).toEqual([live])
    expect(await provider.getPrice('XAUUSD')).toEqual(live)
  })

  it('does not grant receipt-time candle eligibility to REST, unknown providers or invalid times', () => {
    const normalize = (provider as any).normalizeMarketPrice.bind(provider)
    const tick = { symbol: 'EURUSD', price: 1.1, provider_source: 'ctrader_fix', received_at: new Date(Date.now() - 1000).toISOString() }
    expect(normalize(tick)?.timestampBasis).toBeUndefined()
    expect(normalize({ ...tick, received_at: '' }, true)?.timestampBasis).toBeUndefined()
    expect(normalize({ ...tick, provider_source: 'other' }, true)?.timestampBasis).toBeUndefined()
    expect(normalize({ ...tick, received_at: 'invalid' }, true)).toBeNull()
    expect(normalize({ ...tick, received_at: new Date(Date.now() + 60000).toISOString() }, true)).toBeNull()
    expect(normalize(tick, true)?.timestampBasis).toBe('receipt')
  })

  it('backs off repeated reconnects and resets after authentication', () => {
    vi.useFakeTimers()
    try {
      const listeners = new Map<string, (value?: unknown) => void>()
      const realtime = {
        connect: vi.fn(),
        disconnect: vi.fn(),
        on: vi.fn((event: string, listener: (value?: unknown) => void) => listeners.set(event, listener)),
        subscribe: vi.fn(),
        getState: () => 'AUTHENTICATED'
      }
      ;(provider as any).client = { realtime }
      ;(provider as any).setupRealtimeListeners()

      provider.reconnectRealtime('test-1')
      vi.advanceTimersByTime(500)
      expect(realtime.connect).toHaveBeenCalledTimes(1)

      provider.reconnectRealtime('test-2')
      vi.advanceTimersByTime(999)
      expect(realtime.connect).toHaveBeenCalledTimes(1)
      vi.advanceTimersByTime(1)
      expect(realtime.connect).toHaveBeenCalledTimes(2)

      listeners.get('authenticated')?.()
      provider.reconnectRealtime('test-after-auth')
      vi.advanceTimersByTime(500)
      expect(realtime.connect).toHaveBeenCalledTimes(3)
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not publish an older REST quote after a newer stream quote', async () => {
    const now = Date.now()
    const normalize = (provider as any).normalizeMarketPrice.bind(provider)
    normalize({ symbol: 'XAUUSD', price: 3010, trade_time_ms: now })
    ;(provider as any).client = { market: { getPrice: async () => ({ symbol: 'XAUUSD', price: 2990, trade_time_ms: now - 180000 }) } }
    const updates: unknown[] = []
    provider.on('market:on-price-update', (quote) => updates.push(quote))

    expect(await provider.getPrice('XAUUSD')).toBeNull()
    expect(updates).toEqual([])
    expect((provider as any).latestQuotes.get('XAUUSD').price).toBe(3010)
  })

  it('does not let timestamp-less REST data block a subsequent source-timed tick', () => {
    const now = Date.now()
    const normalize = (provider as any).normalizeMarketPrice.bind(provider)
    const unknown = normalize({ symbol: 'XAUUSD', price: 2990 })
    expect(unknown.timestampEstimated).toBe(true)
    const streamed = normalize({ symbol: 'XAUUSD', price: 3010, trade_time_ms: now - 1000 })
    expect(streamed?.price).toBe(3010)
    expect(normalize({ symbol: 'XAUUSD', price: 2991 })).toBeNull()
  })

  it('publishes timestamp_ms quotes with source time so candles can accept them', async () => {
    const sourceTime = Date.now() - 1000
    ;(provider as any).client = { market: { getPrice: async () => ({
      symbol: 'BTCUSD', price: 67233.26, timestamp_ms: sourceTime
    }) } }
    const updates: unknown[] = []
    provider.on('market:on-price-update', (quote) => updates.push(quote))

    const quote = await provider.getPrice('BTCUSD')
    expect(quote?.timestamp).toBe(sourceTime)
    expect(quote?.timestampEstimated).not.toBe(true)
    expect(updates).toEqual([quote])
  })

  it('does not classify cTrader midpoint as exchange volume when amount is null', () => {
    const normalize = (provider as any).normalizeMarketPrice.bind(provider)
    const quote = normalize({symbol: 'XAUUSD', price: 2500, volume: null, provider_source: 'ctrader_fix', volume_basis: 'unavailable'})
    expect(quote.volume24h).toBeUndefined()
    expect(quote.volumeAvailable).toBe(false)
    expect(quote.volumeType).toBe('unavailable')
  })

  it('retains only explicit 24h exchange volume and its metadata', () => {
    const normalize = (provider as any).normalizeMarketPrice.bind(provider)
    const quote = normalize({symbol: 'BTCUSDT', price: 2500, volume: 7, volume_24h: 80, volume_basis: 'trade', provider_source: 'okx'})
    expect(quote.volume24h).toBe(80)
    expect(quote.volumeAvailable).toBe(true)
    expect(quote.volumeType).toBe('exchange')
  })

  it('uses timestamp_ms before generic time but preserves trade time precedence', () => {
    const now = Date.now()
    const normalize = (provider as any).normalizeMarketPrice.bind(provider)
    expect(normalize({ symbol: 'BTCUSD', price: 67000, timestamp: now, timestamp_ms: now - 2000 })?.timestamp).toBe(now - 2000)
    expect(normalize({ symbol: 'ETHUSD', price: 3000, timestamp_ms: now, trade_time_ms: now - 1000 })?.timestamp).toBe(now - 1000)
    expect(normalize({ symbol: 'EURUSD', price: 1.1, timestamp_ms: now + 3600000 })).toBeNull()
    expect(normalize({ symbol: 'XAUUSD', price: 3000, timestamp_ms: NaN })).toBeNull()
  })

  it('prefers source trade time and rejects invalid or future source timestamps', () => {
    const now = Date.now()
    const normalize = (provider as any).normalizeMarketPrice.bind(provider)
    expect(normalize({ symbol: 'XAUUSD', price: 3000, timestamp: now, trade_time_ms: now - 180000 }).timestamp).toBe(now - 180000)
    expect(normalize({ symbol: 'EURUSD', price: 1.1, trade_time_ms: NaN })).toBeNull()
    expect(normalize({ symbol: 'EURUSD', price: Infinity, trade_time_ms: now })).toBeNull()
    expect(normalize({ symbol: 'EURUSD', price: 1.1, trade_time_ms: now + 3600000 })).toBeNull()
  })

  it('correctly aggregates three 5m bars into one 15m candle', () => {
    const aggregateFn = (provider as any).aggregate15mBars.bind(provider)
    const baseTime = 1700000000000 // Multiple of 15m or aligned
    const t0 = Math.floor(baseTime / 900000) * 900000

    const fiveMinBars = [
      { timestamp: t0, open: 2000, high: 2005, low: 1998, close: 2002, volume: 100 },
      { timestamp: t0 + 300000, open: 2002, high: 2010, low: 2001, close: 2008, volume: 150 },
      { timestamp: t0 + 600000, open: 2008, high: 2009, low: 2004, close: 2005, volume: 120 }
    ]

    const m15 = aggregateFn(fiveMinBars)
    expect(m15).toHaveLength(1)
    expect(m15[0].open).toBe(2000)
    expect(m15[0].high).toBe(2010)
    expect(m15[0].low).toBe(1998)
    expect(m15[0].close).toBe(2005)
    expect(m15[0].volume).toBe(370)
  })

  it('aggregates multiple 15m intervals maintaining chronological order', () => {
    const aggregateFn = (provider as any).aggregate15mBars.bind(provider)
    const t0 = 1700001000000 - (1700001000000 % 900000)

    const fiveMinBars = [
      // Interval 1
      { timestamp: t0, open: 100, high: 102, low: 99, close: 101, volume: 10 },
      { timestamp: t0 + 300000, open: 101, high: 105, low: 100, close: 104, volume: 20 },
      // Interval 2
      { timestamp: t0 + 900000, open: 104, high: 106, low: 103, close: 105, volume: 15 }
    ]

    const m15 = aggregateFn(fiveMinBars)
    expect(m15).toHaveLength(2)
    expect(m15[0].timestamp).toBe(t0)
    expect(m15[0].high).toBe(105)
    expect(m15[1].timestamp).toBe(t0 + 900000)
    expect(m15[1].high).toBe(106)
  })

  it('caps 15m and 1h requested limits to 300 to prevent ClickHouse query timeout', async () => {
    const mockGetCandles = vi.fn().mockResolvedValue({ candles: [] })
    ;(provider as any).client = {
      market: { getCandles: mockGetCandles }
    }

    await provider.getCandles({ symbol: 'XAUUSD', timeframe: '15m', limit: 500 })
    expect(mockGetCandles).toHaveBeenCalledWith(
      'XAUUSD',
      expect.objectContaining({ timeframe: '15m', limit: 300 })
    )

    await provider.getCandles({ symbol: 'XAUUSD', timeframe: '1h', limit: 500 })
    expect(mockGetCandles).toHaveBeenCalledWith(
      'XAUUSD',
      expect.objectContaining({ timeframe: '1h', limit: 300 })
    )
  })

  it('limits 5m fallback bars to at most 600 when 15m fails', async () => {
    const mockGetCandles = vi.fn().mockImplementation((_sym, opts) => {
      if (opts.timeframe === '15m') {
        return Promise.reject(new Error('502 Bad Gateway'))
      }
      return Promise.resolve({
        candles: [
          { time: 1700000000, open: 100, high: 105, low: 95, close: 102, volume: 10 }
        ]
      })
    })
    ;(provider as any).client = {
      market: { getCandles: mockGetCandles }
    }

    const bars = await provider.getCandles({ symbol: 'XAUUSD', timeframe: '15m', limit: 500 })

    expect(mockGetCandles).toHaveBeenCalledWith(
      'XAUUSD',
      expect.objectContaining({ timeframe: '5m', limit: 600 })
    )
    expect(bars.length).toBeGreaterThan(0)
  })

  it('deduplicates concurrent getPrices calls via single-flight promise and caches for 15s', async () => {
    let callCount = 0
    const mockGetPrices = vi.fn().mockImplementation(async () => {
      callCount++
      await new Promise((r) => setTimeout(r, 20))
      return {
        items: [
          { symbol: 'XAUUSD', price: 2750.5, asset_type: 'commodity', change_24h_pct: 0.8 },
          { symbol: 'EURUSD', price: 1.085, asset_type: 'forex', change_24h_pct: -0.2 }
        ]
      }
    })
    ;(provider as any).client = {
      market: { getPrices: mockGetPrices }
    }

    // Fire 3 simultaneous getPrices requests
    const [p1, p2, p3] = await Promise.all([
      provider.getPrices(),
      provider.getPrices(['XAUUSD']),
      provider.getPrices(['EURUSD'])
    ])

    expect(callCount).toBe(1)
    expect(p1.length).toBe(2)
    expect(p2).toEqual([expect.objectContaining({ symbol: 'XAUUSD', price: 2750.5 })])
    expect(p3).toEqual([expect.objectContaining({ symbol: 'EURUSD', price: 1.085 })])

    // Immediate subsequent call should hit in-memory cache without calling API again
    const p4 = await provider.getPrices()
    expect(callCount).toBe(1)
    expect(p4.length).toBe(2)
  })

  it('subscribePrice does not trigger day open queries or throw', () => {
    ;(provider as any).client = {
      realtime: {
        getState: () => 'AUTHENTICATED',
        subscribe: vi.fn(),
        connect: vi.fn()
      }
    }
    const ok = provider.subscribePrice('XAUUSD')
    expect(ok).toBe(true)
    expect((provider as any).client.realtime.subscribe).toHaveBeenCalledWith('XAUUSD')
  })
})
