import assert from 'node:assert/strict'
import sharp from 'sharp'
import { createServer } from 'vite'
import { createAdminFixture } from '../supabase/tests/admin-fixture.mjs'
import { handleAdmin } from '../supabase/functions/question-admin/handler.ts'

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? 'playwright')
const { database: db } = await createAdminFixture()
function pattern(width, height) {
  const pixels = Buffer.alloc(width * height * 3)
  for (let i = 0; i < width * height; i++) {
    pixels[i * 3] = Math.round(((i % width) * 255) / width)
    pixels[i * 3 + 1] = Math.round((Math.floor(i / width) * 255) / height)
  }
  return sharp(pixels, { raw: { width, height, channels: 3 } })
}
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
  await db.exec(`
    INSERT INTO public.celebrities(name_zh,subject_type,image_url,image_source,image_author,image_license,image_attribution,is_approved)
    SELECT '舊題' || n,'real_person','https://example.org/photo','https://example.org/source','fixture','fixture','fixture',n=1
    FROM generate_series(1,2) n
  `)
  await server.listen()
  const origin = 'http://127.0.0.1:' + server.httpServer.address().port
  browser = await chromium.launch({ channel: 'chrome', headless: true })
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } })
  page.setDefaultTimeout(5000)
  let failOnce = true
  await page.route('**/*', async (route) => {
    const req = route.request()
    const url = new URL(req.url())
    if (url.origin === origin) return route.continue()
    if (url.searchParams.get('generator') === 'search' && url.origin === 'https://zh.wikipedia.org') {
      const name = url.searchParams.get('gsrsearch')
      const candidate = (title, qid, index) => ({
        ns: 0,
        title,
        index,
        pageprops: { wikibase_item: qid },
        description: '範例歌手',
      })
      const pages =
        name === '甲歌手'
          ? [{ ...candidate('甲歌手', 'Q1101', 1), pageimage: 'Example.jpg' }]
          : name === '乙歌手'
            ? [candidate('乙歌手 (演員)', 'Q1102', 1), candidate('乙歌手 (歌手)', 'Q1103', 2)]
            : []
      return route.fulfill({ json: { query: { pages } } })
    }
    if (url.origin === 'https://www.wikidata.org' && url.searchParams.get('ids')?.startsWith('Q11')) {
      const id = url.searchParams.get('ids')
      return route.fulfill({
        json: {
          entities: { [id]: { labels: { 'zh-tw': { value: id === 'Q1101' ? '甲歌手' : '乙歌手' } } } },
        },
      })
    }
    if (url.origin === 'https://zh.wikipedia.org')
      return route.fulfill({
        json: {
          query: {
            pages: [
              { title: '測試演員', ns: 0, pageprops: { wikibase_item: 'Q888' }, pageimage: 'Example.jpg' },
            ],
          },
        },
      })
    if (url.origin === 'https://www.wikidata.org')
      return route.fulfill({
        json: {
          entities: { Q888: { labels: { 'zh-tw': { value: '繁體人物' }, en: { value: 'Example Actor' } } } },
        },
      })
    if (url.origin === 'https://commons.wikimedia.org')
      return route.fulfill({
        json: {
          query: {
            pages: [
              {
                imageinfo: [
                  {
                    url: 'https://upload.wikimedia.org/wikipedia/commons/a/ab/Example.jpg',
                    thumburl:
                      'https://thumb.wikimedia.org/wikipedia/commons/thumb/a/ab/Example.jpg/1280px-Example.jpg',
                    descriptionurl: 'https://commons.wikimedia.org/wiki/File:Example.jpg',
                    extmetadata: {
                      Artist: { value: '<b>Example Author</b>' },
                      LicenseShortName: { value: 'CC0 1.0' },
                    },
                  },
                ],
              },
            ],
          },
        },
      })
    if (url.origin === 'https://thumb.wikimedia.org')
      return route.fulfill({
        contentType: 'image/jpeg',
        body: await pattern(240, 180).jpeg().toBuffer(),
      })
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
    if (req.postDataJSON()?.op === 'edit') assert.ok(!Object.hasOwn(req.postDataJSON().payload, 'reviewed'))
    if (failOnce && req.postDataJSON()?.payload?.details?.qid === 'Q1103') {
      failOnce = false
      return route.fulfill({ status: 409, json: { error: 'INVALID' } })
    }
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
  const manualQid = page.getByLabel('Wikidata QID（選填）')
  await manualQid.fill('Q0')
  assert.equal(await manualQid.evaluate(input => input.checkValidity()), false)
  await manualQid.fill('')
  assert.equal(await manualQid.evaluate(input => input.checkValidity()), true)
  await page.locator('select[name=group]').selectOption({ index: 1 })
  assert.equal(await page.locator('[name=license],[name=credit],[name=evidence],[name=rights]').count(), 0)
  for (const [name, value] of Object.entries({
    name: '測試人物',
    source: 'https://example.org/source',
    url: 'https://example.org/photo',
    author: 'example',
  })) {
    await page.locator('input[name=' + name + ']').fill(value)
  }
  const previewImage = page.getByAltText('題目最終裁切預覽')
  const upload = page.locator('input[type=file]')
  const buffer = await pattern(200, 300).png().toBuffer()
  async function checkPan(label, channel, expectedZoom) {
    const slider = page.getByLabel(label)
    const center = async () => {
      const src = await previewImage.getAttribute('src')
      const { data, info } = await sharp(Buffer.from(src.split(',')[1], 'base64'))
        .raw()
        .toBuffer({ resolveWithObject: true })
      return data[
        (Math.floor(info.height / 2) * info.width + Math.floor(info.width / 2)) * info.channels + channel
      ]
    }
    async function move(key) {
      const before = await previewImage.getAttribute('src')
      await slider.press(key)
      await page.waitForFunction(
        (previous) => document.querySelector('.qa-editor img')?.src !== previous,
        before,
      )
    }
    await move('Home')
    const start = await center()
    await move('End')
    assert.ok((await center()) - start > 25, label + ' should shift the crop')
    assert.equal(await page.getByLabel('放大').inputValue(), expectedZoom)
  }
  await upload.setInputFiles({
    name: 'square.png',
    mimeType: 'image/png',
    buffer: await pattern(200, 200).png().toBuffer(),
  })
  await checkPan('左右位置', 0, '125')
  await checkPan('上下位置', 1, '125')
  await upload.setInputFiles({ name: 'test.png', mimeType: 'image/png', buffer })
  await page.getByText('放大 100%', { exact: true }).waitFor()
  await checkPan('上下位置', 1, '100')
  await checkPan('左右位置', 0, '125')
  const beforeReset = await previewImage.getAttribute('src')
  await click('重設裁切')
  await page.waitForFunction(
    (previous) => document.querySelector('.qa-editor img')?.src !== previous,
    beforeReset,
  )
  assert.equal(await page.getByLabel('左右位置').inputValue(), '50')
  assert.equal(await page.getByLabel('上下位置').inputValue(), '50')
  await checkPan('左右位置', 0, '125')
  const submittedCrop = await previewImage.getAttribute('src')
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
  await page.getByRole('button', { name: '核准上架' }).waitFor()
  await page.locator('img').evaluate((image) => image.decode())
  assert.equal(await previewImage.getAttribute('src'), submittedCrop)
  assert.equal(await page.getByRole('checkbox').count(), 0)
  assert.equal(await page.getByLabel('審核備註或原因（選填）').inputValue(), '')
  await click('核准上架')
  await page.getByText('還差 14 位').waitFor()
  await fits()
  await click('正式題庫')
  await page.getByText('測試人物').waitFor()
  await page.setViewportSize({ width: 390, height: 844 })
  await fits()
  await page.getByRole('row').filter({ hasText: '測試人物' }).getByRole('button', { name: '查看' }).click()
  await click('編輯資料')
  const editEnglish = page.locator('input[name=english]')
  await editEnglish.fill('Discard')
  await click('取消編輯')
  await click('編輯資料')
  assert.equal(await editEnglish.inputValue(), '')
  await editEnglish.fill('Corrected')
  await fits()
  assert.equal(await page.locator('.qa-editor input[type=checkbox]').count(), 0)
  await click('儲存變更')
  await page.locator('.qa-editor p').filter({ hasText: 'Corrected' }).waitFor()
  assert.equal(await previewImage.getAttribute('src'), submittedCrop)
  await click('返回列表')
  const operations = page.locator('tbody tr td:last-child')
  assert.deepEqual(await operations.allInnerTexts(), ['查看', '查看', '查看'])
  assert.equal(await operations.getByRole('button').count(), 3)
  for (const name of ['舊題1', '舊題2']) {
    await page.getByRole('row').filter({ hasText: name }).getByRole('button', { name: '查看' }).click()
    const preview = page.getByRole('dialog', { name })
    await preview.getByRole('button', { name: '返回列表' }).click()
    await preview.waitFor({ state: 'hidden' })
  }
  assert.equal(await page.locator('input[type=date]').count(), 0)
  const sort = page.getByRole('button', { name: /新增時間/ })
  const names = page.locator('tbody th')
  assert.equal(await names.first().innerText(), '測試人物')
  await sort.click()
  assert.equal(await names.last().innerText(), '測試人物')
  await sort.click()
  assert.equal(await names.first().innerText(), '測試人物')
  await sort.click()
  await page.getByRole('combobox', { name: '分類' }).selectOption({ index: 1 })
  const status = page.getByRole('combobox', { name: '狀態' })
  await status.selectOption('enabled')
  await checkReturn('正式題庫')
  assert.equal(await status.inputValue(), 'enabled')
  await page.getByLabel('全選篩選結果').check()
  await status.selectOption('disabled')
  await page.getByText('共 0 筆 · 已選 0 筆').waitFor()
  await status.selectOption('enabled')
  assert.equal(await page.locator('th[aria-sort]').getAttribute('aria-sort'), 'ascending')
  await page.getByLabel('全選篩選結果').check()
  await click('批次停用')
  await click('確認停用')
  await page.getByText('目前沒有符合的題目。').waitFor()
  await status.selectOption('disabled')
  await page.locator('tbody').getByText('停用', { exact: true }).waitFor()
  await page.getByLabel('選取 測試人物').check()
  await click('批次啟用')
  await page.getByLabel(/已逐一複核/).check()
  await click('確認啟用')
  await page.getByText('目前沒有符合的題目。').waitFor()
  await click('清除篩選')
  assert.equal(await status.inputValue(), '')
  await page.locator('tbody tr').filter({ hasText: '測試人物' }).getByText('啟用', { exact: true }).waitFor()
  await click('從維基百科匯入')
  await page.getByLabel('維基百科人物網址').fill('https://zh.wikipedia.org/zh-tw/測試演員')
  await click('讀取人物資料')
  const field = (name) => page.locator('input[name=' + name + ']')
  await field('qid').waitFor()
  assert.equal(await field('qid').inputValue(), 'Q888')
  assert.equal(await field('name').inputValue(), '繁體人物')
  assert.equal(await field('english').inputValue(), 'Example Actor')
  await page.locator('select[name=group]').selectOption({ index: 1 })
  await click('使用維基百科圖片')
  await page.getByAltText('題目最終裁切預覽').waitFor()
  await checkPan('左右位置', 0, '100')
  await checkPan('上下位置', 1, '125')
  assert.equal(await field('author').inputValue(), 'Example Author')
  await fits()
  await click('自行上傳')
  for (const key of ['author', 'source', 'url']) assert.equal(await field(key).inputValue(), '')
  await page.locator('input[type=file]').setInputFiles({ name: 'manual.png', mimeType: 'image/png', buffer })
  await page.getByAltText('題目最終裁切預覽').waitFor()
  assert.equal(await field('qid').inputValue(), 'Q888')
  await click('使用維基百科圖片')
  await page.getByAltText('題目最終裁切預覽').waitFor()
  await click('送出審核')
  await click('待審核 1')
  await page.getByText('繁體人物', { exact: true }).waitFor()
  const pendingTable = page.getByRole('table', { name: '待審核題目' })
  assert.deepEqual(await pendingTable.locator('tbody button').allTextContents(), ['查看'])
  await db.query(
    `
    INSERT INTO public.question_submissions(state,details,photo)
    SELECT 'pending',details||jsonb_build_object('name','批次人物','qid','Q889'),$1
    FROM public.question_submissions WHERE details->>'qid'='Q888'
  `,
    [await pattern(130, 130).webp().toBuffer()],
  )
  await click('重新整理')
  await click('待審核 2')
  await page.getByLabel('全選待審核結果').check()
  await click('批次拒絕')
  await page.getByLabel('共用拒絕原因（選填）').fill('重新確認')
  await click('取消並返回列表')
  await click('批次審核通過')
  await page.getByRole('img', { name: '繁體人物' }).waitFor()
  assert.equal(await page.getByRole('checkbox').count(), 0)
  await click('確認通過 2 筆')
  await page.getByText('已通過 2 筆題目。').waitFor()
  await db.exec(`
    INSERT INTO public.question_submissions(state,details,photo)
    SELECT 'pending',details||jsonb_build_object('name','退回測試'||n),a.png
    FROM public.question_submissions s JOIN public.game_image_assets a ON a.id=s.game_image_id CROSS JOIN generate_series(1,2) n
    WHERE details->>'qid'='Q888'
  `)
  await click('重新整理')
  await click('待審核 2')
  await page.getByLabel('全選待審核結果').check()
  await click('批次拒絕')
  await page.getByLabel('共用拒絕原因（選填）').fill('圖片不清楚')
  await click('確認拒絕 2 筆')
  await page.getByText('已退回 2 筆題目。').waitFor()
  await click('草稿與退回')
  await click('查看')
  await page.getByText('原因 · 圖片不清楚').waitFor()
  await click('批次維基百科匯入')
  await page.getByLabel(/人物名單/).fill('甲歌手\n乙歌手\n甲歌手\n找不到')
  await page.getByRole('combobox', { name: '統一分組' }).selectOption({ index: 1 })
  await click('批次查詢')
  await page.getByText('查無條目，請修改人名再查詢。').waitFor()
  const entries = page.locator('.batch-entry')
  assert.equal(await entries.count(), 3)
  await entries.nth(0).getByRole('img').waitFor()
  await entries.nth(1).getByRole('combobox').selectOption('Q1103')
  await entries
    .nth(1)
    .locator('input[type=file]')
    .setInputFiles({ name: 'manual.png', mimeType: 'image/png', buffer })
  for (const [label, value] of [
    ['作者', '測試者'],
    ['來源頁面', 'https://example.org/page'],
    ['原始圖片網址', 'https://example.org/manual'],
  ]) {
    await entries.nth(1).getByLabel(label, { exact: true }).fill(value)
  }
  await entries.nth(1).getByRole('img').waitFor()
  await fits()
  await click('批次送審 2 筆')
  await page.getByText(/本次已送審 1 筆/).waitFor()
  await page.getByText(/請檢查圖片、來源/).waitFor()
  await click('批次送審 1 筆')
  await page.getByText('已送審', { exact: true }).nth(1).waitFor()
  assert.equal(await page.getByText('已送審', { exact: true }).count(), 2)
  await click('待審核 2')
  assert.equal(await pendingTable.locator('tbody tr').count(), 2)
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
