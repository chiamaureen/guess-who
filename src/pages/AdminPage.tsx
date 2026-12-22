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
  evidence: '授權證據網址',
  rights: '角色權利證據網址（動畫必填）',
  credit: '完整署名與原始聲明',
}
const actions: Record<string, string> = {
  draft: '儲存草稿',
  submit: '送出審核',
  approve: '核准上架',
  reject: '退回修改',
  disable: '停用',
  restore: '重新核准',
  disableLegacy: '停用既有人物',
}
const tabs = ['總覽', '待審核', '草稿與退回', '正式題庫', '操作紀錄'] as const
type Tab = (typeof tabs)[number] | '新增人物' | '詳細資料'
const checks = [
  '人物、QID 和分組正確',
  '來源、作者、授權及角色權利已核對',
  '裁切清晰，沒有答案、浮水印或敏感資訊',
  '允許裁切、公開使用及遊戲中的署名時機',
]

export default function AdminPage() {
  const [bank, setBank] = useState<Bank>()
  const [tab, setTab] = useState<Tab>('總覽')
  const [item, setItem] = useState<Item>()
  const [photo, setPhoto] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [query, setQuery] = useState('')
  const [decoded, setDecoded] = useState(false)
  const editing = !item || ['draft', 'rejected'].includes(item.state)
  const pending = bank?.items.filter((i) => i.state === 'pending') ?? []

  function navigate(next: Tab, selected?: Item, image = '') {
    setItem(selected)
    setPhoto(image)
    setDecoded(false)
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
    navigate('總覽')
    setNotice(actions[op] + '成功。')
    try {
      setBank(await adminRequest<Bank>('list'))
    } catch {
      setBank(undefined)
      throw new Error('已寫入，清單更新失敗。請重新登入確認。')
    }
  }
  function open(row: Item) {
    void run(async () =>
      navigate('詳細資料', row, await adminRequest<string>('photo', { id: row.id, revision: row.revision })),
    )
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
  const legacy = tab === '正式題庫' ? (bank?.legacy.filter((p) => matches(p.name)) ?? []) : []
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
              <button className="primary" onClick={() => navigate('新增人物')}>
                ＋ 新增人物
              </button>
            </nav>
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
                        bank.legacy.find((p) => p.id === e.target)?.name ??
                        e.target}
                    </b>
                    <p>{e.note}</p>
                    <small>
                      {new Date(e.happened).toLocaleString()} · 管理員 {e.actor}
                    </small>
                  </article>
                ))}
              </>
            ) : tab === '新增人物' || tab === '詳細資料' ? (
              <form
                key={item?.id ?? 'new'}
                onSubmit={(e) => {
                  e.preventDefault()
                  const data = new FormData(e.currentTarget)
                  const op = (e.nativeEvent as SubmitEvent).submitter?.getAttribute('value')
                  if (!op) return
                  const ref = item ? { id: item.id, revision: item.revision } : {}
                  const reviewed = data.getAll('check').length === checks.length
                  if (['approve', 'restore'].includes(op) && (!reviewed || !decoded)) {
                    setError('請確認圖片可讀並完成所有審核項目。')
                    return
                  }
                  const details = Object.fromEntries(
                    Array.from(data.entries(), ([key, value]) => [key, String(value).trim()]),
                  )
                  void run(() =>
                    save(
                      op,
                      editing ? { ...ref, details, photo } : { ...ref, note: data.get('note'), reviewed },
                    ),
                  )
                }}
              >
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
                    {editing && <AdminPhoto onChange={setPhoto} />}
                  </section>
                  <section>
                    {editing ? (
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
                        <label>
                          授權
                          <select name="license" required defaultValue={item?.details.license ?? ''}>
                            <option value="">請核對授權</option>
                            <option>Public domain</option>
                            <option>CC0 1.0</option>
                          </select>
                        </label>
                        {Object.entries(fields).map(([key, label]) => (
                          <label key={key}>
                            {label}
                            <input
                              name={key}
                              maxLength={key === 'credit' ? 1500 : 1024}
                              required={!['english', 'rights'].includes(key)}
                              defaultValue={item?.details[key as keyof Details]}
                              type={['source', 'url', 'rights', 'evidence'].includes(key) ? 'url' : 'text'}
                              pattern={key === 'qid' ? 'Q[1-9][0-9]*' : undefined}
                            />
                          </label>
                        ))}
                        <p>草稿需完整填寫並附圖。送審後須退回才能修改。</p>
                        <button value="draft" disabled={!photo}>
                          儲存草稿
                        </button>{' '}
                        <button className="primary" value="submit" disabled={!photo}>
                          送出審核
                        </button>
                      </>
                    ) : (
                      item && (
                        <>
                          <p>
                            {states[item.state]} ·{' '}
                            {bank.groups.find((g) => g.id === item.details.group)?.name} ·{' '}
                            {item.details.license}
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
                          {item.state !== 'approved' &&
                            checks.map((c) => (
                              <label key={c}>
                                <input name="check" type="checkbox" /> {c}
                              </label>
                            ))}
                          <label>
                            審核備註或原因
                            <textarea required name="note" maxLength={500} />
                          </label>
                          {item.state === 'pending' && <button value="reject">退回修改</button>}{' '}
                          {item.state === 'approved' ? (
                            <button value="disable">停用此人物</button>
                          ) : (
                            <button
                              className="primary"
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
            ) : (
              <>
                <input
                  type="search"
                  aria-label="搜尋人物"
                  placeholder="搜尋人物名稱"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                />
                {!rows.length && !legacy.length && <p>目前沒有符合的題目。</p>}
                {rows.map((i) => (
                  <article className="qa-row" key={i.id}>
                    <b>{i.details.name}</b>
                    <span>
                      {bank.groups.find((g) => g.id === i.details.group)?.name} · {states[i.state]}
                    </span>
                    <button onClick={() => open(i)}>查看 →</button>
                  </article>
                ))}
                {legacy.map((p) => (
                  <article className="qa-row" key={p.id}>
                    <b>{p.name}</b>既有題庫 · {p.active ? '啟用' : '未啟用'}
                    {p.active && (
                      <button
                        onClick={() => {
                          const note = window.prompt(
                            '停用 ' + p.name + ' 後，既有人物需另行審核才能恢復。請填寫原因。',
                          )
                          if (note?.trim()) void run(() => save('disableLegacy', { id: p.id, note }))
                        }}
                      >
                        停用
                      </button>
                    )}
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
