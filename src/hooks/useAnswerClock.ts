import { useCallback, useEffect, useState } from 'react'
import { RoomApiError } from '../lib/room-api'
import { roomService } from '../services/rooms'
import type { CompetitionQuestion } from '../types/game'

// Use a monotonic clock across ticks and a per-tab cap across reloads while
// the first acknowledgement is in flight. Only PostgreSQL sets the deadline.
const now = () => performance.timeOrigin + performance.now()
function localEnd(q: CompetitionQuestion) {
  return q.deadline === undefined ? Infinity : now() + Math.max(0, q.deadline - q.serverNow!)
}

export function useAnswerClock(code: string, matchId: string, question: CompetitionQuestion) {
  const [end, setEnd] = useState(() => localEnd(question))
  const [seconds, setSeconds] = useState<number | null>(null)
  const [paint, setPaint] = useState<{ receipt: string; at: number }>()
  const [error, setError] = useState(false)
  const painted = useCallback((receipt: string) => {
    const key = 'competition:paint:' + question.id
    let at = now()
    try {
      const first = Number(sessionStorage.getItem(key))
      if (first > 0 && first < at) at = first
      else sessionStorage.setItem(key, String(at))
    } catch { /* The server still persists the deadline if storage is disabled. */ }
    setPaint(previous => previous ?? { receipt, at })
    setEnd(previous => Math.min(previous, at + 10000))
  }, [question.id])

  useEffect(() => {
    const limit = localEnd(question)
    setEnd(previous => Math.min(previous, limit))
  }, [question])

  const { id, deadline } = question
  useEffect(() => {
    if (!paint || deadline !== undefined) return
    let disposed = false
    let timer: number
    async function confirm(receipt: string, at: number) {
      try {
        const elapsed = Math.min(10000, Math.max(0, Math.ceil(now() - at)))
        const result = await roomService.displayReady(code, matchId, id, receipt, elapsed)
        if (disposed) return
        const limit = localEnd(result)
        setEnd(previous => Math.min(previous, limit))
      } catch (cause) {
        if (disposed) return
        if (cause instanceof RoomApiError && [401,403,404,409,410].includes(cause.status)) {
          setError(true)
          return
        }
        const wait = cause instanceof RoomApiError && cause.status === 429 ? cause.retryAfter * 1000 + 250 : 3000
        timer = window.setTimeout(() => void confirm(receipt, at), wait)
      }
    }
    void confirm(paint.receipt, paint.at)
    return () => { disposed = true; window.clearTimeout(timer) }
  }, [code, matchId, id, deadline, paint])

  useEffect(() => {
    if (!Number.isFinite(end)) return
    let timer: number
    function tick() {
      window.clearTimeout(timer)
      const left = Math.max(0, end - now())
      const value = Math.ceil(left / 1000)
      setSeconds(value)
      if (value) timer = window.setTimeout(tick, Math.ceil(left - (value - 1) * 1000))
    }
    tick()
    document.addEventListener('visibilitychange', tick)
    return () => { window.clearTimeout(timer); document.removeEventListener('visibilitychange', tick) }
  }, [end])
  return { painted, seconds, error: error && deadline === undefined }
}
