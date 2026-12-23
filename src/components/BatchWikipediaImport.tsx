import { useCallback, useEffect, useRef, useState } from 'react'
import { adminRequest, type Bank, type Details } from '../services/questionAdmin'
import {
  downloadPhoto,
  exactCandidate,
  readWikiPage,
  searchName,
  splitNames,
  WikiRateLimit,
  type WikiCandidate,
  type WikiPerson,
} from '../services/wikipedia'
import { AdminPhoto } from './AdminPhoto'

interface Row {
  input: string
  candidates?: WikiCandidate[]
  person?: WikiPerson
  details?: Details
  file?: File
  photo?: string
  message?: string
  sent?: boolean
  skip?: boolean
  loading?: boolean
}
type Props = { bank: Bank; onBank: (bank: Bank) => void; run: (work: () => Promise<void>) => Promise<void> }
type Patch = (index: number, changes: Partial<Row>) => void
const fields = {
  name: '人物名稱',
  english: '英文名稱（選填）',
  author: '作者',
  source: '來源頁面',
  url: '原始圖片網址',
}
const normalize = (text: string) => text.trim().normalize('NFKC').toLowerCase()

function conflict(row: Row, bank: Bank, rows: Row[]) {
  const d = row.details
  if (!d) return ''
  if (
    bank.catalog.some((p) => normalize(p.name) === normalize(d.name)) ||
    bank.items.some((i) => i.details.qid === d.qid || normalize(i.details.name) === normalize(d.name))
  )
    return '題庫或投稿清單已有人物，請至原紀錄查看。'
  if (
    rows.some(
      (other) =>
        other !== row &&
        !other.skip &&
        other.details &&
        (other.details.qid === d.qid ||
          normalize(other.details.name) === normalize(d.name) ||
          (row.photo && other.photo === row.photo)),
    )
  )
    return '本批有相同人物或圖片，請排除重複項目。'
  return ''
}
function issue(row: Row, bank: Bank, rows: Row[]) {
  if (row.sent) return '已送審'
  if (row.skip) return '已略過'
  if (row.loading) return '查詢中…'
  const d = row.details
  if (!d) return row.message || '待查詢'
  if (!d.group) return '請選擇分組'
  if (!d.name.trim()) return '請填寫人物名稱'
  const duplicate = conflict(row, bank, rows)
  if (duplicate) return duplicate
  if (!row.photo) return '請選擇可用圖片'
  if (!d.author.trim() || ![d.source, d.url].every((url) => /^https:\/\/[^\s]+$/.test(url)))
    return '請補齊作者與 HTTPS 來源網址'
  if (Object.values(d).some((value) => value.length > 1024)) return '欄位超過 1024 字'
  return ''
}

function Portrait({ row, index, patch }: { row: Row; index: number; patch: Patch }) {
  const change = useCallback((photo: string) => patch(index, { photo }), [index, patch])
  return (
    <section>
      {row.photo ? (
        <img alt={row.input + ' 裁切預覽'} src={'data:image/webp;base64,' + row.photo} />
      ) : (
        <div className="qa-placeholder">等待圖片</div>
      )}
      <AdminPhoto key={row.file ? 'wiki' : 'manual'} imported={row.file} onChange={change} />
    </section>
  )
}

