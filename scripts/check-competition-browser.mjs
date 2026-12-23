import assert from 'node:assert/strict'
import { applyCompetitionMigration } from '../supabase/tests/competition-migration.mjs'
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
  await applyCompetitionMigration(fixture.database, { afterTracked: true })
  browser = await chromium.launch({ channel: 'chrome', headless: true })
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } })
  page.setDefaultTimeout(6000)
  const created = []
  const intercept = async route => {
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
  }
  await page.route('**/*', intercept)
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
  await page.getByRole('button', { name: '檢查題庫容量' }).click({ timeout: 2500 })
  await page.getByText('共 15 位不同人物，可排出三回合。').waitFor()
  await fixture.database.exec('UPDATE public.celebrities SET is_approved=false WHERE id=(SELECT id FROM public.celebrities LIMIT 1)')
  await page.getByRole('button', { name: '檢查題庫容量' }).click()
  await page.getByText('尚有 14 位不同人物，至少需要 15 位。').waitFor()
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  const display = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  display.setDefaultTimeout(15000)
  await display.route('**/*', intercept)
  await display.goto(base.href + '#/join')
  await display.getByRole('button', { name: '公共螢幕配對' }).click({ timeout: 3000 })
  await display.getByLabel('房間代碼').fill(created[0])
  await display.getByRole('button', { name: '連接螢幕' }).click()
  await display.getByText('公共螢幕已配對', { exact: true }).waitFor()
  await page.getByText('公共螢幕已配對', { exact: true }).waitFor({ timeout: 15000 })
  await page.getByLabel('A 隊名稱').fill('台北')
  await page.getByLabel('B 隊名稱').fill('新竹')
  await page.getByRole('button', { name: '儲存隊名' }).click()
  await display.getByText('台北', { exact: true }).waitFor()
  await page.reload()
  await page.getByText('新竹', { exact: true }).waitFor()
  await display.context().setOffline(true)
  await page.getByLabel('A 隊名稱').fill('桃園')
  await page.getByRole('button', { name: '儲存隊名' }).click()
  await page.getByText('桃園', { exact: true }).waitFor()
  await display.context().setOffline(false)
  await display.getByText('桃園', { exact: true }).waitFor()
  await display.reload()
  await display.getByText('公共螢幕已配對', { exact: true }).waitFor()
  assert.equal(await display.getByText('關閉房間', { exact: true }).count(), 0)
  await page.getByRole('button', { name: '關閉房間', exact: true }).click()
  await page.getByRole('button', { name: '確認關閉房間' }).click()
  await page.getByRole('heading', { name: '房間已結束' }).waitFor()
  await display.getByRole('heading', { name: '房間已結束' }).waitFor()
  console.log('PASS isolated 390px host and desktop display: retry, capacity, pairing, team names, reconnect, close')
} finally {
  await browser?.close()
  await fixture?.close()
  await server.close()
}
