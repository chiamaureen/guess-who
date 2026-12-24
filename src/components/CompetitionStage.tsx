import { MatchResults } from './MatchResults'
import { useEffect, useState, useRef } from 'react'
import { useAnswerClock } from '../hooks/useAnswerClock'
import { RoomApiError } from '../lib/room-api'
import { roomService } from '../services/rooms'
import type { CompetitionQuestion, LobbyState, Verdict } from '../types/game'
import { CompetitionTeams, palettes } from './CompetitionTeams'

function PublicPhoto({ code, id, painted }: { code: string; id: string; painted: (receipt: string) => void }) {
  const element = useRef<HTMLImageElement>(null)
  const [ready, setReady] = useState<{ url: string; topic: string; receipt: string }>()
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    let disposed = false
    let url = ''
    async function load() {
      try {
        const { topic, image, receipt } = await roomService.competitionPhoto(code, id)
        if (disposed) return
        url = URL.createObjectURL(image)
        const photo = new Image()
        photo.src = url
        await photo.decode()
        if (!disposed) setReady({ url, topic, receipt })
      } catch (error) {
        if (disposed) return
        if (error instanceof RoomApiError && error.status === 429) {
          timer = window.setTimeout(load, error.retryAfter * 1000 + 250)
        } else setFailed(true)
      }
    }
    let timer = window.setTimeout(load, 0)
    return () => {
      disposed = true
      window.clearTimeout(timer)
      if (url) URL.revokeObjectURL(url)
    }
  }, [code, id, attempt])
  useEffect(() => {
    const image = element.current
    if (!ready || !image) return
    let active = true
    let visible = false
    let frame = 0
    const check = () => {
      cancelAnimationFrame(frame)
      if (!visible || document.visibilityState !== 'visible') return
      // Wait through a paint of the decoded, mounted image.
      frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(() => {
          if (active && visible && document.visibilityState === 'visible' && image.naturalWidth) painted(ready.receipt)
        })
      })
    }
    const observer = new IntersectionObserver(([entry]) => {
      visible = entry.intersectionRatio > 0
      check()
    }, { threshold: [0, 0.01] })
    void image.decode().then(() => {
      if (active) observer.observe(image)
    }).catch(() => { if (active) { setReady(undefined); setFailed(true) } })
    document.addEventListener('visibilitychange', check)
    return () => {
      active = false
      observer.disconnect()
      cancelAnimationFrame(frame)
      document.removeEventListener('visibilitychange', check)
    }
  }, [ready, painted])
  if (failed) return <button className="button button-outline" onClick={() => {
    setFailed(false)
    setAttempt(n => n + 1)
  }}>重試載入照片</button>
  if (!ready) return <p role="status">正在載入照片…</p>
  return <figure><h2>{ready.topic}</h2><img ref={element} src={ready.url} alt="本題照片" /></figure>
}

export function CompetitionStage({ code, match, question, host, busy, judge, advance, startSudden }: {
  code: string
  match: NonNullable<LobbyState['competition']>
  question: CompetitionQuestion
  host: boolean
  busy: boolean
  startSudden: () => void
  advance: (revision: number) => void
  judge: (verdict: Verdict, revision?: number) => void
}) {
  const { painted, seconds, error } = useAnswerClock(code, match.matchId, question)
  const { verdict, revision, locked } = question
  const [editing, setEditing] = useState<number>()
  const correcting = !!verdict && !locked && editing === revision
  const final = question.round === 3 && question.number === 5
  const label = (slot: 'A' | 'B') => slot + ' · ' + match.teamNames[slot === 'A' ? 0 : 1] + '答對'
  const sudden = match.suddenState
  if (match.summary) return <MatchResults match={match} summary={match.summary} />
  if (sudden && sudden !== 'playing') {
    return <section className="competition-stage" aria-label="驟死賽">
      <h1>{sudden === 'ready' ? '正規賽平手，請兩隊各派一位王牌'
        : sudden === 'draw' ? '題庫已用完，雙方平手'
        : match.teamNames[sudden === 'A' ? 0 : 1] + '贏得驟死賽'}</h1>
      <CompetitionTeams match={match} editable={false} busy={false} save={() => {}} scores={question.scores} />
      {sudden === 'ready' && <>
        <p>每題 10 秒，先答對的隊伍獲勝。</p>
        {host && <button type="button" className="button button-primary button-static"
          disabled={busy} onClick={startSudden}>王牌就位，開始驟死賽</button>}
      </>}
    </section>
  }
  return <section className="competition-stage" aria-label="當前題目">
    <div className="question-heading">
      <h1>{question.round === 0 ? `驟死賽 ／ 第 ${question.number} 題` : `第 ${question.round} 回合 ／ 第 ${question.number} 題，共 5 題`}</h1>
      <div className="answer-clock">
        {verdict ? <span role="status">{verdict === 'none' ? '無人答對，雙方不加分' : label(verdict) + '，獲得 1 分'}</span>
          : seconds === null ? <span>等待公共螢幕就緒</span> : seconds === 0
          ? <span role="status">時間到，等待主持人判定</span>
          : <span role="timer">剩餘 {seconds} 秒</span>}
        {error && <p role="alert">無法確認出題時間，請重新整理。</p>}
      </div>
    </div>
    <CompetitionTeams match={match} editable={false} busy={false} save={() => {}} scores={question.scores} />
    {(host || verdict) && <p className="competition-answer">正確答案：{question.answer}</p>}
    {final && locked && <p role="status">正規賽已結束，比分已鎖定</p>}
    {host && verdict && !locked && !correcting && revision !== undefined &&
      <button type="button" className="button button-primary button-static" disabled={busy}
        onClick={() => advance(revision)}>
        {question.round === 0 ? (verdict === 'none' ? '驟死賽下一題' : '確認勝隊並結束驟死賽')
          : final ? '確認正規賽結果並鎖定比分' : question.number === 5 ? '進入下一回合選題' : '下一題'}
      </button>}
    {host && verdict && !locked && <button type="button" className="button button-outline button-static"
      disabled={busy} onClick={() => setEditing(correcting ? undefined : revision)}>
      {correcting ? '取消更正' : '重新判定'}
    </button>}
    {host && (!verdict || correcting) && <div className="verdict-controls" role="group" aria-label={correcting ? '更正判定' : '判定並揭曉'}>
      {(['A','B'] as const).map((slot, i) => <button key={slot} type="button" disabled={busy || verdict === slot}
        style={{ background: palettes[match.palette][i] }} onClick={() => judge(slot, revision)}>{label(slot)}</button>)}
      <button type="button" disabled={busy || verdict === 'none'} onClick={() => judge('none', revision)}>無人答對</button>
    </div>}
    {!host && <PublicPhoto code={code} id={question.id} painted={painted} />}
  </section>
}
