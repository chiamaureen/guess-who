import { requestRoomApi, readApiResponse, invokeRoomApi, parseLobby, RoomApiError } from '../lib/room-api'
import { browserSessionLock, browserStorage, randomRequestKey, sessionStore } from '../lib/room-storage'
import type { StoragePort } from '../lib/room-storage'
import { validateJoinRoom } from '../lib/validation'
import type { Verdict, CompetitionCapacity, Category, QuestionGroup, JoinRoomInput, LobbyState, RoomSession } from '../types/game'
import { invokeGameApi, loadGameImage, parseGameState } from '../lib/game-api'
import type { GameAction } from '../types/game-engine'
import type { RealtimeTicket, RoomSnapshot } from '../types/realtime'

type Api = typeof invokeRoomApi
type Lock = <Result>(operation: () => Promise<Result>) => Promise<Result>
type HostIdentity = { hostId: string; credential: string }
type PendingCreation = { mode?: 'competition'; requestKey: string; categoryIds: string[]; groupIds?: string[] }

export function createRoomService(options: { storage?: () => StoragePort; lock?: Lock; api?: Api; gameApi?: typeof invokeGameApi; imageApi?: typeof loadGameImage } = {}) {
  const store = sessionStore(options.storage ?? browserStorage)
  const locked = options.lock ?? browserSessionLock
  const api = options.api ?? invokeRoomApi
  const gameApi = options.gameApi ?? invokeGameApi
  let creation: Promise<LobbyState> | undefined
  const gameReads = new Map<string, Promise<ReturnType<typeof parseGameState>>>()
  const hostIdentity = (): HostIdentity | undefined => {
    const value = store.read('host') as HostIdentity | undefined
    if (value === undefined) return undefined
    if (!value || typeof value.hostId !== 'string' || typeof value.credential !== 'string' || !/^gw_host_[A-Za-z0-9_-]{43}$/.test(value.credential)) throw new Error('主持人身分資料已損壞，請先確認本機儲存，勿直接重建身分。')
    return value
  }
  const pendingCreation = (): PendingCreation | undefined => {
    const value = store.read('create') as PendingCreation | undefined
    if (value !== undefined && (!value || (value.mode !== undefined && value.mode !== 'competition') || !/^[A-Za-z0-9_-]{43}$/.test(value.requestKey) || !Array.isArray(value.categoryIds) || !value.categoryIds.every(id => typeof id === 'string') || value.groupIds !== undefined && (!Array.isArray(value.groupIds) || !value.groupIds.every(id => typeof id === 'string')))) throw new Error('建立房間的重試資料已損壞，請檢查本機儲存。')
    return value
  }
  const credentials = (session: RoomSession): Record<string, string> => {
    if (session.role === 'player') return { 'x-player-session': session.token }
    const host = hostIdentity()
    if (!host) throw new RoomApiError('UNAUTHORIZED', 401, '此裝置的主持人身分已遺失，無法恢復控制權。')
    return { 'x-host-credential': host.credential, 'x-room-token': session.token }
  }
  const loadState = async (code: string) => {
    const session = store.getSession(code)
    if (!session) throw new RoomApiError('UNAUTHORIZED', 401, '尚未加入這個房間。')
    return parseLobby(await api('get-room-state', { roomCode: code }, credentials(session)))
  }
  const gameCredentials = (code: string, hostOnly = false) => {
    const session = store.getSession(code)
    if (!session || hostOnly && session.role !== 'host') throw new RoomApiError('FORBIDDEN', 403, '只有主持人可以控制遊戲。')
    return credentials(session)
  }
  const ensureHost = async () => {
    const existing = hostIdentity()
    if (existing) return existing
    let bootstrapKey = store.read('host-bootstrap')
    if (bootstrapKey === undefined) { bootstrapKey = randomRequestKey(); store.write('host-bootstrap', bootstrapKey) }
    if (typeof bootstrapKey !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(bootstrapKey)) throw new Error('主持人建立請求資料已損壞。')
    const result = await api('host-session', { mode: 'bootstrap', bootstrapKey })
    if (typeof result.hostId !== 'string' || typeof result.credential !== 'string' || !/^gw_host_[A-Za-z0-9_-]{43}$/.test(result.credential)) throw new Error('主持人身分回應不正確。')
    const identity = { hostId: result.hostId, credential: result.credential }
    store.write('host', identity)
    store.remove('host-bootstrap')
    return identity
  }
  const snapshot = async (code: string, data: Record<string, unknown>): Promise<RoomSnapshot> => {
    const game = parseGameState(data)
    const lobby = Array.isArray(data.players) && Array.isArray(data.categories) ? parseLobby(data) : await loadState(code)
    return { game, lobby: { ...lobby, room: game.room, viewer: game.viewer } }
  }
  return {
    pendingCreation,
    savedCodes: () => store.codes(),
    hasSession: (code: string) => !!store.getSession(code),
    getState: loadState,
    async competitionCapacity(code: string): Promise<CompetitionCapacity> {
      const result = await api('competition-capacity', { roomCode: code }, gameCredentials(code, true))
      const { total, canStart, reason, groups } = result
      if (typeof total !== 'number' || !Number.isSafeInteger(total) || total < 0 ||
          typeof canStart !== 'boolean' || typeof reason !== 'string' || !Array.isArray(groups) ||
          ![8, 10].includes(groups.length) || !groups.every(group => group && typeof group.name === 'string' &&
            Number.isSafeInteger(group.available) && group.available >= 0 && group.available <= total &&
            ['disabled', 'empty', 'random', 'team'].includes(group.eligibility))) {
        throw new Error('題庫容量回應不完整，請重新檢查。')
      }
      return { total, canStart, reason, groups }
    },
    async rematch(code: string, matchId: string): Promise<RoomSnapshot> {
      const result = await api('rematch', { roomCode: code, matchId }, gameCredentials(code, true))
      if (typeof result.rematchReason === 'string') throw new Error(result.rematchReason)
      const lobby = parseLobby(result)
      return { lobby, game: { room: lobby.room, viewer: lobby.viewer, question: null } }
    },
    async advanceQuestion(code: string, matchId: string, questionId: string, revision: number): Promise<RoomSnapshot> {
      const lobby = parseLobby(await api('advance-question', { roomCode: code, matchId, questionId, revision }, gameCredentials(code, true)))
      return { lobby, game: { room: lobby.room, viewer: lobby.viewer, question: null } }
    },
    async judgeQuestion(code: string, matchId: string, questionId: string, verdict: Verdict, revision?: number): Promise<RoomSnapshot> {
      const action = revision === undefined ? 'judge-question' : 'correct-verdict'
      const lobby = parseLobby(await api(action, { roomCode: code, matchId, questionId, verdict, revision }, gameCredentials(code, true)))
      return { lobby, game: { room: lobby.room, viewer: lobby.viewer, question: null } }
    },
    async presentQuestion(code: string, matchId: string, round: number): Promise<RoomSnapshot> {
      const lobby = parseLobby(await api('present-question', { roomCode: code, matchId, round }, gameCredentials(code, true)))
      return { lobby, game: { room: lobby.room, viewer: lobby.viewer, question: null } }
    },
    async competitionPhoto(code: string, questionId: string) {
      const response = await requestRoomApi('competition-image', { roomCode: code, questionId }, gameCredentials(code))
      if (!response.ok) await readApiResponse(response)
      const topic = decodeURIComponent(response.headers.get('X-Topic') ?? '')
      const image = await response.blob()
      if (!topic || !['image/png','image/webp','image/jpeg'].includes(image.type) || !image.size ||
          image.size > (image.type === 'image/webp' ? 307200 : 524288)) throw new Error('圖片格式錯誤。')
      const receipt = response.headers.get('X-Display-Receipt')
      if (!receipt) throw new Error('缺少公共螢幕圖片確認資料。')
      return { topic, image, receipt }
    },
    async displayReady(code: string, matchId: string, questionId: string, receipt: string, elapsedMs: number) {
      const lobby = parseLobby(await api('display-ready', { roomCode: code, matchId, questionId, receipt, elapsedMs }, gameCredentials(code)))
      const question = lobby.competition?.question
      if (question?.id !== questionId || question.deadline === undefined) throw new Error('無法確認出題時間。')
      return question
    },
    async pickTopic(code: string, match: NonNullable<LobbyState['competition']>, topicId: string): Promise<RoomSnapshot> {
      const selection = match.selection
      if (!selection?.turn) throw new Error('目前不能選擇主題。')
      const lobby = parseLobby(await api('pick-topic', {
        roomCode: code, matchId: match.matchId, round: selection.round, turn: selection.turn, topicId,
      }, gameCredentials(code, true)))
      return { lobby, game: { room: lobby.room, viewer: lobby.viewer, question: null } }
    },
    async setTeamNames(code: string, matchId: string, names: string[]): Promise<RoomSnapshot> {
      if (names.some(name => !name) || names[0] === names[1]) throw new Error('請填寫兩個不同的隊名。')
      const lobby = parseLobby(await api('set-team-names', { roomCode: code, matchId, names }, gameCredentials(code, true)))
      return { lobby, game: { room: lobby.room, viewer: lobby.viewer, question: null } }
    },
    async competitionSnapshot(code: string): Promise<RoomSnapshot> {
      const lobby = await loadState(code)
      if (!lobby.competition) throw new Error('競賽房間資料不完整。')
      return { lobby, game: { room: lobby.room, viewer: lobby.viewer, question: null } }
    },
    async getSnapshot(code: string) {
      return snapshot(code, await gameApi('get-game-state', { roomCode: code }, gameCredentials(code)))
    },
    async getPollingSnapshot(code: string, previous: RoomSnapshot | null): Promise<RoomSnapshot> {
      if (!previous) return snapshot(code, await gameApi('get-game-state', { roomCode: code }, gameCredentials(code)))
      if (previous.lobby.room.status === 'waiting') {
        const lobby = await loadState(code)
        if (lobby.room.status === 'waiting') return { lobby, game: { ...previous.game, room: lobby.room, viewer: lobby.viewer } }
        const game = parseGameState(await gameApi('get-game-state', { roomCode: code }, gameCredentials(code)))
        return { lobby: { ...lobby, room: game.room, viewer: game.viewer }, game }
      }
      const data = await gameApi('get-game-state', { roomCode: code }, gameCredentials(code))
      const game = parseGameState(data)
      const lobby = Array.isArray(data.players) && Array.isArray(data.categories) ? parseLobby(data) : { ...previous.lobby, room: game.room, viewer: game.viewer }
      return { lobby, game }
    },
    async getRealtimeTicket(code: string): Promise<RealtimeTicket> {
      const value = await api('get-realtime-ticket', { roomCode: code }, gameCredentials(code))
      const ticket = value as unknown as RealtimeTicket
      if (!/^gw-room:[0-9a-f-]{36}$/.test(ticket.topic) || typeof ticket.accessToken !== 'string' || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(ticket.accessToken) || ticket.accessToken.length > 2048 || !Number.isFinite(Date.parse(ticket.expiresAt)) || Date.parse(ticket.expiresAt) <= Date.now() || Date.parse(ticket.expiresAt) > Date.now() + 300000) throw new Error('即時同步授權格式錯誤。')
      return { topic: ticket.topic, accessToken: ticket.accessToken, expiresAt: ticket.expiresAt }
    },
    controlSnapshot(code: string, action: GameAction, questionId?: string) {
      return locked(async () => snapshot(code, await gameApi(action, { roomCode: code, ...(questionId ? { questionId } : {}) }, gameCredentials(code, true))))
    },
    async getGameState(code: string) {
      const pending = gameReads.get(code)
      if (pending) return pending
      const request = gameApi('get-game-state', { roomCode: code }, gameCredentials(code)).then(parseGameState).finally(() => { gameReads.delete(code) })
      gameReads.set(code, request)
      return request
    },
    controlGame(code: string, action: GameAction, questionId?: string) {
      return locked(async () => parseGameState(await gameApi(action, { roomCode: code, ...(questionId ? { questionId } : {}) }, gameCredentials(code, true))))
    },
    getGameImage(code: string, questionId: string) {
      return (options.imageApi ?? loadGameImage)(code, questionId, gameCredentials(code))
    },
    resetHistory(code: string, historyRevision: string, confirm: boolean) {
      return locked(async () => {
        if (!confirm) throw new Error('請明確確認重置歷史。')
        const headers = gameCredentials(code, true)
        await gameApi('reset-question-history', { confirm: true, historyRevision }, { 'x-host-credential': headers['x-host-credential'] })
      })
    },
    async categories(): Promise<Category[]> {
      const { getSupabaseClient } = await import('../lib/supabase')
      const { data, error } = await getSupabaseClient().from('categories').select('id,name,slug').eq('is_active', true).order('slug')
      if (error || !data) throw new Error('無法讀取分類，請確認 Supabase 設定或稍後重試。')
      return data
    },
    questionGroups(): Promise<QuestionGroup[]> {
      return locked(async () => {
        const host = await ensureHost()
        const data = await api('get-question-groups', {}, { 'x-host-credential': host.credential })
        if (!Array.isArray(data.groups) || ![8, 10].includes(data.groups.length) || !data.groups.every(group => group && typeof group.id === 'string' && typeof group.categoryId === 'string' && typeof group.name === 'string' && typeof group.slug === 'string' && Number.isInteger(group.available) && group.available >= 0 && typeof group.selectable === 'boolean' && (!group.selectable || group.available >= 15) && typeof group.reason === 'string') || new Set(data.groups.map(group => group.id)).size !== data.groups.length) throw new Error('題庫分組回應不正確，暫不允許建立房間。')
        return data.groups as QuestionGroup[]
      })
    },
    create(selection: string[] | 'competition', groupIds?: string[]) {
      const categoryIds = selection === 'competition' ? [] : selection
      if (creation) return creation
      creation = locked(async () => {
        const previous = pendingCreation()
        if (previous && (previous.mode === 'competition') !== (selection === 'competition')) throw new Error('請先確認上次建房結果。')
        if (selection !== 'competition' && !categoryIds.length && !groupIds?.length && !previous) throw new Error('請至少選擇一個人物分組。')
        const host = await ensureHost()
        const pending: PendingCreation = previous ?? { mode: selection === 'competition' ? selection : undefined, requestKey: randomRequestKey(), categoryIds: [...categoryIds].sort(), ...(groupIds ? { groupIds: [...groupIds].sort() } : {}) }
        store.write('create', pending)
        try {
          const result = await api('create-room', { ...(pending.mode ? { mode: pending.mode } : pending.groupIds ? { groupIds: pending.groupIds } : { categoryIds: pending.categoryIds }), requestKey: pending.requestKey }, { 'x-host-credential': host.credential })
          const state = parseLobby(result)
          if (!!state.competition !== !!pending.mode || state.viewer.role !== 'host' || state.viewer.id !== host.hostId || typeof result.hostToken !== 'string' || !/^gw_room_[A-Za-z0-9_-]{43}$/.test(result.hostToken)) throw new Error('主持人控制權回應不正確。')
          store.saveSession(state.room.code, { role: 'host', token: result.hostToken })
          store.remove('create')
          return state
        } catch (error) {
          if (error instanceof RoomApiError && (
            (pending.mode === 'competition' && error.code === 'INVALID_INPUT' && error.status === 400) ||
            ['INVALID_CATEGORIES', 'INVALID_GROUPS', 'INSUFFICIENT_QUESTIONS', 'ROOM_LIMIT'].includes(error.code)
          )) store.remove('create')
          throw error
        }
      }).finally(() => { creation = undefined })
      return creation
    },
    join(input: JoinRoomInput | { roomCode: string; display: true }) {
      return locked(async () => {
        const display = 'display' in input
        const normalized = { roomCode: input.roomCode.trim().toUpperCase(), nickname: display ? '公共螢幕' : input.nickname.trim().normalize('NFC') }
        const error = validateJoinRoom(normalized)
        if (error) throw new Error(error)
        const existingSession = store.getSession(normalized.roomCode)
        if (existingSession) {
          if (display && existingSession.role === 'host') throw new Error('請改用另一台裝置作為公共螢幕。')
          try {
            const state = await loadState(normalized.roomCode)
            if (display && !state.competition) throw new Error('此房間請改用暱稱加入。')
            return state
          }
          catch (cause) { if (cause instanceof RoomApiError && cause.status === 401) store.clearSession(normalized.roomCode); throw cause }
        }
        const pendingKey = `${display ? 'display' : 'join'}:${normalized.roomCode}`
        const existing = store.read(pendingKey) as { joinKey: string; nickname: string } | undefined
        const pending = existing ?? { joinKey: randomRequestKey(), nickname: normalized.nickname }
        if (!pending || !/^[A-Za-z0-9_-]{43}$/.test(pending.joinKey) || typeof pending.nickname !== 'string') throw new Error('加入房間的重試資料已損壞。')
        store.write(pendingKey, pending)
        try {
          const result = await api('join-room', { roomCode: normalized.roomCode, ...(display ? { display: true } : { nickname: pending.nickname }), joinKey: pending.joinKey })
          const state = parseLobby(result)
          if ((display && !state.competition) || state.viewer.role !== 'player' || typeof result.playerSession !== 'string' || !/^gw_player_[A-Za-z0-9_-]{43}$/.test(result.playerSession)) throw new Error('玩家 Session 回應不正確。')
          store.saveSession(state.room.code, { role: 'player', token: result.playerSession })
          store.remove(pendingKey)
          return state
        } catch (cause) {
          if (cause instanceof RoomApiError && cause.code !== 'IDEMPOTENCY_CONFLICT' && [400, 404, 409, 410].includes(cause.status)) store.remove(pendingKey)
          throw cause
        }
      })
    },
    close(code: string, matchId?: string) {
      return locked(async () => {
        const session = store.getSession(code)
        if (!session || session.role !== 'host') throw new RoomApiError('FORBIDDEN', 403, '只有主持人可以關閉房間。')
        return parseLobby(await api('close-room', { roomCode: code, ...(matchId ? { matchId } : {}) }, credentials(session)))
      })
    },
    leave(code: string) {
      return locked(async () => {
        const session = store.getSession(code)
        if (!session || session.role !== 'player') throw new Error('沒有可離開的玩家 Session。')
        try { await api('leave-room', { roomCode: code }, credentials(session)) }
        catch (cause) { if (!(cause instanceof RoomApiError) || ![401, 410].includes(cause.status)) throw cause }
        store.clearSession(code)
      })
    },
    revokeHost() {
      return locked(async () => {
        const host = hostIdentity()
        if (host) {
          try { await api('host-session', { mode: 'revoke', confirm: true }, { 'x-host-credential': host.credential }) }
          catch (cause) { if (!(cause instanceof RoomApiError) || cause.status !== 401) throw cause }
        }
        for (const code of store.codes()) if (store.getSession(code)?.role === 'host') store.clearSession(code)
        store.remove('host'); store.remove('host-bootstrap'); store.remove('create')
      })
    },
    forgetRoom(code: string) { return locked(async () => { store.clearSession(code) }) },
  }
}

export const roomService = createRoomService()
