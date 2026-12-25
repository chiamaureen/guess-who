import { pollingInterval } from './room-polling'
import { RoomApiError } from './room-api'
import type { RealtimeTicket, RoomSnapshot, SyncStatus } from '../types/realtime'

export interface SyncConnection { close(): void }
export interface SyncOptions {
  paused?: boolean
  read(previous: RoomSnapshot | null): Promise<RoomSnapshot>
  ticket(): Promise<RealtimeTicket>
  connect(ticket: RealtimeTicket, message: (payload: unknown) => void, status: (value: string) => void, signal: AbortSignal): Promise<SyncConnection>
  snapshot(value: RoomSnapshot): void
  status(value: SyncStatus, message: string): void
}

export function createRoomSync(options: SyncOptions) {
  let stopped = false
  let paused = options.paused ?? false
  let reading = false
  let dirty = false
  let subscribed = false
  let previous: RoomSnapshot | null = null
  let mutations = 0
  let epoch = 0
  let lastRead = -Infinity
  let blockedUntil = 0
  let readFailures = 0
  let connectionFailures = 0
  let connection: SyncConnection | undefined
  let controller: AbortController | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined

  const backoff = (attempt: number) => Math.min(30000, 1000 * 2 ** Math.min(attempt, 5))
  const terminal = (error: unknown) => error instanceof RoomApiError && [401, 403, 410].includes(error.status)
  const respectLimit = (error: unknown) => {
    if (error instanceof RoomApiError && error.status === 429) {
      blockedUntil = Math.max(blockedUntil, Date.now() + error.retryAfter * 1000 + 250)
    }
  }
  const disconnect = () => {
    subscribed = false
    clearTimeout(reconnectTimer)
    reconnectTimer = undefined
    controller?.abort()
    controller = undefined
    connection?.close()
    connection = undefined
  }
  const stop = () => {
    stopped = true
    clearTimeout(timer)
    disconnect()
  }
  const denied = () => {
    stop()
    options.status('unauthorized', '房間已關閉、過期或授權失效，已停止自動更新。請重新驗證身分。')
  }

  // Notifications and fallback polls share one queue. A hint can replace a
  // pending poll, but never bypass Retry-After or overlap an in-flight read.
  const schedule = () => {
    clearTimeout(timer)
    if (stopped || paused || reading || mutations || (!dirty && subscribed)) return
    const delay = dirty ? Math.max(100, lastRead + 500 - Date.now()) : pollingInterval(previous)
    timer = setTimeout(() => {
      if (Date.now() < blockedUntil) { dirty = true; schedule() }
      else void read()
    }, Math.max(delay, blockedUntil - Date.now()))
  }
  const invalidate = () => {
    if (stopped || paused || dirty) return
    dirty = true
    schedule()
  }
  const retry = (error?: unknown) => {
    disconnect()
    respectLimit(error)
    const unavailable = error instanceof RoomApiError && [400, 404, 503].includes(error.status)
    options.status(unavailable ? 'unavailable' : 'reconnecting', '即時連線暫時中斷，已改用 Polling 自動更新，正在嘗試重連。')
    reconnectTimer = setTimeout(open, unavailable ? 60000 : backoff(connectionFailures++))
  }
  async function open() {
    reconnectTimer = undefined
    if (stopped || paused || !previous) return
    if (Date.now() < blockedUntil) {
      reconnectTimer = setTimeout(open, blockedUntil - Date.now())
      return
    }
    disconnect()
    controller = new AbortController()
    const { signal } = controller
    try {
      const ticket = await options.ticket()
      if (signal.aborted) return
      if (ticket.topic !== `gw-room:${previous.lobby.room.id}`) throw new RoomApiError('INVALID_REALTIME_TOPIC', 503, '即時同步房間不符。')
      const next = await options.connect(ticket, payload => {
        if (!signal.aborted && payload && typeof payload === 'object' && Object.keys(payload).length === 1 && (payload as { changed?: unknown }).changed === true) invalidate()
      }, status => {
        if (signal.aborted) return
        if (status === 'SUBSCRIBED') {
          subscribed = true
          connectionFailures = 0
          options.status('connected', '即時同步已連線')
          invalidate()
        } else if (['CHANNEL_ERROR', 'TIMED_OUT', 'CLOSED'].includes(status)) {
          const wasSubscribed = subscribed
          retry()
          if (wasSubscribed) schedule()
        }
      }, signal)
      if (signal.aborted) { next.close(); return }
      connection = next
      const remaining = Date.parse(ticket.expiresAt) - Date.now()
      reconnectTimer = setTimeout(() => {
        void open()
        schedule()
      }, Math.max(1000, remaining > 90000 ? remaining - 60000 : remaining))
    } catch (error) {
      if (signal.aborted) return
      if (terminal(error)) denied()
      else retry(error)
    }
  }
  const publish = (value: RoomSnapshot) => {
    previous = value
    readFailures = 0
    options.snapshot(value)
    if (value.lobby.room.status === 'finished') {
      stop()
      options.status('stopped', '房間已結束，已停止自動更新。')
    } else if (subscribed) options.status('connected', '即時同步已連線')
    else if (!controller && !reconnectTimer) void open()
  }
  const read = async () => {
    if (stopped || paused || reading || mutations) return
    reading = true
    dirty = false
    lastRead = Date.now()
    const current = epoch
    try {
      const result = await options.read(previous)
      if (!stopped && current === epoch) publish(result)
    } catch (error) {
      respectLimit(error)
      if (stopped || current !== epoch) return
      if (terminal(error) || (error instanceof RoomApiError && error.status === 404)) denied()
      else {
        dirty = true
        blockedUntil = Math.max(blockedUntil, Date.now() + backoff(readFailures++))
        options.status('reconnecting', '無法更新狀態，將自動重試…')
      }
    } finally { reading = false; schedule() }
  }
  return {
    start() { options.status('connecting', '正在連接即時同步…'); invalidate() },
    invalidate,
    reconnect: invalidate,
    setPaused(value: boolean) {
      if (stopped || paused === value) return
      paused = value
      if (paused) {
        epoch++
        dirty = false
        clearTimeout(timer)
        disconnect()
      } else invalidate()
    },
    async mutate(operation: () => Promise<RoomSnapshot>) {
      if (stopped) throw new RoomApiError('UNAUTHORIZED', 401, '房間授權已失效。')
      const current = ++epoch
      mutations++
      clearTimeout(timer)
      try {
        const result = await operation()
        if (!stopped && current === epoch) publish(result)
      } catch (error) {
        respectLimit(error)
        throw error
      } finally { mutations--; schedule() }
    },
    close: stop,
  }
}
