import { useState } from 'react'
import { useAction } from '../hooks/useAction'
import { roomService } from '../services/rooms'
import type { CompetitionCapacity } from '../types/game'
import { Feedback } from './Feedback'

const labels = { disabled: '未開放', empty: '無可用人物', random: '僅供隨機', team: '可自選' }

export function CompetitionInventory({ code }: { code: string }) {
  const [result, setResult] = useState<CompetitionCapacity>()
  const action = useAction()
  return <section className="competition-inventory">
    <button type="button" className="button button-outline button-static" disabled={action.loading}
      onClick={() => void action.run(async () => {
        setResult(undefined)
        setResult(await roomService.competitionCapacity(code))
        return ''
      })}>
      {action.loading ? '正在檢查…' : '檢查題庫容量'}
    </button>
    <Feedback error={action.error} message="" />
    {result && <>
      <p role="status">{result.canStart ? `共 ${result.total} 位不同人物，可排出三回合。` : result.reason}</p>
      <ul>{result.groups.map(group => <li key={group.name}>
        <strong>{group.name}</strong><span>{group.available} 位 · {labels[group.eligibility]}</span>
      </li>)}</ul>
      <small>依本次檢查結果顯示。每回合兩隊各選一個主題，系統再補抽一個。</small>
    </>}
  </section>
}
