import { useState } from 'react'
import type { LobbyState, TeamSlot } from '../types/game'
import './competition.css'

export const palettes = [
  ['#83bdff', '#ffad65'], ['#c2a1ff', '#ffe34d'],
  ['#78e6b1', '#ff9ac1'], ['#ff8881', '#83bdff'],
]

interface Props {
  match: NonNullable<LobbyState['competition']>
  editable: boolean
  scores?: [number, number]
  busy: boolean
  save: (names: string[]) => void
}

export function CompetitionTeams({ match, editable, busy, save, scores }: Props) {
  return <>
    <div className="team-pair">
      {match.teamNames.map((name, i) => (
        <div key={i} style={{ background: palettes[match.palette][i] }}>
          <span>TEAM {i === 0 ? 'A' : 'B'}</span>
          <strong>{name}</strong>{scores && <b>{scores[i]} 分</b>}
        </div>
      ))}
    </div>
    {editable && <form className="team-form" key={JSON.stringify(match.teamNames)} onSubmit={event => {
      event.preventDefault()
      const values = new FormData(event.currentTarget)
      save(['A', 'B'].map(slot => String(values.get(slot)).trim()))
    }}>
      {['A', 'B'].map((slot, index) => <label key={slot}>{slot} 隊名稱
        <input name={slot} required maxLength={20} defaultValue={match.teamNames[index]} disabled={busy} />
      </label>)}
      <button className="button button-primary button-static" disabled={busy}>儲存隊名</button>
    </form>}
  </>
}


export function TopicPicker({ match, host, busy, pick }: {
  match: Props['match']
  host: boolean
  busy: boolean
  pick: (id: string) => void
}) {
  // A restored completed round opens directly on its faces. Only a live
  // transition from picking to ready in this match/round can start a reveal.
  const [animate, setAnimate] = useState(() => !host && !!match.selection?.turn &&
    !window.matchMedia('(prefers-reduced-motion: reduce)').matches)
  const board = match.selection
  if (!board) return null
  const { round, turn, options } = board
  const index = (slot: TeamSlot) => slot === 'A' ? 0 : 1
  const color = (slot: TeamSlot) => palettes[match.palette][index(slot)]
  const label = (slot: TeamSlot) => slot + ' · ' + match.teamNames[index(slot)]
  if (!host && !turn) {
    const order: TeamSlot[] = [board.starter, board.starter === 'A' ? 'B' : 'A']
    const cards = [
      ...order.map(slot => ({
        name: options.find(o => o.pickedBy === slot)!.name,
        source: label(slot) + ' 自選', background: color(slot),
      })),
      { name: options.find(o => o.id === board.systemTopicId)!.name, source: '系統隨機', background: '#dcff40' },
    ]
    return <section className="round-reveal" aria-label="本回合主題">
      <h2>第 {round} 回合主題</h2>
      <ol>
        {cards.map((card, i) => <li key={i}>
          <div className={animate ? 'topic-flip turning' : 'topic-flip'}
            style={{ animationDelay: (i * 650 + 150) + 'ms' }}
            onAnimationEnd={() => { if (i === 2) setAnimate(false) }}>
            <div className="topic-back" aria-hidden="true">0{i + 1}</div>
            <div className="topic-face" style={{ background: card.background }}>
              <span>{card.source}</span>
              <strong>{card.name}</strong>
              <small>{i === 2 ? '1 題' : '2 題'}</small>
            </div>
          </div>
        </li>)}
      </ol>
      <p role="status">{animate ? '正在揭曉主題…' : '等待主持人出題'}</p>
    </section>
  }
  const unavailable = turn && options.every(option => option.reason)
  return <section className="topic-picker" aria-label="主題選擇">
    <div aria-live="polite">
      <p className="form-kicker">ROUND 0{round} / 03</p>
      <h2>{turn
        ? <>輪到 <span style={{ background: color(turn) }}>{label(turn)}</span> 選主題</>
        : '雙方已選定主題'}</h2>
      {turn && <p>{unavailable ? '目前題庫無法排滿剩餘回合。'
        : host ? '請替出戰隊伍選一個主題，選定後即鎖定。' : '請告訴主持人你們選的主題。'}</p>}
    </div>
    <div className="topic-grid">
      {options.map(({ id, name, pickedBy, reason }) => {
        const content = <>
          <strong>{name}</strong>
          {pickedBy && <b>{label(pickedBy)}</b>}
          <small>{reason || '可選擇'}</small>
        </>
        const style = pickedBy ? { background: color(pickedBy) } : undefined
        return host ? <button key={id} type="button" disabled={busy || !turn || !!reason}
          style={style} onClick={() => pick(id)}>{content}</button>
          : <div key={id} style={style}>{content}</div>
      })}
    </div>
  </section>
}
