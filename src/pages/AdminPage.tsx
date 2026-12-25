import { BatchWikipediaImport } from '../components/BatchWikipediaImport'
import { PendingReviews } from '../components/PendingReviews'
import { WikipediaImport } from '../components/WikipediaImport'
import { downloadPhoto, type WikiPerson } from '../services/wikipedia'
import { AdminCatalog, emptyFilters } from '../components/AdminCatalog'
import { useState } from 'react'
import { Link } from 'react-router-dom'
import { AdminPhoto } from '../components/AdminPhoto'
import {
  adminRequest,
  login,
  logout,
  states,
  type Bank,
  type Item,
  type Details,
} from '../services/questionAdmin'
import '../styles/admin.css'

const fields = {
  name: '人物名稱',
  english: '英文名稱（選填）',
  qid: 'Wikidata QID',
  source: '來源頁面',
  url: '原始圖片網址',
  author: '作者',
}
const actions: Record<string, string> = {
  bulkEnable: '批次啟用',
  bulkDisable: '批次停用',
  edit: '編輯人物資料',
  draft: '儲存草稿',
  submit: '送出審核',
  approve: '核准上架',
  reject: '退回修改',
  disable: '停用',
  restore: '重新核准',
  disableLegacy: '停用既有人物',
}
const tabs = ['總覽', '待審核', '草稿與退回', '正式題庫', '操作紀錄'] as const
type Tab = (typeof tabs)[number] | '新增人物' | '詳細資料' | '從維基百科匯入' | '批次維基百科匯入'
export default function AdminPage() {
  const [wiki, setWiki] = useState<WikiPerson>()
  const [imported, setImported] = useState<File>()
  const [bank, setBank] = useState<Bank>()
  const [tab, setTab] = useState<Tab>('總覽')
  const [item, setItem] = useState<Item>()
  const [photo, setPhoto] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [filters, setFilters] = useState(emptyFilters)
  const [query, setQuery] = useState('')
  const [originList, setOriginList] = useState<{ tab: Tab; query: string; scrollY: number }>()
  const [editingCatalog, setEditingCatalog] = useState(false)
  const [decoded, setDecoded] = useState(false)
  const initialFields: Partial<Details> = item?.details ?? {
    name: wiki?.name,
    english: wiki?.english,
    qid: wiki?.qid,
    ...(imported && wiki?.image
      ? { source: wiki.image.source, url: wiki.image.url, author: wiki.image.author }
      : {}),
  }
  const editing = !item || ['draft', 'rejected'].includes(item.state)
  const pending = bank?.items.filter((i) => i.state === 'pending') ?? []

  function navigate(next: Tab, selected?: Item, image = '') {
    setEditingCatalog(false)
    setWiki(undefined)
    setImported(undefined)
    setItem(selected)
    setPhoto(image)
    setDecoded(false)
    if (next !== '詳細資料' && tab !== '詳細資料') setFilters(emptyFilters)
    setTab(next)
    setError('')
    setNotice('')
    setQuery('')
  }
  async function run(work: () => Promise<void>) {
    setBusy(true)
    setError('')
    setNotice('')
    try {
      await work()
    } catch (e) {
      if (editingCatalog) window.scrollTo({ top: 0, behavior: 'instant' })
      setError(
        e instanceof Error && !(e instanceof TypeError)
          ? e.message
          : '連線失敗，請確認管理服務已部署並重新整理。',
      )
    } finally {
      setBusy(false)
    }
  }
  async function refresh(next: Tab = '總覽') {
    const result = await adminRequest<Bank>('list')
    setBank(result)
    navigate(next)
  }
  async function save(op: string, payload: object) {
    await adminRequest(op, payload)
    if (op !== 'edit') navigate('總覽')
    try {
      const updated = await adminRequest<Bank>('list')
      if (op === 'edit') {
        const saved = updated.items.find(row => row.id === item?.id)
        if (!saved) throw new Error()
        setItem(saved)
        setEditingCatalog(false)
        window.scrollTo({ top: 0, behavior: 'instant' })
      }
      setBank(updated)
      setNotice(actions[op] + '成功。')
    } catch {
      setBank(undefined)
      throw new Error('已寫入，清單更新失敗。請重新登入確認。')
    }
  }
  function open(row: Item) {
    void run(async () => {
      const image = await adminRequest<string>('photo', { id: row.id, revision: row.revision })
      setOriginList({ tab, query, scrollY: window.scrollY })
      navigate('詳細資料', row, image)
      window.scrollTo({ top: 0, behavior: 'instant' })
    })
  }
  function returnToList() {
    if (!originList || !item) return
    navigate(originList.tab)
    setQuery(originList.query)
    requestAnimationFrame(() => {
      document.getElementById('view-' + item.id)?.focus({ preventScroll: true })
      window.scrollTo({ top: originList.scrollY, behavior: 'instant' })
    })
  }
  const matches = (name: string) => name.toLowerCase().includes(query.trim().toLowerCase())
  const rows =
    bank?.items.filter(
      (i) =>
        matches(i.details.name) &&
        (tab === '待審核'
          ? i.state === 'pending'
          : tab === '草稿與退回'
            ? ['draft', 'rejected'].includes(i.state)
            : ['approved', 'disabled'].includes(i.state)),
    ) ?? []

  return (
    <main id="main-content" tabIndex={-1} className="qa-admin" aria-busy={busy}>
      <header>
        <Link to="/">GUESS WHO! ↗</Link>
        <span>題庫管理</span>
        {bank && (
          <button
            disabled={busy}
            onClick={() =>
              void run(async () => {
                setBank(undefined)
                navigate('總覽')
                await logout()
              })
            }
          >
            登出
          </button>
        )}
      </header>
      {error && <p role="alert">{error}</p>}
      <div role="status">{busy ? '處理中…' : notice}</div>
      <fieldset disabled={busy}>
        {!bank ? (
          <form
            className="qa-login"
            onSubmit={(e) => {
              e.preventDefault()
              const data = new FormData(e.currentTarget)
              void run(async () => {
                await login(String(data.get('email')), String(data.get('password')))
                try {
                  await refresh()
                } catch (err) {
                  await logout()
                  throw err
                }
              })
            }}
          >
            <small>01 / ADMIN</small>
            <h1>管理員登入</h1>
            <label>
              電子信箱
              <input type="email" name="email" autoComplete="username" required />
            </label>
            <label>
              密碼
              <input type="password" name="password" autoComplete="current-password" required />
            </label>
            <button className="primary">登入後台 →</button>
            <Link to="/">← 回到遊戲</Link>
          </form>
        ) : (
          <>
            <nav>
              {tabs.map((t) => (
                <button key={t} aria-pressed={tab === t} onClick={() => navigate(t)}>
                  {t}
                  {t === '待審核' ? ' ' + pending.length : ''}
                </button>
              ))}
              <button onClick={() => void run(() => refresh())}>重新整理</button>
              <button aria-pressed={tab === '從維基百科匯入'} onClick={() => navigate('從維基百科匯入')}>
                從維基百科匯入
              </button>
              <button aria-pressed={tab === '批次維基百科匯入'} onClick={() => navigate('批次維基百科匯入')}>
                批次維基百科匯入
              </button>
              <button className="primary" onClick={() => navigate('新增人物')}>
                ＋ 新增人物
              </button>
            </nav>
            {item && originList && (
              <button type="button" className="mt-5" onClick={returnToList}>
                ← 返回列表
              </button>
            )}
            <h1>{item?.details.name ?? tab}</h1>
            {tab === '總覽' ? (
              <>
                <p>各分組可用人數 · 每場至少 15 位，實際可用人數會扣除主持人已用過的人物。</p>
                <section className="qa-grid">
                  {bank.groups.map((g) => (
                    <article key={g.id}>
                      <small>{g.category}</small>
                      <h2>{g.name}</h2>
                      <strong>{g.count}</strong> / 15 <progress value={g.count} max={15} />
                      <p>{g.count >= 15 ? '已達開場門檻' : '還差 ' + (15 - g.count) + ' 位'}</p>
                    </article>
                  ))}
                </section>
              </>
            ) : tab === '操作紀錄' ? (
              <>
                <p>最近 100 筆異動</p>
                {bank.events.map((e) => (
                  <article key={e.id}>
                    <b>
                      {actions[e.action]} ·{' '}
                      {bank.items.find((i) => i.id === e.target)?.details.name ??
                        bank.catalog?.find((p) => p.id === e.target)?.name ??
                        e.target}
                    </b>
                    <p>{e.note}</p>
                    <small>
                      {new Date(e.happened).toLocaleString()} · 管理員 {e.actor}
                    </small>
                  </article>
                ))}
              </>
            ) : tab === '批次維基百科匯入' ? (
              <BatchWikipediaImport bank={bank} onBank={setBank} run={run} />
            ) : tab === '從維基百科匯入' && !wiki ? (
              <WikipediaImport onImport={setWiki} />
            ) : tab === '新增人物' || tab === '詳細資料' || wiki ? (
              <form
                key={item?.id ?? wiki?.qid ?? 'new'}
                onSubmit={(e) => {
                  e.preventDefault()
                  const data = new FormData(e.currentTarget)
                  const op = (e.nativeEvent as SubmitEvent).submitter?.getAttribute('value')
                  if (!op) return
                  const ref = item ? { id: item.id, revision: item.revision } : {}
                  const reviewed = op === 'approve' || op === 'restore'
                  if ((reviewed || op === 'edit') && !decoded) {
                    setError('圖片尚未載入或無法讀取，請確認後再核准。')
                    return
                  }
                  const details = Object.fromEntries(
                    Array.from(data.entries(), ([key, value]) => [key, String(value).trim()]),
                  )
                  if (editingCatalog && op === 'edit') {
                    void run(() => save(op, { ...ref, details }))
                    return
                  }
                  void run(() =>
                    save(
                      op,
                      editing ? { ...ref, details, photo } : { ...ref, note: data.get('note'), reviewed },
                    ),
                  )
                }}
              >
                {wiki && (
                  <div className="wiki-info">
                    <a href={wiki.article} target="_blank" rel="noreferrer">
                      {wiki.name} ↗
                    </a>
                    {' · '}
                    <a href={'https://www.wikidata.org/wiki/' + wiki.qid} target="_blank" rel="noreferrer">
                      {wiki.qid} ↗
                    </a>{' '}
                    <button type="button" onClick={() => navigate('從維基百科匯入')}>
                      更換條目
                    </button>
                    {wiki.warning && <p>{wiki.warning}</p>}
                    <p>請核對人物、分組與圖片權利。取用圖片不會自動核准題目。</p>
                    {wiki.image ? (
                      <>
                        <p>
                          <a href={wiki.image.source} target="_blank" rel="noreferrer">
                            查看維基共享資源原檔頁 ↗
                          </a>{' '}
                          · {wiki.image.author || '作者待確認'} · {wiki.image.license || '授權待確認'}
                        </p>
                        {!/^(public domain|cc0(?: 1\.0)?)$/i.test(wiki.image.license) && (
                          <p className="wiki-warning">
                            這張圖未標示為公有領域或
                            CC0，不符合目前的核准條件。請核對原檔頁，或自行上傳符合條件的圖片。
                          </p>
                        )}
                        <button
                          type="button"
                          aria-pressed={!!imported}
                          onClick={() => {
                            const image = wiki.image
                            if (!image || imported) return
                            void run(async () => {
                              const file = await downloadPhoto(image)
                              setPhoto('')
                              setImported(file)
                            })
                          }}
                        >
                          使用維基百科圖片
                        </button>{' '}
                        <button
                          type="button"
                          aria-pressed={!imported}
                          onClick={() => {
                            if (imported) {
                              setPhoto('')
                              setImported(undefined)
                              setError('')
                            }
                          }}
                        >
                          自行上傳
                        </button>
                      </>
                    ) : (
                      <p>條目沒有可用的共享資源主圖，請自行上傳。</p>
                    )}
                    {!imported && <p>自行上傳時，請填寫該圖片的來源頁面、原始圖片網址和作者。</p>}
                  </div>
                )}
                {item?.reason && <p>原因 · {item.reason}</p>}
                <div className="qa-editor">
                  <section>
                    {photo ? (
                      <img
                        alt="題目最終裁切預覽"
                        src={'data:image/webp;base64,' + photo}
                        onLoad={() => setDecoded(true)}
                        onError={() => {
                          setDecoded(false)
                          setError('圖片無法解碼')
                        }}
                      />
                    ) : (
                      <div className="qa-placeholder">圖片預覽</div>
                    )}
                    {editing && (
                      <AdminPhoto
                        key={imported ? 'wiki' : 'upload'}
                        imported={imported}
                        onChange={setPhoto}
                      />
                    )}
                  </section>
                  <section>
                    {editing || editingCatalog ? (
                      <>
                        <label>
                          分組
                          <select name="group" defaultValue={item?.details.group ?? ''} required>
                            <option value="">請選擇</option>
                            {bank.groups.map((g) => (
                              <option key={g.id} value={g.id}>
                                {g.category} / {g.name}
                              </option>
                            ))}
                          </select>
                        </label>
                        {Object.entries(fields).map(([key, label]) => (
                          <label
                            key={key + (imported && ['author', 'source', 'url'].includes(key) ? '-wiki' : '')}
                          >
                            {label}{key === 'qid' && !wiki ? '（選填）' : ''}
                            <input
                              name={key}
                              maxLength={1024}
                              required={key !== 'english' && (key !== 'qid' || !!wiki)}
                              defaultValue={initialFields[key as keyof Details] ?? ''}
                              type={['source', 'url'].includes(key) ? 'url' : 'text'}
                              pattern={key === 'qid' ? 'Q[1-9][0-9]*' : undefined}
                            />
                          </label>
                        ))}
                        {editingCatalog ? (
                          <>
                            <p>只修改這位人物的資料，保留原圖、出題歷史與啟用狀態。</p>
                            <button className="primary" value="edit" disabled={!decoded}>儲存變更</button>{' '}
                            <button type="button" onClick={() => {
                              setEditingCatalog(false)
                              setError('')
                            }}>取消編輯</button>
                          </>
                        ) : (
                          <>
                            <p>草稿需填妥必填欄位並附圖。送審後須退回才能修改。</p>
                            <button value="draft" disabled={!photo}>
                              儲存草稿
                            </button>{' '}
                            <button className="primary" value="submit" disabled={!photo}>
                              送出審核
                            </button>
                          </>
                        )}
                      </>
                    ) : (
                      item && (
                        <>
                          <p>
                            {item.state === 'approved'
                              ? '啟用'
                              : item.state === 'disabled'
                                ? '停用'
                                : states[item.state]}{' '}
                            · {bank.groups.find((g) => g.id === item.details.group)?.name}
                          </p>
                          {Object.entries(fields).map(([key, label]) => {
                            const value = item.details[key as keyof Details]
                            return value ? (
                              <p key={key}>
                                <b>{label}</b>
                                <br />
                                {value.startsWith('https://') ? (
                                  <a href={value} target="_blank" rel="noreferrer">
                                    {value} ↗
                                  </a>
                                ) : (
                                  value
                                )}
                              </p>
                            ) : null
                          })}
                          {(item.state === 'approved' || item.state === 'disabled') && (
                            <button type="button" onClick={() => {
                              setError('')
                              setNotice('')
                              setEditingCatalog(true)
                            }}>編輯資料</button>
                          )}
                          {item.state !== 'approved' && (
                            <p>按下核准即確認已核對人物、分組、圖片及使用權利。</p>
                          )}
                          <label>
                            審核備註或原因（選填）
                            <textarea name="note" maxLength={500} />
                          </label>
                          {item.state === 'pending' && <button value="reject">退回修改</button>}{' '}
                          {item.state === 'approved' ? (
                            <button value="disable">停用此人物</button>
                          ) : (
                            <button
                              className="primary"
                              disabled={!decoded}
                              value={item.state === 'disabled' ? 'restore' : 'approve'}
                            >
                              {item.state === 'disabled' ? '重新核准' : '核准上架'}
                            </button>
                          )}
                        </>
                      )
                    )}
                  </section>
                </div>
              </form>
            ) : tab === '待審核' ? (
              <PendingReviews
                key={pending.map((i) => i.id + ':' + i.revision).join(',')}
                rows={rows}
                groups={bank.groups}
                query={query}
                setQuery={setQuery}
                open={open}
                submit={(items, approve, note) =>
                  void run(async () => {
                    await adminRequest(approve ? 'bulkApprove' : 'bulkReject', {
                      rows: items.map(({ id, revision }) => ({ id, revision, reviewed: approve })),
                      note,
                    })
                    try {
                      await refresh('待審核')
                      setNotice('已' + (approve ? '通過' : '退回') + ' ' + items.length + ' 筆題目。')
                    } catch {
                      setBank(undefined)
                      throw new Error('審核結果已寫入，請重新登入查看最新清單。')
                    }
                  })
                }
              />
            ) : tab === '正式題庫' ? (
              <AdminCatalog
                bank={bank}
                query={query}
                setQuery={setQuery}
                filters={filters}
                setFilters={setFilters}
                open={open}
                update={(people, enable) =>
                  void run(async () => {
                    const op = enable ? 'bulkEnable' : 'bulkDisable'
                    await adminRequest(op, {
                      rows: people.map(({ id, version }) => ({ id, version })),
                      reviewed: enable,
                    })
                    try {
                      setBank(await adminRequest<Bank>('list'))
                      setNotice(actions[op] + '成功，共 ' + people.length + ' 筆。')
                    } catch {
                      setBank(undefined)
                      throw new Error('狀態已更新，請重新登入查看最新清單。')
                    }
                  })
                }
              />
            ) : (
              <>
                <input
                  type="search"
                  aria-label="搜尋人物"
                  placeholder="搜尋人物名稱"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                />
                {!rows.length && <p>目前沒有符合的題目。</p>}
                {rows.map((i) => (
                  <article className="qa-row" key={i.id}>
                    <b>{i.details.name}</b>
                    <span>
                      {bank.groups.find((g) => g.id === i.details.group)?.name} · {states[i.state]}
                    </span>
                    <button id={'view-' + i.id} onClick={() => open(i)}>
                      查看 →
                    </button>
                  </article>
                ))}
              </>
            )}
          </>
        )}
      </fieldset>
    </main>
  )
}
