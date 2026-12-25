import { useEffect, useState } from 'react'
import { adminRequest, type Item, type Bank } from '../services/questionAdmin'

interface Props {
  rows: Item[]
  groups: Bank['groups']
  query: string
  setQuery: (value: string) => void
  open: (row: Item) => void
  submit: (items: Item[], approve: boolean, note: string) => void
}

function ReviewCard({ row, group, onReady }: { row: Item; group: string; onReady: () => void }) {
  const [photo, setPhoto] = useState('')
  const [error, setError] = useState(false)
  useEffect(() => {
    let active = true
    adminRequest<string>('photo', { id: row.id, revision: row.revision })
      .then((value) => {
        if (active) setPhoto(value)
      })
      .catch(() => {
        if (active) setError(true)
      })
    return () => {
      active = false
    }
  }, [row.id, row.revision])
  const d = row.details
  return (
    <article className="review-card">
      <section>
        {error ? (
          <p role="alert">圖片無法載入，請取消並重新整理。</p>
        ) : photo ? (
          <img
            alt={d.name}
            src={'data:image/webp;base64,' + photo}
            onLoad={onReady}
            onError={() => setError(true)}
          />
        ) : (
          <p>讀取圖片中…</p>
        )}
      </section>
      <section>
        <h2>
          {d.name} {d.english}
        </h2>
        <p>
          {group} ·{' '}
          {d.qid ? <a href={'https://www.wikidata.org/wiki/' + d.qid} target="_blank" rel="noreferrer">
            {d.qid} ↗
          </a> : '未提供 QID'}
        </p>
        <p>作者　{d.author}</p>
        <a href={d.source} target="_blank" rel="noreferrer">
          來源頁面 ↗
        </a>
        {' · '}
        <a href={d.url} target="_blank" rel="noreferrer">
          原始圖片 ↗
        </a>
      </section>
    </article>
  )
}

export function PendingReviews({ rows, groups, query, setQuery, open, submit }: Props) {
  const [ids, setIds] = useState<string[]>([])
  const [loaded, setLoaded] = useState(new Set<string>())
  const [mode, setMode] = useState<'approve' | 'reject' | null>(null)
  const selected = rows.filter((row) => ids.includes(row.id))
  const group = (row: Item) => groups.find((g) => g.id === row.details.group)?.name ?? '分組未啟用'
  const approve = mode === 'approve'
  const blocked = !selected.length || selected.length > 50
  const waitingForImages = approve && selected.some((row) => !loaded.has(row.id))
  if (mode)
    return (
      <form
        onSubmit={(e) => {
          e.preventDefault()
          const data = new FormData(e.currentTarget)
          if (blocked || waitingForImages) return
          submit(selected, approve, String(data.get('note') ?? ''))
        }}
      >
        <button type="button" onClick={() => setMode(null)}>
          ← 取消並返回列表
        </button>
        <h2 className="mt-5">
          {approve ? '批次審核通過' : '批次拒絕'} · {selected.length} 筆
        </h2>
        {approve ? (
          <>
            <p>按下「確認通過」即核准本批人物、圖片與使用權利。</p>
            {selected.map((row) => (
              <ReviewCard
                key={row.id}
                row={row}
                group={group(row)}
                onReady={() => setLoaded((current) => new Set(current).add(row.id))}
              />
            ))}
          </>
        ) : (
          <>
            <p>以下題目將退回「草稿與退回」，可修改後重新送審。</p>
            <ul>
              {selected.map((row) => (
                <li key={row.id}>
                  {row.details.name} · {group(row)} · {row.details.qid || '未提供 QID'}
                </li>
              ))}
            </ul>
          </>
        )}
        <label>
          {approve ? '共用審核備註' : '共用拒絕原因'}（選填）
          <textarea name="note" maxLength={500} />
        </label>
        <button type="button" onClick={() => setMode(null)}>
          取消
        </button>{' '}
        <button className="primary" disabled={blocked || waitingForImages}>
          {approve ? '確認通過' : '確認拒絕'} {selected.length} 筆
        </button>
      </form>
    )
  return (
    <>
      <input
        type="search"
        aria-label="搜尋人物"
        placeholder="搜尋人物名稱"
        value={query}
        onChange={(e) => {
          setQuery(e.target.value)
          setIds([])
        }}
      />
      <div className="catalog-tools">
        <span aria-live="polite">
          共 {rows.length} 筆 · 已選 {selected.length} 筆
        </span>
        <button
          disabled={blocked}
          className="primary"
          onClick={() => {
            setLoaded(new Set())
            setMode('approve')
          }}
        >
          批次審核通過
        </button>
        <button disabled={blocked} onClick={() => setMode('reject')}>
          批次拒絕
        </button>
      </div>
      {selected.length > 50 && <p>每批最多 50 位，請縮小選取範圍。</p>}
      <div className="catalog-scroll">
        <table aria-label="待審核題目">
          <thead>
            <tr>
              <th>
                <input
                  type="checkbox"
                  aria-label="全選待審核結果"
                  disabled={!rows.length}
                  checked={!!rows.length && selected.length === rows.length}
                  ref={(el) => {
                    if (el) el.indeterminate = !!selected.length && selected.length < rows.length
                  }}
                  onChange={(e) => setIds(e.target.checked ? rows.map((r) => r.id) : [])}
                />
              </th>
              <th>人物名稱</th>
              <th>分組</th>
              <th>Wikidata QID</th>
              <th>作者</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.id} aria-selected={ids.includes(row.id)}>
                <td>
                  <input
                    type="checkbox"
                    checked={ids.includes(row.id)}
                    aria-label={'選取 ' + row.details.name}
                    onChange={(e) =>
                      setIds(e.target.checked ? [...ids, row.id] : ids.filter((id) => id !== row.id))
                    }
                  />
                </td>
                <th scope="row">{row.details.name}</th>
                <td>{group(row)}</td>
                <td>{row.details.qid || '未提供 QID'}</td>
                <td>{row.details.author}</td>
                <td>
                  <button id={'view-' + row.id} onClick={() => open(row)}>
                    查看
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {!rows.length && <p>目前沒有符合的題目。</p>}
    </>
  )
}
