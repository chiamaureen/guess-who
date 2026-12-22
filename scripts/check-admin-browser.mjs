import assert from 'node:assert/strict'
import sharp from 'sharp'
import { createServer } from 'vite'
import { createGameFixture } from '../supabase/tests/game-fixture.mjs'
import { handleAdmin } from '../supabase/functions/question-admin/handler.ts'

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? 'playwright')
const { database: db } = await createGameFixture()
const actor = crypto.randomUUID()
const api = 'https://abcdefghijklmnopqrst.supabase.co'
const key = 'sb_publishable_localfixture'
const server = await createServer({
  envFile: false,
  define: {
    'import.meta.env.VITE_SUPABASE_URL': JSON.stringify(api),
    'import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY': JSON.stringify(key),
  },
  server: { host: '127.0.0.1', port: 0 },
})
let browser
try {
  await db.query('insert into public.question_admins values ($1)', [actor])
  await server.listen()
  const origin = 'http://127.0.0.1:' + server.httpServer.address().port
  browser = await chromium.launch({ channel: 'chrome', headless: true })
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } })
  page.setDefaultTimeout(5000)
  await page.route('**/*', async (route) => {
    const req = route.request()
    const url = new URL(req.url())
    if (url.origin === origin) return route.continue()
    if (url.origin !== api) return route.abort()
    if (url.pathname === '/auth/v1/token')
      return route.fulfill({
        json: {
          access_token: 'fixture',
          refresh_token: 'fixture',
          expires_in: 3600,
          token_type: 'bearer',
          user: { id: actor },
        },
      })
    if (url.pathname === '/auth/v1/logout') return route.fulfill({ status: 204 })
    if (url.pathname !== '/functions/v1/question-admin') return route.abort()
    const response = await handleAdmin(
      new Request(req.url(), {
        method: req.method(),
        headers: { ...req.headers(), origin },
        body: req.postData(),
      }),
      {
        origins: [origin],
        keys: [key],
        identify: async (token) => (token === 'fixture' ? actor : undefined),
        execute: async (id, op, payload) =>
          db
            .transaction(async (tx) => {
              await tx.exec('SET LOCAL ROLE service_role')
              return (
                await tx.query('SELECT public.question_admin_action($1,$2,$3) data', [
                  id,
                  op,
                  JSON.stringify(payload),
                ])
              ).rows[0].data
            })
            .catch((error) => {
              console.error(error.message)
              throw error
            }),
      },
    )
    await route.fulfill({
      status: response.status,
      headers: Object.fromEntries(response.headers),
      body: await response.text(),
    })
  })
  const click = (name) => page.getByRole('button', { name }).first().click()
  const fits = async () =>
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await page.goto(origin + '/guess-who/#/admin')
  await page.getByLabel('電子信箱').fill('admin@example.org')
  await page.getByLabel('密碼').fill('local-fixture')
  await click('登入後台')
  await click('新增人物')
  await page.locator('select[name=group]').selectOption({ index: 1 })
  assert.equal(await page.locator('[name=license],[name=credit],[name=evidence],[name=rights]').count(), 0)
  for (const [name, value] of Object.entries({
    name: '測試人物',
    qid: 'Q321',
    source: 'https://example.org/source',
    url: 'https://example.org/photo',
    author: 'example',
  })) {
    await page.locator('input[name=' + name + ']').fill(value)
  }
  const buffer = await sharp({ create: { width: 200, height: 300, channels: 3, background: 'red' } })
    .png()
    .toBuffer()
  await page.locator('input[type=file]').setInputFiles({ name: 'test.png', mimeType: 'image/png', buffer })
  await page.getByLabel('上下位置').press('ArrowRight')
  await fits()
  await click('送出審核')
  async function checkReturn(tab) {
    await page.getByRole('searchbox').fill('測試')
    await click('查看')
    await click('返回列表')
    await page.getByRole('button', { name: tab, pressed: true }).waitFor()
    assert.equal(await page.getByRole('searchbox').inputValue(), '測試')
    await page.waitForFunction(() => document.activeElement?.id.startsWith('view-'))
  }
  await click('待審核 1')
  await checkReturn('待審核 1')
  await click('查看')
  await fits()
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.getByRole('checkbox').nth(3).waitFor()
  await page.locator('img').evaluate((image) => image.decode())
  for (const check of await page.getByRole('checkbox').all()) await check.check()
  assert.equal(await page.getByLabel('審核備註或原因（選填）').inputValue(), '')
  await click('核准上架')
  await page.getByText('還差 14 位').waitFor()
  await fits()
  await click('正式題庫')
  await page.getByText('測試人物').waitFor()
  await page.setViewportSize({ width: 390, height: 844 })
  await fits()
  await page.getByRole('combobox', { name: '分類' }).selectOption({ index: 1 })
  const day = (await page.locator('time').innerText()).slice(0, 10)
  await page.getByLabel('新增日期起').fill('2099-01-01')
  await page.getByText('目前沒有符合的題目。').waitFor()
  await page.getByLabel('新增日期起').fill(day)
  await page.getByLabel('新增日期迄').fill(day)
  await checkReturn('正式題庫')
  assert.equal(await page.getByLabel('新增日期起').inputValue(), day)
  await page.getByLabel('全選篩選結果').check()
  await click('批次停用')
  await click('確認停用')
  await page.getByText('停用', { exact: true }).waitFor()
  await page.getByLabel('選取 測試人物').check()
  await click('批次啟用')
  await page.getByLabel(/已逐一複核/).check()
  await click('確認啟用')
  await page.getByText('啟用', { exact: true }).waitFor()
  await click('登出')
  await page.getByLabel('電子信箱').waitFor()
  console.log('PASS isolated admin Chrome 390px + desktop, upload, review, publication and logout')
} catch (error) {
  console.error(await browser?.contexts()[0]?.pages()[0]?.locator('[role=alert]').allTextContents())
  throw error
} finally {
  await browser?.close()
  await server.close()
  await db.close()
}
