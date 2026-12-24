import { privateImageMime } from '../game-engine/images.ts'
import { competitionCapacity, prepareRound, selectionBoard, type SelectionInput } from './capacity.ts'
import { deriveToken, hashToken, nonce, validNonce, validToken } from './crypto.ts'
import { signRealtimeTicket } from './realtime.ts'

type Payload = Record<string, unknown>
export interface RateLimitRequest {
  action: string
  bootstrap: boolean
  source_bucket: number
  host_hash?: string
  player_hash?: string
  room_code?: string
}
export interface Backend {
  rateLimit(request: RateLimitRequest): Promise<{ allowed: boolean; authenticated: boolean; retryAfter: number }>
  action(action: string, input: Payload): Promise<Payload>
  realtimeGrant?(input: Payload): Promise<Payload>
  groupAction?(action: string, input: Payload): Promise<Payload>
}
export interface HandlerConfig {
  origins: string[]
  publishableKeys: string[]
  signingKey: string
  realtimeSigningJwk?: string
  projectUrl?: string
}

const errors: Record<string, [number, string]> = {
  NOT_READY: [409, '請等待公共螢幕顯示照片。'],
  STALE_STATE: [409, '場次已變更，請重新整理。'],
  DISPLAY_TAKEN: [409, '已有公共螢幕配對。'], NOT_COMPETITION: [409, '這不是競賽房間。'],
  INVALID_INPUT: [400, '輸入格式不正確。'], INVALID_CATEGORIES: [400, '請選擇有效且啟用的分類。'],
  INVALID_GROUPS: [400, '請選擇有效且開放的題庫分組。'], INSUFFICIENT_QUESTIONS: [409, '分組未使用的合格人物不足 15 位，請重新選擇或明確重置自己的歷史。'],
  UNAUTHORIZED: [401, '身分憑證無效或已撤銷，請重新加入。'], FORBIDDEN: [403, '你沒有這個房間的操作權限。'],
  ROOM_NOT_FOUND: [404, '找不到這個房間，請確認代碼。'], ROOM_EXPIRED: [410, '房間已過期，請重新建立房間。'], ROOM_CLOSED: [410, '房間已關閉，無法加入。'],
  ROOM_IN_PROGRESS: [409, '房間正在遊戲中，本階段不支援此操作。'], IDEMPOTENCY_CONFLICT: [409, '重試資料與原請求不同，請重設建立或加入操作。'],
  ROOM_LIMIT: [409, '同一主持人最多保留五個未過期房間，請先關閉舊房間。'], ROOM_FULL: [409, '房間已達 100 位玩家上限。'], ACTIVE_ROOMS: [409, '請先關閉所有進行中或等待中的房間，再撤銷身分。'],
  RATE_LIMITED: [429, '操作太頻繁，請稍後再試。'], SERVICE_UNAVAILABLE: [503, '房間服務尚未完成設定，請稍後再試。'], INTERNAL_ERROR: [500, '房間服務暫時無法處理，請稍後重試。'],
}

export class RoomError extends Error {
  readonly code: string
  constructor(code: string) { super(code); this.code = code }
}

function assertInput(condition: unknown): asserts condition {
  if (!condition) throw new RoomError('INVALID_INPUT')
}

function fields(input: Payload, allowed: string[]) {
  assertInput(Object.keys(input).every(key => allowed.includes(key)))
}

function roomCode(value: unknown) {
  assertInput(typeof value === 'string' && /^[a-zA-Z0-9]{6}$/.test(value.trim()))
  return value.trim().toUpperCase()
}

function nickname(value: unknown) {
  assertInput(typeof value === 'string')
  const normalized = value.trim().normalize('NFC')
  assertInput(Array.from(normalized).length >= 1 && Array.from(normalized).length <= 20 && !/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/.test(normalized))
  return normalized
}

export async function readBody(request: Request): Promise<Payload> {
  assertInput(request.headers.get('content-type')?.split(';')[0].trim() === 'application/json')
  const reader = request.body?.getReader()
  assertInput(reader)
  const chunks: Uint8Array[] = []
  let size = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.length
    if (size > 8192) { await reader.cancel(); throw new RoomError('INVALID_INPUT') }
    chunks.push(value)
  }
  const combined = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) { combined.set(chunk, offset); offset += chunk.length }
  let parsed: unknown
  try { parsed = JSON.parse(new TextDecoder().decode(combined)) } catch { throw new RoomError('INVALID_INPUT') }
  assertInput(parsed && typeof parsed === 'object' && !Array.isArray(parsed))
  return parsed as Payload
}

