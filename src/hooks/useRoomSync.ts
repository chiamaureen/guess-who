import { useEffect, useRef, useState } from 'react'
import { createRoomSync } from '../lib/room-sync'
import { createRoomPolling } from '../lib/room-polling'
import { realtimeEnabled } from '../lib/features'
import { roomService } from '../services/rooms'
import type { RoomSnapshot, SyncStatus } from '../types/realtime'

export function useRoomSync(code: string, enabled: boolean, onSnapshot: (value: RoomSnapshot) => void, competition = false) {
  const [snapshot, setSnapshot] = useState<RoomSnapshot | null>(null)
  const [status, setStatus] = useState<SyncStatus>('connecting')
  const [message, setMessage] = useState('正在取得最新遊戲狀態…')
  const current = useRef<ReturnType<typeof createRoomSync> | ReturnType<typeof createRoomPolling> | null>(null)
  const callback = useRef(onSnapshot)
  callback.current = onSnapshot
  useEffect(() => {
    setSnapshot(null)
    if (!enabled) return
    const callbacks = { snapshot: (value: RoomSnapshot) => { setSnapshot(value); callback.current(value) }, status: (value: SyncStatus, text: string) => { setStatus(value); setMessage(text) } }
    const isPaused = () => document.visibilityState !== 'visible' || !navigator.onLine
    const options = {
      ...callbacks,
      paused: isPaused(),
      read: (previous: RoomSnapshot | null) => competition
        ? roomService.competitionSnapshot(code)
        : roomService.getPollingSnapshot(code, previous),
    }
    const sync = !competition && realtimeEnabled()
      ? createRoomSync({
          ...options,
          ticket: () => roomService.getRealtimeTicket(code),
          connect: async (...args) => (await import('../lib/realtime-transport')).connectRoomRealtime(...args),
        })
      : createRoomPolling(options)
    current.current = sync
    const visible = () => sync.setPaused(isPaused())
    window.addEventListener('online', visible)
    window.addEventListener('offline', visible)
    document.addEventListener('visibilitychange', visible)
    sync.start()
    return () => { current.current = null; sync.close(); window.removeEventListener('online', visible); window.removeEventListener('offline', visible); document.removeEventListener('visibilitychange', visible) }
  }, [code, enabled, competition])
  return { snapshot, status, message,
    refresh: () => current.current?.invalidate(),
    mutate: async (operation: () => Promise<RoomSnapshot>) => { if (!current.current) throw new Error('房間尚未就緒。'); await current.current.mutate(operation) },
  }
}
