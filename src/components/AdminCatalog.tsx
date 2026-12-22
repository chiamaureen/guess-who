import { useRef, useState } from 'react'
import type { Bank, CatalogRow, Item } from '../services/questionAdmin'

export const emptyFilters = { category: '', status: '', newestFirst: true }
type Props = {
  bank: Bank
  query: string
  setQuery: (value: string) => void
  filters: typeof emptyFilters
  setFilters: (filters: typeof emptyFilters) => void
  open: (item: Item) => void
  update: (rows: CatalogRow[], enable: boolean) => void
}
const date = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Taipei',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
})

export function AdminCatalog({ bank, query, setQuery, filters, setFilters, open, update }: Props) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [preview, setPreview] = useState<CatalogRow>()
  const [selected, setSelected] = useState<string[]>([])
  const [confirm, setConfirm] = useState<boolean | null>(null)
  if (!bank.catalog) return <p role="alert">正式題庫需要新版管理服務，請先更新資料庫。</p>
  const categories = Array.from(new Set(bank.catalog.flatMap((p) => p.categories))).sort()
  const { category, status, newestFirst } = filters
  const visible = bank.catalog
    .filter((p) =>
      p.name.toLowerCase().includes(query.trim().toLowerCase()) &&
      (!category || p.categories.includes(category)) &&
      (!status || p.active === (status === 'enabled')),
    )
    .sort((a, b) => (Date.parse(a.created) - Date.parse(b.created)) * (newestFirst ? -1 : 1))
  const available = visible.filter((p) => p.active || p.canEnable)
  const chosen = available.filter((p) => selected.includes(p.id))
  const enable = chosen.filter((p) => !p.active)
  const disable = chosen.filter((p) => p.active)
  const targets = confirm ? enable : disable
  function clear() {
    setSelected([])
    setConfirm(null)
  }
  function filter(value: Partial<typeof emptyFilters>) {
    clear()
    setFilters({ ...filters, ...value })
  }
  return (
    <>
      <div className="catalog-filters">
        <label>
          搜尋人物
          <input
            type="search"
            placeholder="人物名稱"
            value={query}
            onChange={(e) => {
              clear()
              setQuery(e.target.value)
            }}
          />
        </label>
        <label>
          分類
          <select value={category} onChange={(e) => filter({ category: e.target.value })}>
            <option value="">全部分類</option>
            {categories.map((c) => (
              <option key={c}>{c}</option>
            ))}
          </select>
        </label>
        <label>
          狀態
          <select value={status} onChange={(e) => filter({ status: e.target.value })}>
            <option value="">全部狀態</option>
            <option value="enabled">啟用</option>
            <option value="disabled">停用</option>
          </select>
        </label>
        <button
          onClick={() => {
            filter({ ...emptyFilters, newestFirst })
            setQuery('')
          }}
        >
          清除篩選
        </button>
      </div>
      <div className="catalog-tools">
        <span aria-live="polite">
          共 {visible.length} 筆 · 已選 {chosen.length} 筆
        </span>
        <button
          className="primary"
          disabled={!enable.length || enable.length > 500}
          onClick={() => setConfirm(true)}
        >
          批次啟用（{enable.length}）
        </button>
        <button disabled={!disable.length || disable.length > 500} onClick={() => setConfirm(false)}>
          批次停用（{disable.length}）
        </button>
      </div>
      {(enable.length > 500 || disable.length > 500) && <p>每次最多可變更 500 筆，請縮小篩選範圍。</p>}
      {confirm !== null && (
        <article key={String(confirm)}>
          <form
            onSubmit={(e) => {
              e.preventDefault()
              update(targets, confirm)
              clear()
            }}
          >
            <b>
              確認{confirm ? '啟用' : '停用'}以下 {targets.length} 位人物？
            </b>
            <p>{targets.map((p) => p.name).join('、')}</p>
            {confirm && (
              <label>
                <input type="checkbox" required /> 已逐一複核人物、分類、圖片、來源、授權及署名條件
              </label>
            )}
            <button type="button" onClick={() => setConfirm(null)}>
              取消
            </button>{' '}
            <button className="primary">確認{confirm ? '啟用' : '停用'}</button>
          </form>
        </article>
      )}
      <div className="catalog-scroll">
        <table aria-label="正式題庫">
          <thead>
            <tr>
              <th>
                <input
                  type="checkbox"
                  aria-label="全選篩選結果"
                  disabled={!available.length}
                  checked={available.length > 0 && chosen.length === available.length}
                  ref={(el) => {
                    if (el) el.indeterminate = chosen.length > 0 && chosen.length < available.length
                  }}
                  onChange={(e) => {
                    setConfirm(null)
                    setSelected(e.target.checked ? available.map((p) => p.id) : [])
                  }}
                />
              </th>
              <th>人物名稱</th>
              <th>分類</th>
              <th>狀態</th>
              <th scope="col" aria-sort={newestFirst ? 'descending' : 'ascending'}>
                <button
                  type="button"
                  className="catalog-sort"
                  title={newestFirst ? '改為最舊優先' : '改為最新優先'}
                  onClick={() => setFilters({ ...filters, newestFirst: !newestFirst })}
                >
                  新增時間（台灣）<span aria-hidden="true">{newestFirst ? '↓' : '↑'}</span>
                </button>
              </th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            {visible.map((p) => {
              const item = bank.items.find((i) => i.id === p.submission)
              return (
                <tr key={p.id} aria-selected={selected.includes(p.id)}>
                  <td>
                    <input
                      type="checkbox"
                      aria-label={'選取 ' + p.name}
                      disabled={!p.active && !p.canEnable}
                      checked={selected.includes(p.id)}
                      onChange={(e) => {
                        setConfirm(null)
                        setSelected(
                          e.target.checked ? [...selected, p.id] : selected.filter((id) => id !== p.id),
                        )
                      }}
                    />
                  </td>
                  <th scope="row">{p.name}</th>
                  <td>{p.categories.join('、') || '未分類'}</td>
                  <td>
                    <span className="catalog-state" data-active={p.active}>
                      {p.active ? '啟用' : '停用'}
                    </span>
                  </td>
                  <td>
                    <time dateTime={p.created}>{date.format(new Date(p.created))}</time>
                  </td>
                  <td>
                    <button
                      type="button"
                      id={'view-' + (item?.id ?? p.id)}
                      onClick={() => {
                        if (item) return open(item)
                        setPreview(p)
                        dialog.current?.showModal()
                      }}
                    >
                      查看
                    </button>
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
      <dialog className="catalog-preview" ref={dialog} aria-labelledby="catalog-person">
        <h2 id="catalog-person">{preview?.name}</h2>
        {preview && (
          <>
            <p>分類　{preview.categories.join('、') || '未分類'}</p>
            <p>狀態　{preview.active ? '啟用' : '停用'}</p>
            <p>新增時間（台灣）　{date.format(new Date(preview.created))}</p>
            {!preview.active && !preview.canEnable && <p>此人物須另行審核才能啟用。</p>}
          </>
        )}
        <form method="dialog">
          <button className="primary">返回列表</button>
        </form>
      </dialog>
      {!visible.length && <p>目前沒有符合的題目。</p>}
      {available.length < visible.length && <p>缺少核准圖片或無法確認曾核准的人物，須另行審核才能啟用。</p>}
    </>
  )
}