export function randomRoomCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  return Array.from(crypto.getRandomValues(new Uint8Array(6)), byte => alphabet[byte & 31]).join('')
}

export function safeLobby(data: Payload) {
  const room = data.room as Payload
  const viewer = data.viewer as Payload
  assertInput(room && viewer && Array.isArray(data.categories) && Array.isArray(data.players))
  const selection = data.selection_input ? selectionBoard(data.selection_input as SelectionInput) : undefined
  const match = data.competition as Payload | undefined
  const report = match?.summary as Payload | undefined
  const summary = report ? { winner: report.winner, totals: report.totals, rounds: report.rounds, extra: report.extra } : undefined
  const q = match?.question as Payload | undefined
  const question = q ? { id: q.id, round: q.round, number: q.number, scores: q.scores,
    ...(q.deadline != null ? { deadline: q.deadline, serverNow: q.serverNow } : {}),
    ...(q.verdict === 'A' || q.verdict === 'B' || q.verdict === 'none'
      ? { verdict: q.verdict, revision: q.revision, locked: q.locked, answer: q.answer }
      : viewer.role === 'host' ? { answer: q.answer } : {}) } : undefined
  return {
    ...(match ? { competition: { summary, suddenState: match.suddenState ?? undefined, question, selection, teamNames: match.teamNames, palette: match.palette, paired: match.paired, matchId: match.matchId, matchNumber: match.matchNumber } } : {}),
    room: { id: room.id, code: room.code, status: room.status, currentQuestion: room.currentQuestion, totalQuestions: room.totalQuestions, expiresAt: room.expiresAt },
    categories: (data.categories as Payload[]).map(category => ({ id: category.id, name: category.name, slug: category.slug })),
    players: (data.players as Payload[]).map(player => ({ id: player.id, nickname: player.nickname, joinedAt: player.joinedAt })),
    viewer: { role: viewer.role, id: viewer.id },
  }
}

