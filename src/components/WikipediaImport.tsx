import { useRef, useState } from 'react'
import { lookupPerson, type WikiPerson } from '../services/wikipedia'

export function WikipediaImport({ onImport }: { onImport: (person: WikiPerson) => void }) {
  const form = useRef<HTMLFormElement>(null)
  const [link, setLink] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  return (
    <form
      ref={form}
      className="wiki-lookup"
      onSubmit={async (event) => {
        event.preventDefault()
        setBusy(true)
        setError('')
        try {
          const person = await lookupPerson(link)
          if (form.current) onImport(person)
        } catch (e) {
          setError(
            e instanceof Error && !(e instanceof TypeError) && !(e instanceof DOMException)
              ? e.message
              : '查詢失敗，請確認網路連線或稍後再試。',
          )
        } finally {
          setBusy(false)
        }
      }}
    >
      <label>
        維基百科人物網址
        <input
          type="url"
          placeholder="https://zh.wikipedia.org/zh-tw/…"
          value={link}
          required
          disabled={busy}
          onChange={(e) => setLink(e.target.value)}
        />
      </label>
      <p>貼上人物條目連結，帶入姓名、Wikidata QID 和可用的圖片資料。下一步可自行選圖與裁切。</p>
      {error && <p role="alert">{error}</p>}
      <button className="primary" disabled={busy || !link.trim()}>
        {busy ? '查詢中…' : '讀取人物資料 →'}
      </button>
    </form>
  )
}
