import type { LobbyState } from '../types/game'
import './competition.css'

const palettes = [
  ['#83bdff', '#ffad65'], ['#c2a1ff', '#ffe34d'],
  ['#78e6b1', '#ff9ac1'], ['#ff8881', '#83bdff'],
]

interface Props {
  match: NonNullable<LobbyState['competition']>
  editable: boolean
  busy: boolean
  save: (names: string[]) => void
}

export function CompetitionTeams({ match, editable, busy, save }: Props) {
  return <>
    <div className="team-pair">
      {match.teamNames.map((name, i) => (
        <div key={i} style={{ background: palettes[match.palette][i] }}>
          <span>TEAM {i === 0 ? 'A' : 'B'}</span>
          <strong>{name}</strong>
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
