import type { LobbyState, MatchSummary } from '../types/game'
import { palettes } from './CompetitionTeams'

export function MatchResults({ match, summary }: {
  match: NonNullable<LobbyState['competition']>
  summary: MatchSummary
}) {
  const { winner, totals, rounds, extra } = summary
  const rows = extra ? [...rounds, extra] : rounds
  const missed = rows.reduce((count, row) => count + row[2], 0)
  const title = winner === 'draw' ? '題庫已用完，雙方平手'
    : match.teamNames[winner === 'A' ? 0 : 1] + (extra ? '贏得驟死賽' : '贏得正規賽')
  return <section className="match-results" aria-label="比賽結算">
    <p className="form-kicker">第 {match.matchNumber} 場 · 比賽結算</p>
    <h1>{title}</h1>
    <div className="team-pair">
      {match.teamNames.map((name, i) => <div key={i} style={{ background: palettes[match.palette][i] }}>
        <span>{i === 0 ? 'A' : 'B'} · {name}</span>
        <strong>{totals[i]} 分</strong>
      </div>)}
    </div>
    <table>
      <caption>各回合戰績</caption>
      <thead><tr><th scope="col">回合</th><th scope="col">A 隊</th><th scope="col">B 隊</th><th scope="col">無人答對</th></tr></thead>
      <tbody>{rows.map(([a,b,none], i) => <tr key={i}>
        <th scope="row">{i === 3 ? '驟死賽' : `第 ${i + 1} 回合`}</th>
        <td>{a}</td><td>{b}</td><td>{none}</td>
      </tr>)}</tbody>
      <tfoot><tr><th scope="row">合計</th><td>{totals[0]}</td><td>{totals[1]}</td><td>{missed}</td></tr></tfoot>
    </table>
    {extra && extra.every(n => n === 0) && <p>沒有可用人物，未進行驟死賽。</p>}
  </section>
}