export function createRoomHandler(config: HandlerConfig, backend: Backend) {
  if (!/^[0-9a-fA-F]{64}$/.test(config.signingKey) || /^(.)\1+$/.test(config.signingKey) || !config.publishableKeys.length || !config.origins.length || config.origins.some(origin => { const url = new URL(origin); return url.origin !== origin || !(url.protocol === 'https:' || url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname)) })) throw new RoomError('SERVICE_UNAVAILABLE')
  return async (request: Request, connection?: { sourceAddress?: string }) => {
    const origin = request.headers.get('origin') ?? ''
    const headers = new Headers({ 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Vary': 'Origin', 'X-Content-Type-Options': 'nosniff' })
    if (!config.origins.includes(origin)) return new Response(JSON.stringify({ error: { code: 'FORBIDDEN', message: '這個網站來源不被允許。' } }), { status: 403, headers })
    headers.set('Access-Control-Allow-Origin', origin)
    headers.set('Access-Control-Allow-Headers', 'content-type, apikey, x-host-credential, x-room-token, x-player-session')
    headers.set('Access-Control-Allow-Methods', 'POST, OPTIONS')
    headers.set('Access-Control-Expose-Headers', 'Retry-After')
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers })
    if (request.method !== 'POST') return new Response(JSON.stringify({ error: { code: 'METHOD_NOT_ALLOWED', message: '僅支援 POST。' } }), { status: 405, headers })
    try {
      const action = new URL(request.url).pathname.split('/').filter(Boolean).at(-1) ?? ''
      assertInput(['host-session', 'create-room', 'join-room', 'get-room-state', 'leave-room', 'close-room', 'get-realtime-ticket', 'get-question-groups', 'set-team-names', 'competition-capacity', 'pick-topic', 'present-question', 'competition-image', 'display-ready', 'judge-question', 'correct-verdict', 'advance-question', 'rematch'].includes(action))
      let input: Payload = {}
      let bodyError: unknown
      try { input = await readBody(request) } catch (error) { bodyError = error }
      const host = request.headers.get('x-host-credential')
      const roomToken = request.headers.get('x-room-token')
      const player = request.headers.get('x-player-session')
      const bootstrap = action === 'host-session' && input.mode === 'bootstrap'
      const address = connection?.sourceAddress?.trim()
      const source = address && address.length <= 128 ? address : 'unavailable'
      const sourceHash = await hashToken('rate-source', await deriveToken(config.signingKey, 'rate-source', source))
      const rateRequest: RateLimitRequest = { action: ['get-realtime-ticket','get-question-groups','competition-capacity','competition-image'].includes(action) ? 'get-room-state' : ['set-team-names', 'pick-topic', 'present-question', 'display-ready', 'judge-question', 'correct-verdict', 'advance-question', 'rematch'].includes(action) ? 'close-room' : action, bootstrap, source_bucket: Number.parseInt(sourceHash.slice(0, 2), 16) }
      if (validToken(host, 'host')) rateRequest.host_hash = await hashToken('host', host)
      else if (validToken(player, 'player')) rateRequest.player_hash = await hashToken('player', player)
      if (typeof input.roomCode === 'string' && /^[a-zA-Z0-9]{6}$/.test(input.roomCode.trim())) rateRequest.room_code = input.roomCode.trim().toUpperCase()
      const rate = await backend.rateLimit(rateRequest)
      if (!rate.allowed) { headers.set('Retry-After', String(rate.retryAfter)); throw new RoomError('RATE_LIMITED') }
      if (!config.publishableKeys.includes(request.headers.get('apikey') ?? '')) throw new RoomError('UNAUTHORIZED')
      if (bodyError) throw bodyError
      if (host && !validToken(host, 'host') || roomToken && !validToken(roomToken, 'room') || player && !validToken(player, 'player')) throw new RoomError('UNAUTHORIZED')
      assertInput(!(host && player) && !(player && roomToken))
      if (!rate.authenticated) throw new RoomError('UNAUTHORIZED')
      const credentials: Payload = host ? { host_hash: await hashToken('host', host) } : player ? { player_hash: await hashToken('player', player) } : {}
      if (roomToken) credentials.room_token_hash = await hashToken('room', roomToken)
      let data: Payload
      if (action === 'rematch') {
        if (!host || !roomToken || player) throw new RoomError('UNAUTHORIZED')
        fields(input, ['roomCode','matchId'])
        assertInput(typeof input.matchId === 'string')
        const auth = { ...credentials, room_code: roomCode(input.roomCode), match_id: input.matchId }
        const check = await backend.action(action, auth)
        if (check.inventory) {
          const capacity = competitionCapacity(check.inventory as Parameters<typeof competitionCapacity>[0])
          data = capacity.canStart
            ? safeLobby(await backend.action(action, { ...auth, inventory: check.inventory }))
            : { rematchReason: capacity.reason }
        } else data = safeLobby(check)
      } else if (action === 'competition-capacity') {
        fields(input, ['roomCode'])
        if (!host || !roomToken || player) throw new RoomError('UNAUTHORIZED')
        const inventory = await backend.action(action, { ...credentials, room_code: roomCode(input.roomCode) })
        data = competitionCapacity(inventory as unknown as Parameters<typeof competitionCapacity>[0])
      } else if (action === 'get-question-groups') {
        fields(input, [])
        if (!host || player || roomToken) throw new RoomError('UNAUTHORIZED')
        if (!backend.groupAction) throw new RoomError('SERVICE_UNAVAILABLE')
        const result = await backend.groupAction(action, credentials)
        assertInput(Array.isArray(result.groups))
        data = { groups: (result.groups as Payload[]).map(group => ({ id: group.id, name: group.name, slug: group.slug, categoryId: group.categoryId, available: group.available, selectable: group.selectable, reason: group.reason })) }
      } else if (action === 'get-realtime-ticket') {
        fields(input, ['roomCode'])
        if (!(host && roomToken || player)) throw new RoomError('UNAUTHORIZED')
        if (!backend.realtimeGrant || !config.realtimeSigningJwk || !config.projectUrl) throw new RoomError('SERVICE_UNAVAILABLE')
        const grant = await backend.realtimeGrant({ ...credentials, room_code: roomCode(input.roomCode) })
        data = await signRealtimeTicket(config.realtimeSigningJwk, `${config.projectUrl}/auth/v1`, grant)
      } else if (action === 'host-session') {
        fields(input, ['mode', 'bootstrapKey', 'confirm'])
        if (bootstrap) {
          assertInput(!host && !player && !roomToken && validNonce(input.bootstrapKey))
          const credential = `gw_host_${await deriveToken(config.signingKey, 'host', input.bootstrapKey)}`
          const result = await backend.action(action, { mode: 'bootstrap', host_hash: await hashToken('host', credential) })
          data = { hostId: result.hostId, credential }
        } else {
          if (!host || player || roomToken) throw new RoomError('UNAUTHORIZED')
          assertInput(input.mode === 'resume' || input.mode === 'revoke' && input.confirm === true)
          const result = await backend.action(action, { ...credentials, mode: input.mode, revoke_hash: input.mode === 'revoke' ? await hashToken('revoked', nonce()) : undefined })
          data = input.mode === 'revoke' ? { revoked: result.revoked } : { hostId: result.hostId }
        }
      } else if (action === 'create-room') {
        const competition = input.mode === 'competition'
        fields(input, competition ? ['mode', 'requestKey'] : ['categoryIds', 'groupIds', 'requestKey'])
        if (!host || roomToken || player) throw new RoomError('UNAUTHORIZED')
        const grouped = Object.hasOwn(input, 'groupIds')
        const selected = grouped ? input.groupIds : input.categoryIds
        assertInput(validNonce(input.requestKey))
        if (!competition) assertInput(!(grouped && Object.hasOwn(input,'categoryIds')) && Array.isArray(selected) && selected.length >= 1 && selected.length <= (grouped ? 8 : 32) && selected.every(value => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) && new Set(selected).size === selected.length)
        if (grouped && !backend.groupAction) throw new RoomError('SERVICE_UNAVAILABLE')
        const controlToken = `gw_room_${await deriveToken(host, 'room', input.requestKey)}`
        let result: Payload | undefined
        for (let attempt = 0; attempt < 8; attempt++) {
          try { result = await (grouped ? backend.groupAction! : backend.action)(action, { ...credentials, ...(competition ? { mode: 'competition' } : grouped ? { group_ids: selected } : { category_ids: selected }), room_token_hash: await hashToken('room', controlToken), room_code: randomRoomCode() }); break }
          catch (error) { if (!(error instanceof RoomError) || error.code !== 'ROOM_CODE_COLLISION') throw error }
        }
        if (!result) throw new RoomError('INTERNAL_ERROR')
        data = { ...safeLobby(result), hostToken: controlToken }
      } else if (action === 'present-question') {
        if (!host || !roomToken || player) throw new RoomError('UNAUTHORIZED')
        fields(input, ['roomCode','matchId','round'])
        assertInput(typeof input.matchId === 'string' && Number.isInteger(input.round))
        data = safeLobby(await backend.action(action, { ...credentials, room_code: roomCode(input.roomCode),
          match_id: input.matchId, round: input.round }))
      } else if (action === 'advance-question') {
        if (!host || !roomToken || player) throw new RoomError('UNAUTHORIZED')
        fields(input, ['roomCode','matchId','questionId','revision'])
        assertInput(typeof input.matchId === 'string' && typeof input.questionId === 'string' &&
          typeof input.revision === 'number' && Number.isSafeInteger(input.revision) && input.revision > 0)
        data = safeLobby(await backend.action(action, { ...credentials, room_code: roomCode(input.roomCode),
          match_id: input.matchId, question_id: input.questionId, revision: input.revision }))
      } else if (action === 'judge-question' || action === 'correct-verdict') {
        if (!host || !roomToken || player) throw new RoomError('UNAUTHORIZED')
        const correcting = action === 'correct-verdict'
        fields(input, ['roomCode','matchId','questionId','verdict', ...(correcting ? ['revision'] : [])])
        if (correcting) assertInput(typeof input.revision === 'number' && Number.isSafeInteger(input.revision) &&
          input.revision > 0 && input.revision <= 2147483647)
        assertInput(typeof input.matchId === 'string' && typeof input.questionId === 'string' &&
          (input.verdict === 'A' || input.verdict === 'B' || input.verdict === 'none'))
        data = safeLobby(await backend.action(action, { ...credentials, room_code: roomCode(input.roomCode),
          match_id: input.matchId, question_id: input.questionId, verdict: input.verdict, ...(correcting ? { revision: input.revision } : {}) }))
      } else if (action === 'display-ready') {
        if (!player || host || roomToken) throw new RoomError('UNAUTHORIZED')
        fields(input, ['roomCode','matchId','questionId','receipt','elapsedMs'])
        assertInput(typeof input.matchId === 'string' && typeof input.questionId === 'string' &&
          typeof input.elapsedMs === 'number' && Number.isInteger(input.elapsedMs) && input.elapsedMs >= 0 && input.elapsedMs <= 10000)
        const receipt = await deriveToken(config.signingKey, 'display-ready', player + ':' + input.questionId)
        if (receipt !== input.receipt) throw new RoomError('UNAUTHORIZED')
        data = safeLobby(await backend.action(action, { ...credentials, room_code: roomCode(input.roomCode),
          match_id: input.matchId, question_id: input.questionId, elapsed_ms: input.elapsedMs }))
      } else if (action === 'competition-image') {
        if (!(host && roomToken || player)) throw new RoomError('UNAUTHORIZED')
        fields(input, ['roomCode','questionId'])
        assertInput(typeof input.questionId === 'string')
        const result = await backend.action(action, { ...credentials, room_code: roomCode(input.roomCode), question_id: input.questionId })
        assertInput(typeof result.png === 'string' && result.png.length <= 710000 && typeof result.topic === 'string')
        const bytes = Uint8Array.from(atob(result.png), c => c.charCodeAt(0))
        const mime = privateImageMime(bytes)
        assertInput(mime)
        headers.set('Content-Type', mime)
        headers.set('Content-Disposition', 'inline; filename="photo.' + (mime === 'image/jpeg' ? 'jpg' : mime.slice(6)) + '"')
        headers.set('Access-Control-Expose-Headers', 'Retry-After, X-Topic, X-Display-Receipt')
        if (player) headers.set('X-Display-Receipt', await deriveToken(config.signingKey, 'display-ready', player + ':' + input.questionId))
        headers.set('X-Topic', encodeURIComponent(result.topic))
        return new Response(bytes, { headers })
      } else if (action === 'pick-topic') {
        if (!host || !roomToken || player) throw new RoomError('UNAUTHORIZED')
        fields(input, ['roomCode', 'matchId', 'round', 'turn', 'topicId'])
        assertInput(typeof input.matchId === 'string' && typeof input.topicId === 'string' &&
          Number.isInteger(input.round) && (input.turn === 'A' || input.turn === 'B'))
        const auth = { ...credentials, room_code: roomCode(input.roomCode) }
        const current = await backend.action('get-room-state', auth)
        const selection = current.selection_input as SelectionInput | undefined
        if (!selection || (current.competition as Payload)?.matchId !== input.matchId ||
            input.round !== selection.round || input.turn !== selection.turn) throw new RoomError('STALE_STATE')
        const choice = selectionBoard(selection).options.find(topic => topic.id === input.topicId)
        if (!choice || choice.reason) throw new RoomError('INVALID_GROUPS')
        data = safeLobby(await backend.action(action, { ...auth, match_id: input.matchId, round: input.round,
          ...(Object.keys(selection.picks).length ? prepareRound(selection, input.topicId) : {}),
          turn: input.turn, topic_id: input.topicId, picks: selection.picks, inventory: selection.inventory }))
      } else if (action === 'set-team-names') {
        if (!host || !roomToken || player) throw new RoomError('UNAUTHORIZED')
        fields(input, ['roomCode', 'matchId', 'names'])
        assertInput(typeof input.matchId === 'string' && Array.isArray(input.names) && input.names.length === 2)
        const [a, b] = input.names.map(nickname)
        assertInput(a !== b)
        data = safeLobby(await backend.action(action, { ...credentials, room_code: roomCode(input.roomCode),
          match_id: input.matchId, team_a: a, team_b: b }))
      } else if (action === 'join-room') {
        const display = input.display === true
        fields(input, ['roomCode', display ? 'display' : 'nickname', 'joinKey'])
        assertInput(!host && !roomToken && !player && validNonce(input.joinKey))
        const code = roomCode(input.roomCode)
        const session = `gw_player_${await deriveToken(config.signingKey, 'player', `${code}:${input.joinKey}`)}`
        const result = await backend.action(action, { room_code: code, ...(display ? { display: true, nickname: '公共螢幕' } : { nickname: nickname(input.nickname) }), player_hash: await hashToken('player', session) })
        data = { ...safeLobby(result), playerSession: session }
      } else {
        fields(input, action === 'close-room' ? ['roomCode','matchId'] : ['roomCode'])
        if (action === 'close-room' && (!host || !roomToken) || action === 'leave-room' && !player || action === 'get-room-state' && !(host && roomToken || player)) throw new RoomError('UNAUTHORIZED')
        const result = await backend.action(action, { ...credentials, room_code: roomCode(input.roomCode),
          ...(action === 'close-room' && input.matchId !== undefined ? { match_id: input.matchId } : {}) })
        data = action === 'leave-room' ? { left: result.left } : safeLobby(result)
      }
      return new Response(JSON.stringify({ data }), { status: 200, headers })
    } catch (cause) {
      const code = cause instanceof RoomError && cause.code in errors ? cause.code : 'INTERNAL_ERROR'
      const [status, message] = errors[code]
      return new Response(JSON.stringify({ error: { code, message } }), { status, headers })
    }
  }
}
