import { readSupabaseConfig } from './supabase-config'
import type { LobbyState } from '../types/game'

export class RoomApiError extends Error {
  readonly code: string
  readonly status: number
  readonly retryAfter: number
  constructor(code: string, status: number, message: string, retryAfter = 5) { super(message); this.code = code; this.status = status; this.retryAfter = retryAfter }
}

const messages: Record<string, string> = {
  NOT_READY: '請等公共螢幕顯示照片後再判定。',
  DISPLAY_TAKEN: '已有公共螢幕配對，請先在原螢幕離開房間。', NOT_COMPETITION: '此房間請改用暱稱加入。',
  INVALID_GROUPS: '題庫分組尚未開放或不存在，請重新選擇。',
  INVALID_INPUT: '輸入格式不正確。', INVALID_CATEGORIES: '分類已停用或不存在，請重新選擇。', UNAUTHORIZED: '身分憑證已失效，請重新加入或明確撤銷舊主持人身分。',
  FORBIDDEN: '你沒有這個房間的操作權限。', ROOM_NOT_FOUND: '找不到這個房間，請確認代碼。', ROOM_EXPIRED: '房間已過期，請重新建立房間。', ROOM_CLOSED: '房間已關閉，無法加入。',
  ROOM_IN_PROGRESS: '房間正在遊戲中，本階段不支援此操作。', ROOM_LIMIT: '請先關閉舊房間，同一主持人最多保留五間未過期房間。', ROOM_FULL: '房間已滿，請聯絡主持人。',
  RATE_LIMITED: '操作太頻繁，請稍候再試。', ACTIVE_ROOMS: '請先關閉所有進行中或等待中的房間，再撤銷身分。', IDEMPOTENCY_CONFLICT: '上次請求尚待確認，請使用原本資料重試。',
  INSUFFICIENT_QUESTIONS: '可用人物不足 15 位。請增加分類，或在結束遊戲後手動重置自己的歷史。',
  ANSWER_NOT_REVEALED: '請先揭曉答案。', LAST_QUESTION: '已到第 15 題，請結束遊戲。', INVALID_STATE: '目前狀態不允許此操作。',
  STALE_STATE: '狀態已更新，請按「重新取得遊戲狀態」再操作。', GAME_ACTIVE: '請先結束進行中的遊戲，才能重置歷史。', CONFIRM_REQUIRED: '請明確確認重置歷史。',
}

export async function requestRoomApi(action: string, input: Record<string, unknown>, credentials: Record<string, string> = {}, service: 'room-system' | 'game-engine' = 'room-system'): Promise<Response> {
  const config = readSupabaseConfig(import.meta.env)
  let response: Response
  try {
    response = await fetch(`${config.url}/functions/v1/${service}/${action}`, { method: 'POST', headers: { 'Content-Type': 'application/json', apikey: config.publishableKey, ...credentials }, body: JSON.stringify(input), credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(15000) })
  } catch { throw new RoomApiError('NETWORK', 0, '房間服務尚未部署、連線失敗或逾時；請保留本頁，稍後重試同一筆操作。') }
  return response
}

export async function readApiResponse(response: Response): Promise<Record<string, unknown>> {
  const retryHeader = response.headers.get('Retry-After')
  const retryAfter = retryHeader && /^\d+$/.test(retryHeader.trim()) ? Number(retryHeader) : retryHeader ? (Date.parse(retryHeader) - Date.now()) / 1000 : NaN
  const retrySeconds = Number.isFinite(retryAfter) && retryAfter > 0 ? Math.ceil(retryAfter) : 5
  let body: { data?: Record<string, unknown>; error?: { code?: string } }
  try { body = await response.json() } catch { throw new RoomApiError('INVALID_RESPONSE', response.status, '房間服務回應無法識別，請稍後重試。', retrySeconds) }
  if (!response.ok || !body.data || typeof body.data !== 'object') {
    const code = body.error?.code ?? 'SERVICE_UNAVAILABLE'
    throw new RoomApiError(code, response.status, messages[code] ?? '房間服務尚未部署或暫時無法使用，請稍後重試。', retrySeconds)
  }
  return body.data
}

export async function invokeRoomApi(action: string, input: Record<string, unknown>, credentials: Record<string, string> = {}): Promise<Record<string, unknown>> {
  return readApiResponse(await requestRoomApi(action, input, credentials))
}

