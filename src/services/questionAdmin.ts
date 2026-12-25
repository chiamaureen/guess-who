import { getSupabaseClient } from '../lib/supabase'
import { readSupabaseConfig } from '../lib/supabase-config'

export interface Details {
  name: string
  english: string
  qid?: string
  group: string
  source: string
  author: string
  url: string
}
export const states = {
  draft: '草稿',
  pending: '待審核',
  rejected: '已退回',
  approved: '已核准',
  disabled: '已停用',
}
export interface Item {
  id: string
  revision: number
  state: keyof typeof states
  details: Details
  reason: string
}
export interface CatalogRow {
  id: string
  name: string
  active: boolean
  created: string
  version: string
  categories: string[]
  submission: string | null
  canEnable: boolean
}
export interface Bank {
  groups: { id: string; name: string; category: string; count: number }[]
  items: Item[]
  catalog: CatalogRow[]
  events: { id: string; actor: string; happened: string; target: string; action: string; note: string }[]
}

export async function login(email: string, password: string) {
  const { error } = await getSupabaseClient().auth.signInWithPassword({ email, password })
  if (error) throw new Error('登入失敗，請確認信箱和密碼。')
}
export async function logout() {
  await getSupabaseClient().auth.signOut({ scope: 'local' })
}

export async function adminRequest<T>(op: string, payload: object = {}): Promise<T> {
  const { url, publishableKey } = readSupabaseConfig(import.meta.env)
  const { data } = await getSupabaseClient().auth.getSession()
  if (!data.session) throw new Error('請重新登入。')
  const response = await fetch(url + '/functions/v1/question-admin', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      apikey: publishableKey,
      Authorization: 'Bearer ' + data.session.access_token,
    },
    body: JSON.stringify({ op, payload }),
  })
  const result = await response.json()
  if (!response.ok) {
    const messages: Record<string, string> = {
      DENIED: '登入已失效或帳號沒有管理權限。',
      STALE: '資料已更新，請重新整理後再審核。',
      INVALID: '請檢查圖片、來源、分組及審核資料。',
      DUPLICATE: '正式題庫已有相同名稱、QID 或圖片。',
    }
    throw new Error(messages[result.error] ?? '管理服務無法使用，請確認部署狀態。')
  }
  return result.data
}
