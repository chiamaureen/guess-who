export interface WikiImage {
  source: string
  url: string
  preview: string
  author: string
  license: string
}
export interface WikiPerson {
  name: string
  english: string
  qid: string
  article: string
  image?: WikiImage
  warning?: string
}

export function parseArticle(link: string) {
  const invalid = new Error('請貼上維基百科人物條目的 HTTPS 網址。')
  let url: URL
  try {
    url = new URL(link.trim())
  } catch {
    throw invalid
  }
  const host = /^([a-z][a-z0-9-]{0,19})(?:\.m)?\.wikipedia\.org$/.exec(url.hostname)
  if (!host || url.protocol !== 'https:' || url.port || url.username || url.password) throw invalid
  const match = /^\/(?:wiki|zh(?:-[a-z]+)?)\/(.+)$/i.exec(url.pathname)
  let title: string
  try {
    title = match
      ? decodeURIComponent(match[1])
      : url.pathname === '/w/index.php'
        ? (url.searchParams.get('title') ?? '')
        : ''
  } catch {
    throw invalid
  }
  if (!title.trim() || title.length > 512 || title.includes('|')) throw invalid
  return { host: host[1] + '.wikipedia.org', title }
}

export class WikiRateLimit extends Error {
  constructor() {
    super('維基服務暫時限流，已停止查詢，請稍後再試。')
  }
}
const options = { credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer' } as const
async function api<T>(host: string, params: Record<string, string>): Promise<T> {
  const query = new URLSearchParams({ format: 'json', formatversion: '2', origin: '*', ...params })
  const response = await fetch('https://' + host + '/w/api.php?' + query, {
    ...options,
    signal: AbortSignal.timeout(12000),
  })
  if (response.status === 429) throw new WikiRateLimit()
  if (!response.ok) throw new Error('無法讀取維基資料，請稍後再試。')
  const data = await response.json()
  if (data.error?.code === 'ratelimited') throw new WikiRateLimit()
  if (data.error) throw new Error('維基服務無法完成查詢，請確認網址或稍後再試。')
  return data
}

interface Page {
  ns: number
  title: string
  pageimage?: string
  pageprops?: { wikibase_item?: string; disambiguation?: string }
}
interface ImageInfo {
  url: string
  thumburl?: string
  descriptionurl: string
  extmetadata?: Record<string, { value?: string }>
}
function plainText(value = '') {
  // Discard Wikimedia HTML without inserting remote nodes into the page.
  const text = document.createElement('textarea')
  text.innerHTML = value.replace(/<[^>]*>/g, '').replace(/</g, '&lt;')
  return text.value.replace(/\s+/g, ' ').trim()
}
function commonsUpload(source: string) {
  const url = new URL(source)
  return (
    ['https://upload.wikimedia.org', 'https://thumb.wikimedia.org'].includes(url.origin) &&
    !url.username &&
    !url.password &&
    url.pathname.startsWith('/wikipedia/commons/') &&
    /\.(jpg|jpeg|png|webp)$/i.test(url.pathname)
  )
}
async function lookupImage(filename: string): Promise<WikiImage | undefined> {
  const result = await api<{ query: { pages: { imageinfo?: ImageInfo[] }[] } }>('commons.wikimedia.org', {
    action: 'query',
    titles: 'File:' + filename,
    prop: 'imageinfo',
    iiprop: 'url|extmetadata',
    iiurlwidth: '1280',
    iiextmetadatafilter: 'Artist|LicenseShortName',
    redirects: '1',
  })
  const info = result.query.pages[0]?.imageinfo?.[0]
  if (
    !info ||
    !commonsUpload(info.url) ||
    !info.descriptionurl.startsWith('https://commons.wikimedia.org/wiki/')
  )
    return
  const preview = info.thumburl || info.url
  if (!commonsUpload(preview)) return
  return {
    source: info.descriptionurl,
    url: info.url.split('?')[0],
    preview,
    author: plainText(info.extmetadata?.Artist?.value),
    license: plainText(info.extmetadata?.LicenseShortName?.value),
  }
}

export async function lookupPerson(link: string): Promise<WikiPerson> {
  const { host, title } = parseArticle(link)
  const data = await api<{ query: { pages: Page[] } }>(host, {
    action: 'query',
    prop: 'pageprops|pageimages',
    piprop: 'name',
    pilicense: 'free',
    redirects: '1',
    converttitles: '1',
    titles: title,
  })
  return readWikiPage(host, data.query.pages[0])
}

export interface WikiCandidate extends Page {
  host: string
  index: number
  description?: string
}

export function splitNames(input: string) {
  const seen = new Set<string>()
  return input
    .split(/[\n、,，;；]+/)
    .map((value) => value.trim())
    .filter((name) => {
      const key = name.normalize('NFKC').toLowerCase()
      if (!key || seen.has(key)) return false
      seen.add(key)
      return true
    })
}

export async function searchName(name: string): Promise<WikiCandidate[]> {
  const host = /[\u3400-\u9fff]/.test(name) ? 'zh.wikipedia.org' : 'en.wikipedia.org'
  const result = await api<{ query?: { pages: WikiCandidate[] } }>(host, {
    action: 'query',
    generator: 'search',
    gsrsearch: name,
    gsrlimit: '6',
    gsrnamespace: '0',
    prop: 'pageprops|pageimages|description',
    piprop: 'name',
    pilicense: 'free',
  })
  return (result.query?.pages ?? [])
    .filter(
      (p) =>
        p.ns === 0 &&
        p.pageprops?.disambiguation === undefined &&
        /^Q[1-9]\d*$/.test(p.pageprops?.wikibase_item ?? ''),
    )
    .map((p) => ({ ...p, host }))
    .sort((a, b) => a.index - b.index)
}

export function exactCandidate(name: string, candidates: WikiCandidate[]) {
  const normalize = (text: string) => text.normalize('NFKC').trim().toLowerCase().replace(/[_ ]+/g, ' ')
  const matches = candidates.filter(
    (p) => normalize(p.title.replace(/\s*\([^()]*\)\s*$/, '')) === normalize(name),
  )
  return matches.length === 1 && normalize(matches[0].title) === normalize(name) ? matches[0] : undefined
}

export async function readWikiPage(host: string, page: Page): Promise<WikiPerson> {
  const qid = page?.pageprops?.wikibase_item
  if (page?.ns !== 0 || page.pageprops?.disambiguation !== undefined || !qid || !/^Q[1-9]\d*$/.test(qid))
    throw new Error('找不到對應的 Wikidata QID，請改貼人物條目，避免消歧義頁。')
  const person: WikiPerson = {
    name: page.title,
    english: host === 'en.wikipedia.org' ? page.title : '',
    qid,
    article: 'https://' + host + '/wiki/' + encodeURIComponent(page.title),
  }
  try {
    const data = await api<{ entities: Record<string, { labels: Record<string, { value: string }> }> }>(
      'www.wikidata.org',
      {
        action: 'wbgetentities',
        ids: qid,
        props: 'labels',
        languages: 'zh-tw|zh-hant|zh-hk|zh|en',
      },
    )
    const labels = data.entities[qid].labels
    person.name =
      labels['zh-tw']?.value ??
      labels['zh-hant']?.value ??
      labels['zh-hk']?.value ??
      labels.zh?.value ??
      person.name
    person.english = labels.en?.value ?? person.english
  } catch (error) {
    if (error instanceof WikiRateLimit) throw error
    person.warning = '無法取得多語名稱，請手動確認中英文姓名。'
  }
  if (page.pageimage) {
    try {
      person.image = await lookupImage(page.pageimage)
    } catch (error) {
      if (error instanceof WikiRateLimit) throw error
      person.warning = [person.warning, '圖片資料暫時無法讀取，可改用自行上傳。'].filter(Boolean).join(' ')
    }
  }
  return person
}

export async function downloadPhoto(image: WikiImage) {
  if (!commonsUpload(image.preview)) throw new Error('圖片來源無效。')
  const response = await fetch(image.preview, { ...options, signal: AbortSignal.timeout(20000) })
  if (response.status === 429) throw new WikiRateLimit()
  const type = response.headers.get('content-type')?.split(';')[0]
  if (!response.ok || !response.body || !type || !['image/png', 'image/jpeg', 'image/webp'].includes(type))
    throw new Error('無法下載維基圖片，請稍後再試或自行上傳。')
  const reader = response.body.getReader()
  const chunks: Uint8Array<ArrayBuffer>[] = []
  let size = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.length
    if (size > 32 * 1024 * 1024) {
      await reader.cancel()
      throw new Error('圖片超過 32 MiB，請自行上傳較小的圖片。')
    }
    chunks.push(value)
  }
  return new File(chunks, 'portrait', { type })
}
