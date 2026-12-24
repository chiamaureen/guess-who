export interface Category {
  id: string
  name: string
  slug: string
}

export interface QuestionGroup extends Category {
  categoryId: string
  available: number
  selectable: boolean
  reason: string
}

export type TeamSlot = 'A' | 'B'
export interface TopicSelection {
  starter: TeamSlot
  systemTopicId: string | null
  round: number
  turn: TeamSlot | null
  options: { id: string; name: string; pickedBy: TeamSlot | null; reason: string }[]
}

export type Verdict = TeamSlot | 'none'

export interface CompetitionQuestion {
  verdict?: Verdict
  revision?: number
  locked?: boolean
  deadline?: number
  serverNow?: number
  id: string
  round: number
  number: number
  scores: [number, number]
  answer?: string
}

export type RoundScore = [teamA: number, teamB: number, unanswered: number]
export interface MatchSummary {
  winner: TeamSlot | 'draw'
  totals: [number, number]
  rounds: RoundScore[]
  extra: RoundScore | null
}

export interface LobbyState {
  competition?: { summary?: MatchSummary; suddenState?: 'ready' | 'playing' | 'draw' | TeamSlot; question?: CompetitionQuestion; selection?: TopicSelection; teamNames: string[]; palette: number; paired: boolean; matchId: string; matchNumber: number }
  room: { id: string; code: string; status: 'waiting' | 'playing' | 'finished'; currentQuestion: number; totalQuestions: 15; expiresAt: string }
  categories: Category[]
  players: { id: string; nickname: string; joinedAt: string }[]
  viewer: { role: 'host' | 'player'; id: string }
}

export type RoomSession = { role: 'host' | 'player'; token: string }

export interface JoinRoomInput {
  roomCode: string
  nickname: string
}

export const QUESTIONS_PER_GAME = 15

export interface CompetitionCapacity {
  total: number
  canStart: boolean
  reason: string
  groups: { name: string; available: number; eligibility: 'disabled' | 'empty' | 'random' | 'team' }[]
}
