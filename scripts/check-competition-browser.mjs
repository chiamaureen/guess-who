import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createServer } from 'vite'
import { startBrowserFixture } from '../supabase/tests/browser-fixture.mjs'

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? 'playwright')
const api = 'https://abcdefghijklmnopqrst.supabase.co'
const server = await createServer({
  envFile: false,
  define: {
    'import.meta.env.VITE_ENABLE_COMPETITION': JSON.stringify('true'),
    'import.meta.env.VITE_SUPABASE_URL': JSON.stringify(api),
    'import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY': JSON.stringify('sb_publishable_fixture'),
  },
  server: { host: '127.0.0.1', port: 0 },
})
let browser, fixture
try {
  await server.listen()
  const base = new URL(server.resolvedUrls.local[0])
  fixture = await startBrowserFixture({ port: 0, origin: base.origin })
  await fixture.database.exec(await readFile(new URL('../supabase/migration-drafts/20261223010000_competition_rooms.sql', import.meta.url), 'utf8'))
  browser = await chromium.launch({ channel: 'chrome', headless: true })
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } })
  page.setDefaultTimeout(6000)
  const created = []
  await page.route('**/*', async route => {
    const req = route.request()
    const url = new URL(req.url())
    if (url.origin === base.origin) return route.continue()
    if (url.origin !== api || !url.pathname.startsWith('/functions/v1/room-system/')) return route.abort()
    const response = await route.fetch({ url: fixture.url + url.pathname, headers: { ...req.headers(), origin: base.origin } })
    if (req.method() === 'POST' && url.pathname.endsWith('/create-room') && response.ok()) {
      created.push((await response.json()).data.room.code)
      if (created.length === 1) return route.abort()
    }
    return route.fulfill({ response })
  })
  await page.goto(base.href + '#/host')
  await page.getByRole('button', { name: '建立雙隊競賽房間' }).click()
  await page.getByRole('button', { name: '確認上次競賽建房結果' }).waitFor()
  await page.reload()
  await page.getByRole('button', { name: '確認上次競賽建房結果' }).click()
  const title = page.getByRole('heading', { name: '雙隊競賽 · 第 1 場' })
  await title.waitFor()
  assert.equal(created.length, 2)
  assert.equal(created[0], created[1])
  await page.reload()
  await title.waitFor()
  await page.getByLabel('房間代碼 ' + created[0]).waitFor()
  assert.ok(page.url().endsWith('#/room/' + created[0]))
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await page.getByRole('button', { name: '關閉房間', exact: true }).click()
  await page.getByRole('button', { name: '確認關閉房間' }).click()
  await page.getByRole('heading', { name: '房間已結束' }).waitFor()
  console.log('PASS isolated 390px competition creation, lost response, reload and close')
} finally {
  await browser?.close()
  await fixture?.close()
  await server.close()
}