export function parseLobby(value: unknown): LobbyState {
  if (!value || typeof value !== 'object') throw new Error('房間資料格式錯誤。')
  const data = value as LobbyState
  if (!data.room || typeof data.room.id !== 'string' || !/^[A-Z0-9]{6}$/.test(data.room.code) || !['waiting', 'playing', 'finished'].includes(data.room.status) || data.room.totalQuestions !== 15 || !Number.isInteger(data.room.currentQuestion) || data.room.currentQuestion < 0 || data.room.currentQuestion > 15 || !Number.isFinite(Date.parse(data.room.expiresAt)) || !data.viewer || !['host', 'player'].includes(data.viewer.role) || typeof data.viewer.id !== 'string' || !Array.isArray(data.categories) || !Array.isArray(data.players) || !data.categories.every(category => typeof category.id === 'string' && typeof category.name === 'string' && typeof category.slug === 'string') || !data.players.every(player => typeof player.id === 'string' && typeof player.nickname === 'string' && typeof player.joinedAt === 'string')) throw new Error('房間資料格式錯誤，請重新整理。')
  const match = data.competition
  if (match !== undefined && (!match || !Array.isArray(match.teamNames) || match.teamNames.length !== 2 ||
      !match.teamNames.every(name => typeof name === 'string' && name.trim() && Array.from(name).length <= 20) ||
      !Number.isInteger(match.palette) || match.palette < 0 || match.palette > 3 || typeof match.paired !== 'boolean' || typeof match.matchId !== 'string' ||
      !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(match.matchId) ||
      !Number.isSafeInteger(match.matchNumber) || match.matchNumber < 1)) throw new Error('競賽場次格式錯誤。')
  const question = match?.question
  if (match?.suddenState !== undefined && !['ready', 'playing', 'draw', 'A', 'B'].includes(match.suddenState)) {
    throw new Error('驟死賽狀態不完整。')
  }
  const betweenRounds = data.room.status === 'playing' && match?.selection &&
    match.selection.round > 1 && data.room.currentQuestion === (match.selection.round - 1) * 5
  if (match && (Boolean(question) !== (data.room.status === 'playing' && !betweenRounds) || question && (
    ((question.deadline !== undefined || question.serverNow !== undefined) &&
      (!Number.isSafeInteger(question.deadline) || !Number.isSafeInteger(question.serverNow) ||
        question.deadline! - question.serverNow! > 10000)) ||
    typeof question.id !== 'string' || !question.id || ![0,1,2,3].includes(question.round) ||
    !Number.isInteger(question.number) || question.number < 1 || (question.round !== 0 && question.number > 5) ||
    !Array.isArray(question.scores) || question.scores.length !== 2 ||
    !question.scores.every(n => Number.isSafeInteger(n) && n >= 0) ||
    (question.verdict !== undefined && (!['A', 'B', 'none'].includes(question.verdict) || question.deadline === undefined ||
      !Number.isSafeInteger(question.revision) || question.revision! < 1 || typeof question.locked !== 'boolean')) ||
    (data.viewer.role === 'host' || question.verdict !== undefined ? typeof question.answer !== 'string' : question.answer !== undefined)
  ))) throw new Error('競賽題目資料格式錯誤。')
  const summary = match?.summary
  if (summary !== undefined) {
    const invalid = new Error('結算與比分不一致，請重新整理。')
    if (!summary || !question?.locked || !Array.isArray(summary.rounds) || summary.rounds.length !== 3 ||
        !Array.isArray(summary.totals) || summary.totals.length !== 2) throw invalid
    const rows = summary.extra === null ? summary.rounds : [...summary.rounds, summary.extra]
    let a = 0, b = 0
    for (const [i, row] of rows.entries()) {
      if (!Array.isArray(row) || row.length !== 3 || !row.every(n => Number.isSafeInteger(n) && n >= 0) ||
          (i < 3 ? row[0] + row[1] + row[2] !== 5 : row[0] + row[1] > 1 || a !== b)) throw invalid
      a += row[0]
      b += row[1]
    }
    if (a !== summary.totals[0] || b !== summary.totals[1] || a !== question.scores[0] || b !== question.scores[1] ||
        summary.winner !== (a === b ? 'draw' : a > b ? 'A' : 'B')) throw invalid
  }
  const selection = match?.selection
  if (selection !== undefined && (!selection || ![1, 2, 3].includes(selection.round) ||
      !['A', 'B'].includes(selection.starter) || !['A', 'B', null].includes(selection.turn) || !Array.isArray(selection.options) ||
      ![8, 10].includes(selection.options.length) || !selection.options.every(option => option &&
        typeof option.id === 'string' && typeof option.name === 'string' &&
        typeof option.reason === 'string' && ['A', 'B', null].includes(option.pickedBy)) ||
      (selection.turn === null
        ? !['A', 'B'].every(team => selection.options.filter(o => o.pickedBy === team).length === 1) ||
          !selection.options.some(o => o.id === selection.systemTopicId && !o.pickedBy)
        : selection.systemTopicId !== null) ||
      new Set(selection.options.map(option => option.id)).size !== selection.options.length)) throw new Error('選題狀態不完整，請重新整理。')
  return { ...(match ? { competition: { summary, suddenState: match.suddenState, question, selection, palette: match.palette, teamNames: match.teamNames, paired: match.paired, matchId: match.matchId, matchNumber: match.matchNumber } } : {}),
    room: { id: data.room.id, code: data.room.code, status: data.room.status, currentQuestion: data.room.currentQuestion, totalQuestions: 15, expiresAt: data.room.expiresAt }, categories: data.categories.map(category => ({ id: category.id, name: category.name, slug: category.slug })), players: data.players.map(player => ({ id: player.id, nickname: player.nickname, joinedAt: player.joinedAt })), viewer: { id: data.viewer.id, role: data.viewer.role } }
}

export function invitationUrl(code: string, baseUrl: string, origin: string, mode: 'player' | 'display' = 'player') {
  if (!/^[A-Z0-9]{6}$/.test(code)) throw new Error('房間代碼格式錯誤。')
  const url = new URL(baseUrl, origin)
  url.hash = mode === 'display' ? `/join?code=${code}&display=1` : `/room/${code}`
  return url.href
}