export function BatchWikipediaImport({ bank, onBank, run }: Props) {
  const [input, setInput] = useState('')
  const [group, setGroup] = useState('')
  const [rows, setRows] = useState<Row[]>([])
  const [working, setWorking] = useState(false)
  const [status, setStatus] = useState('')
  const stopped = useRef(false)
  useEffect(
    () => () => {
      stopped.current = true
    },
    [],
  )
  const patch = useCallback<Patch>(
    (index, changes) => setRows((current) => current.map((r, i) => (index === i ? { ...r, ...changes } : r))),
    [],
  )
  const names = splitNames(input)
  const ready = rows.filter((r) => !issue(r, bank, rows))
  const sent = rows.filter((r) => r.sent).length
  async function resolve(index: number, row: Row, candidate?: WikiCandidate) {
    patch(index, { loading: true, message: '' })
    try {
      const candidates = candidate ? (row.candidates ?? []) : await searchName(row.input)
      if (stopped.current) return
      const match = candidate ?? exactCandidate(row.input, candidates)
      patch(index, { candidates })
      if (!match) {
        patch(index, { message: candidates.length ? '請選擇正確條目' : '查無條目，請修改人名再查詢。' })
        return
      }
      const person = await readWikiPage(match.host, match)
      if (stopped.current) return
      const image = person.image
      let file: File | undefined
      let message = person.warning
      if (image) {
        try {
          file = await downloadPhoto(image)
        } catch (error) {
          if (error instanceof WikiRateLimit) throw error
          message = '無法取得圖片，請自行上傳。'
        }
      }
      if (stopped.current) return
      if (row.details?.qid === person.qid) {
        if (!file || !image) {
          patch(index, { message: message ?? '無法讀取維基圖片。' })
          return
        }
        patch(index, {
          file,
          photo: '',
          message,
          person,
          details: { ...row.details, source: image.source, url: image.url, author: image.author },
        })
        return
      }
      patch(index, {
        person,
        file,
        photo: '',
        message,
        details: {
          name: person.name,
          english: person.english,
          qid: person.qid,
          group,
          source: file && image ? image.source : '',
          url: file && image ? image.url : '',
          author: file && image ? image.author : '',
        },
      })
    } catch (error) {
      if (error instanceof WikiRateLimit) {
        stopped.current = true
        setStatus(error.message)
      }
      patch(index, { message: '查詢未完成，請稍後重試。' })
    } finally {
      patch(index, { loading: false })
    }
  }
  async function lookup(list: Row[], single?: number, choice?: WikiCandidate) {
    stopped.current = false
    setWorking(true)
    setStatus('')
    try {
      for (const [i, row] of list.entries()) {
        if (stopped.current) break
        if (
          !row.input.trim() ||
          row.sent ||
          row.skip ||
          (single === undefined ? !!row.details : i !== single)
        )
          continue
        setStatus('正在查詢 ' + row.input + '（' + (i + 1) + ' / ' + list.length + '）')
        await resolve(i, row, choice)
      }
    } finally {
      if (!stopped.current) setStatus('查詢完成，請檢查下方資料。')
      setWorking(false)
    }
  }
  async function send() {
    const latest = await adminRequest<Bank>('list')
    onBank(latest)
    let count = 0
    for (const [i, row] of rows.entries()) {
      if (!ready.includes(row) || !row.details || issue(row, latest, rows)) continue
      setStatus('送審中 · ' + row.input)
      try {
        const details = Object.fromEntries(
          Object.entries(row.details).map(([key, value]) => [key, value.trim()]),
        )
        await adminRequest('submit', { details, photo: row.photo })
        patch(i, { sent: true, message: '', file: undefined, photo: '' })
        count++
      } catch (error) {
        patch(i, {
          message:
            error instanceof Error && !(error instanceof TypeError)
              ? error.message
              : '送審結果不明，請先核對待審核清單。',
        })
        if (error instanceof TypeError) break
      }
    }
    setStatus('本次已送審 ' + count + ' 筆。未送出的資料保留在下方。')
    onBank(await adminRequest<Bank>('list'))
  }
  return (
    <>
      <div className="wiki-lookup">
        {!rows.length && (
          <label>
            人物名單（每行一位，最多 30 位）
            <textarea
              rows={6}
              placeholder={'周杰倫\n蔡依林\nRyan Gosling'}
              value={input}
              onChange={(e) => setInput(e.target.value)}
            />
          </label>
        )}
        <label>
          統一分組
          <select
            value={group}
            disabled={working}
            onChange={(e) => {
              const group = e.target.value
              setGroup(group)
              setRows((old) =>
                old.map((r) => (r.details && !r.sent ? { ...r, details: { ...r.details, group } } : r)),
              )
            }}
          >
            <option value="">選擇分組</option>
            {bank.groups.map((g) => (
              <option key={g.id} value={g.id}>
                {g.category} / {g.name}
              </option>
            ))}
          </select>
        </label>
        {!rows.length ? (
          <>
            <p>支援中英文人名，自動合併重複輸入。共 {names.length} 位。</p>
            <button
              className="primary"
              disabled={!group || !names.length || names.length > 30}
              onClick={() => {
                const list = names.map((input) => ({ input }))
                setRows(list)
                void lookup(list)
              }}
            >
              批次查詢
            </button>
          </>
        ) : (
          <>
            <p>
              共 {rows.length} 位 · 可送審 {ready.length} 位 · 已送審 {sent} 位
            </p>
            {working ? (
              <button
                onClick={() => {
                  stopped.current = true
                  setStatus('已停止後續查詢。')
                }}
              >
                停止查詢
              </button>
            ) : (
              <div className="batch-actions">
                <button disabled={!group || !ready.length} className="primary" onClick={() => void run(send)}>
                  批次送審 {ready.length} 筆
                </button>
                {rows.some((r) => !r.details && !r.skip) && (
                  <button onClick={() => void lookup(rows)}>重試未完成查詢</button>
                )}
                <button
                  onClick={() => {
                    if (sent === rows.length || window.confirm('清除本頁尚未送出的資料？')) {
                      setRows([])
                      setInput('')
                      setStatus('')
                    }
                  }}
                >
                  新名單
                </button>
              </div>
            )}
            <p>
              只送出資料完整且未略過的項目。請核對人物及圖片權利，送審後不會自動上架。離開此頁會清除未送出的資料。
            </p>
          </>
        )}
        <div role="status">{status}</div>
      </div>
      {rows.map((row, index) => {
        const d = row.details
        const image = row.person?.image
        const problem = issue(row, bank, rows)
        const update = (changes: Partial<Row>) => patch(index, changes)
        const edit = (changes: Partial<Details>) => {
          if (d) update({ details: { ...d, ...changes }, message: '' })
        }
        return (
          <article key={index} className="batch-entry">
            <div className="batch-actions">
              <h2>
                {index + 1}. {row.input}
              </h2>
              <b>{problem || '可送審'}</b>
              {!row.sent && (
                <button disabled={working} onClick={() => update({ skip: !row.skip })}>
                  {row.skip ? '恢復' : '略過'}
                </button>
              )}
            </div>
            {!row.sent && (
              <fieldset hidden={row.skip} disabled={working || row.skip}>
                {!d && (
                  <label>
                    查詢人名
                    <input
                      value={row.input}
                      onChange={(e) => update({ input: e.target.value, candidates: [], message: '' })}
                    />
                  </label>
                )}
                {!d && (
                  <button disabled={!row.input.trim()} onClick={() => void lookup(rows, index)}>
                    重新查詢
                  </button>
                )}
                {!!row.candidates?.length && (
                  <label>
                    比對條目
                    <select
                      value={row.person?.qid ?? ''}
                      onChange={(e) => {
                        const choice = row.candidates?.find(
                          (p) => p.pageprops?.wikibase_item === e.target.value,
                        )
                        if (choice) {
                          update({ person: undefined, details: undefined, file: undefined, photo: '' })
                          void lookup(rows, index, choice)
                        }
                      }}
                    >
                      <option value="" disabled>
                        請選擇人物
                      </option>
                      {row.candidates.map((p) => (
                        <option key={p.title} value={p.pageprops?.wikibase_item}>
                          {p.title} · {p.description || p.pageprops?.wikibase_item}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                {d && row.person && (
                  <>
                    <button
                      onClick={() =>
                        update({
                          details: undefined,
                          person: undefined,
                          photo: '',
                          file: undefined,
                          candidates: [],
                          message: '請修改人名後重新查詢。',
                        })
                      }
                    >
                      修改查詢人名
                    </button>
                    <p>
                      <a href={row.person.article} target="_blank" rel="noreferrer">
                        維基百科 ↗
                      </a>{' '}
                      ·{' '}
                      <a href={'https://www.wikidata.org/wiki/' + d.qid} target="_blank" rel="noreferrer">
                        {d.qid} ↗
                      </a>
                    </p>
                    {row.message && <p role="alert">{row.message}</p>}
                    <div className="qa-editor">
                      <Portrait key={d.qid} row={row} index={index} patch={patch} />
                      <section>
                        {row.file && image ? (
                          <>
                            <p>
                              維基圖片 · {image.license || '授權待確認'} ·{' '}
                              <a target="_blank" rel="noreferrer" href={image.source}>
                                原檔頁 ↗
                              </a>
                            </p>
                            {!/^(public domain|cc0(?: 1\.0)?)$/i.test(image.license) && (
                              <p className="wiki-warning">未標示公有領域或 CC0，請核實使用條件或換圖。</p>
                            )}
                            <button
                              onClick={() =>
                                update({
                                  file: undefined,
                                  photo: '',
                                  details: { ...d, author: '', source: '', url: '' },
                                })
                              }
                            >
                              改用自行上傳
                            </button>
                          </>
                        ) : image ? (
                          <button
                            onClick={() =>
                              void lookup(
                                rows,
                                index,
                                row.candidates?.find((c) => c.pageprops?.wikibase_item === d.qid),
                              )
                            }
                          >
                            使用維基圖片
                          </button>
                        ) : (
                          <p>無可用主圖，請自行上傳。</p>
                        )}
                        {Object.entries(fields).map(([key, label]) => (
                          <label key={key}>
                            {label}
                            <input
                              maxLength={1024}
                              value={d[key as keyof Details]}
                              onChange={(e) => edit({ [key]: e.target.value })}
                            />
                          </label>
                        ))}
                      </section>
                    </div>
                  </>
                )}
              </fieldset>
            )}
          </article>
        )
      })}
    </>
  )
}
