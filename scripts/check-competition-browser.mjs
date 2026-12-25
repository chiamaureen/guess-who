import assert from 'node:assert/strict'
import { applyCompetitionMigration, seedTiedRegulation } from '../supabase/tests/competition-migration.mjs'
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
  fixture = await startBrowserFixture({ gamePeople: 31, port: 0, origin: base.origin })
  await applyCompetitionMigration(fixture.database, { afterTracked: true })
  // Keep 15 additional fixture people unavailable until the rematch retry.
  await fixture.database.exec('UPDATE public.celebrities SET is_approved=false WHERE right(id::text,12)::int > 16')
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
    if (!response.ok()) console.log('Fixture response', url.pathname, response.status(), response.headers()['retry-after'])
    if (req.method() === 'POST' && url.pathname.endsWith('/create-room') && response.ok()) {
      created.push((await response.json()).data.room.code)
      if (created.length === 1) return route.abort()
    }
    return route.fulfill({ response })
  }
  await page.route('**/*', intercept)
  await page.goto(base.href)
  await page.getByRole('link', { name: '建立房間', exact: true }).click({ timeout: 2000 })
  assert.equal(await page.getByRole('checkbox').count(), 0)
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
  await page.getByText('共 16 位不同人物，可排出三回合。').waitFor()
  await fixture.database.exec('UPDATE public.celebrities SET is_approved=false WHERE id IN (SELECT id FROM public.celebrities WHERE is_approved LIMIT 2)')
  await page.getByRole('button', { name: '檢查題庫容量' }).click()
  await page.getByText('尚有 14 位不同人物，至少需要 15 位。').waitFor()
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await fixture.database.exec('UPDATE public.celebrities SET is_approved=true WHERE right(id::text,12)::int <= 16')
  const display = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  display.setDefaultTimeout(15000)
  await display.addInitScript(() => {
    window.flips = []
    document.addEventListener('animationstart', event => {
      const item = event.target.closest('li')
      if (item?.closest('[aria-label="本回合主題"]')) window.flips.push([...item.parentElement.children].indexOf(item))
    })
  })
  await display.route('**/*', intercept)
  const invite = await page.getByLabel('公共螢幕邀請連結').inputValue()
  assert.equal(invite, new URL('#/join?code=' + created[0] + '&display=1', base).href)
  await display.goto(invite)
  assert.equal(await display.getByLabel('房間代碼').inputValue(), created[0])
  assert.equal(await display.getByLabel('你的暱稱').count(), 0)
  await display.getByRole('button', { name: '連接螢幕' }).click()
  await display.getByText('公共螢幕已配對', { exact: true }).waitFor()
  await page.getByText('公共螢幕已配對', { exact: true }).waitFor({ timeout: 15000 })
  // Start just after a display poll to sample the long end of the wait.
  await display.waitForResponse(r => r.url().endsWith('/get-room-state') && r.ok() && r.request().method() === 'POST', { timeout: 85000 })
  await page.getByLabel('A 隊名稱').fill('台北')
  await page.getByLabel('B 隊名稱').fill('新竹')
  const savedAt = performance.now()
  await page.getByRole('button', { name: '儲存隊名' }).click()
  await display.getByText('台北', { exact: true }).waitFor({ timeout: 85000 })
  console.log('Host save to visible team name (ms)', Math.round(performance.now() - savedAt))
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
  const board = browserPage => browserPage.getByRole('region', { name: '主題選擇' })
  await board(page).waitFor()
  assert.equal(await board(display).getByRole('button').count(), 0)
  const firstTurn = await board(page).getByRole('heading').innerText()
  assert.equal(await board(display).getByRole('heading').innerText(), firstTurn)
  await board(page).getByRole('button', { name: /國外演員/ }).click()
  await board(page).getByText('本回合已選').waitFor()
  assert.notEqual(await board(page).getByRole('heading').innerText(), firstTurn)
  assert.ok(await board(page).getByRole('button', { name: /國外演員/ }).isDisabled())
  await board(page).getByRole('button', { name: /台灣演員/ }).click()
  const reveal = display.getByRole('region', { name: '本回合主題' })
  const cards = reveal.getByRole('listitem')
  await reveal.getByText('等待主持人出題').waitFor({ timeout: 85000 })
  const titles = await cards.locator('strong').allTextContents()
  const random = await board(page).locator('button').filter({ hasText: '系統抽選' }).locator('strong').innerText()
  assert.deepEqual(titles, ['國外演員', '台灣演員', random])
  const sources = await cards.allTextContents()
  assert.ok(sources[0].includes(firstTurn.includes('桃園') ? '桃園' : '新竹'))
  assert.ok(sources[1].includes(firstTurn.includes('桃園') ? '新竹' : '桃園'))
  assert.match(sources[2], /系統隨機/)
  assert.deepEqual(await display.evaluate(() => window.flips), [0, 1, 2])
  assert.equal(await display.locator('audio,video').count(), 0)
  assert.equal(await page.getByRole('region', { name: '本回合主題' }).count(), 0)
  await display.reload()
  await reveal.getByText('等待主持人出題').waitFor({ timeout: 85000 })
  assert.deepEqual(await cards.locator('strong').allTextContents(), titles)
  assert.deepEqual(await display.evaluate(() => window.flips), [])
  assert.equal(await reveal.evaluate(el => el.getAnimations({ subtree: true }).length), 0)
  await page.reload()
  await board(page).getByRole('heading', { name: /雙方已選定/ }).waitFor({ timeout: 85000 })
  assert.equal(await board(page).getByText('本回合已選').count(), 2)
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  const stage = display.getByRole('region', { name: '當前題目' })
  const present = page.getByRole('button', { name: '出題', exact: true })
  assert.equal(await display.getByRole('button', { name: '出題', exact: true }).count(), 0)
  const deadline = async () => (await fixture.database.query(
    'SELECT deadline::text AS value FROM public.competition_plan WHERE question_id IS NOT NULL')).rows[0].value
  let failPhoto = true
  let release
  const gate = new Promise(resolve => { release = resolve })
  await display.route('**/competition-image', async route => {
    if (route.request().method() === 'POST') {
      await gate
      if (failPhoto) {
        failPhoto = false
        return route.fulfill({ status: 200, body: Buffer.from('undecodable'), headers: {
          'access-control-allow-origin': base.origin, 'content-type': 'image/png',
          'access-control-expose-headers': 'X-Topic, X-Display-Receipt',
          'x-topic': 'fixture', 'x-display-receipt': 'invalid',
        } })
      }
    }
    return route.fallback()
  })
  await present.click()
  const answer = page.getByText(/正確答案：隔離測試人物/)
  await answer.waitFor()
  await stage.getByText('正在載入照片…').waitFor({ timeout: 85000 })
  const photo = stage.getByRole('img', { name: '本題照片' })
  assert.equal(await photo.count(), 0)
  assert.equal(await stage.getByRole('heading', { level: 2 }).count(), 0)
  assert.equal(await deadline(), null)
  await page.getByText('等待公共螢幕就緒').waitFor()
  release()
  const retryPhoto = stage.getByRole('button', { name: '重試載入照片' })
  await retryPhoto.waitFor()
  assert.equal(await deadline(), null)
  assert.equal(await stage.getByRole('timer').count(), 0)
  const acknowledged = display.waitForResponse(r => r.url().endsWith('/display-ready') && r.request().method() === 'POST' && r.ok(), { timeout: 85000 })
  await retryPhoto.click()
  await photo.waitFor({ timeout: 85000 })
  const topic = await stage.getByRole('heading', { level: 2 }).innerText()
  assert.ok(titles.includes(topic))
  assert.equal(await stage.getByText('0 分', { exact: true }).count(), 2)
  assert.ok(await photo.evaluate(img => img.getBoundingClientRect().top >= 0 && img.getBoundingClientRect().bottom <= innerHeight))
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  assert.doesNotMatch(await display.locator('body').innerText(), /隔離測試人物|SECRET|PRIVATE|正確答案/)
  assert.ok(await photo.evaluate(img => img.src.startsWith('blob:') && img.naturalWidth > 0))
  await stage.getByRole('timer').waitFor()
  await acknowledged
  const fixed = await deadline()
  assert.ok(fixed)
  await display.context().setOffline(true)
  await display.context().setOffline(false)
  assert.equal(await deadline(), fixed)
  const original = await answer.innerText()
  await page.reload()
  await answer.waitFor({ timeout: 85000 })
  assert.equal(await answer.innerText(), original)
  await display.reload()
  await photo.waitFor({ timeout: 85000 })
  assert.equal(await stage.getByRole('heading', { level: 2 }).innerText(), topic)
  assert.deepEqual(await display.evaluate(() => window.flips), [])
  assert.equal(await deadline(), fixed)
  for (const client of [display, page]) {
    await client.getByText('時間到，等待主持人判定').waitFor({ timeout: 85000 })
    assert.equal(await client.getByRole('timer').count(), 0)
    assert.equal(await client.getByText('0 分', { exact: true }).count(), 2)
  }
  assert.equal(await deadline(), fixed)
  assert.equal(await photo.isVisible(), true)
  assert.doesNotMatch(await display.locator('body').innerText(), /隔離測試人物|正確答案/)
  assert.equal((await fixture.database.query('SELECT count(*)::int AS n FROM public.host_question_history')).rows[0].n, 1)
  const judgeA = page.getByRole('button', { name: 'A · 桃園答對' })
  for (const name of ['A · 桃園答對', 'B · 新竹答對', '無人答對']) {
    assert.equal(await display.getByRole('button', { name }).count(), 0)
    const box = await page.getByRole('button', { name }).boundingBox()
    assert.ok(box && box.height >= 48 && box.x >= 0 && box.x + box.width <= 390)
  }
  await judgeA.click()
  for (const client of [page, display]) {
    await client.getByText('A · 桃園答對，獲得 1 分', { exact: true }).waitFor({ timeout: 85000 })
    assert.equal(await client.getByText(original, { exact: true }).count(), 1)
    assert.equal(await client.getByText('1 分', { exact: true }).count(), 1)
    assert.equal(await client.getByText('0 分', { exact: true }).count(), 1)
    assert.equal(await client.getByText('時間到，等待主持人判定').count(), 0)
  }
  assert.equal(await judgeA.count(), 0)
  await display.reload()
  await display.getByText(original, { exact: true }).waitFor({ timeout: 85000 })
  assert.equal(await display.getByText('1 分', { exact: true }).count(), 1)
  const edit = page.getByRole('button', { name: '重新判定' })
  assert.equal(await display.getByRole('button', { name: '重新判定' }).count(), 0)
  await edit.click()
  assert.ok(await judgeA.isDisabled())
  await page.getByRole('button', { name: '取消更正' }).click()
  for (const [choice, result, scores] of [
    ['B · 新竹答對', 'B · 新竹答對，獲得 1 分', ['0 分','1 分']],
    ['無人答對', '無人答對，雙方不加分', ['0 分','0 分']],
  ]) {
    await edit.click()
    await page.getByRole('button', { name: choice, exact: true }).click()
    for (const client of [page, display]) {
      await client.getByText(result, { exact: true }).waitFor({ timeout: 85000 })
      assert.deepEqual(await client.getByRole('region', { name: '當前題目' }).getByText(/^\d+ 分$/).allTextContents(), scores)
      assert.equal(await client.getByText(original, { exact: true }).count(), 1)
    }
  }
  await page.reload()
  await page.getByText('無人答對，雙方不加分').waitFor({ timeout: 85000 })
  assert.equal(await page.getByText('0 分', { exact: true }).count(), 2)
  assert.equal(await display.getByRole('button', { name: '下一題' }).count(), 0)
  await page.getByRole('button', { name: '下一題', exact: true }).click()
  for (const client of [page, display]) {
    await client.getByRole('heading', { name: '第 1 回合 ／ 第 2 題，共 5 題' }).waitFor({ timeout: 85000 })
    assert.equal(await client.getByRole('button', { name: '下一題' }).count(), 0)
    assert.equal(await client.getByText(original, { exact: true }).count(), 0)
  }
  await photo.waitFor({ timeout: 85000 })
  assert.deepEqual(await display.evaluate(() => window.flips), [])
  assert.equal((await fixture.database.query('SELECT count(*)::int AS n FROM public.host_question_history')).rows[0].n, 2)
  // Isolate the tied last-question boundary; full regulation is exercised by the API suite.
  await fixture.database.exec(`
    UPDATE public.rooms SET current_question=15;
    UPDATE public.competition_matches SET selection_round=3;
    UPDATE public.competition_plan SET round_number=3,position=5,deadline=now(),verdict='none',revision=1
      WHERE position=2 AND question_id IS NOT NULL;`)
  await seedTiedRegulation(fixture.database)
  await page.reload()
  await page.getByRole('button', { name: '確認正規賽結果並鎖定比分' }).click({ timeout: 85000 })
  const startSudden = '王牌就位，開始驟死賽'
  await display.getByText('正規賽平手，請兩隊各派一位王牌').waitFor({ timeout: 85000 })
  assert.equal(await display.getByRole('button', { name: startSudden }).count(), 0)
  const readyForSudden = display.waitForResponse(r => r.url().endsWith('/display-ready') && r.request().method() === 'POST' && r.ok(), { timeout: 85000 })
  await page.getByRole('button', { name: startSudden }).click()
  await display.getByRole('heading', { name: '驟死賽 ／ 第 1 題' }).waitFor({ timeout: 85000 })
  await readyForSudden
  await judgeA.click()
  await edit.click()
  await page.getByRole('button', { name: 'B · 新竹答對' }).click()
  await page.getByRole('button', { name: '確認勝隊並結束驟死賽' }).click()
  for (const client of [page, display]) {
    await client.getByRole('heading', { name: '新竹贏得驟死賽' }).waitFor({ timeout: 85000 })
    assert.equal(await client.getByRole('button', { name: '重新判定' }).count(), 0)
  }
  for (const client of [page, display]) {
    await client.reload()
    const table = client.getByRole('table', { name: '各回合戰績' })
    await table.waitFor({ timeout: 85000 })
    assert.deepEqual(await table.locator('tbody tr, tfoot tr').evaluateAll(rows =>
      rows.map(row => [...row.cells].map(cell => cell.textContent))), [
      ['第 1 回合','2','2','1'], ['第 2 回合','2','2','1'], ['第 3 回合','2','2','1'],
      ['驟死賽','0','1','0'], ['合計','6','7','3'],
    ])
    assert.ok(await client.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  }
  assert.equal(await display.getByRole('button', { name: '關閉房間' }).count(), 0)
  const again = page.getByRole('button', { name: '再玩一場' })
  assert.equal(await display.getByRole('button', { name: '再玩一場' }).count(), 0)
  const displayUrl = display.url()
  await again.click()
  await page.getByText(/尚有 0 位不同人物/).waitFor()
  assert.ok(await page.getByRole('table', { name: '各回合戰績' }).isVisible())
  await fixture.database.exec('UPDATE public.celebrities SET is_approved=true')
  await again.click()
  for (const client of [page, display]) {
    await client.getByRole('heading', { name: '雙隊競賽 · 第 2 場' }).waitFor({ timeout: 85000 })
    await client.getByText('公共螢幕已配對', { exact: true }).waitFor()
    await board(client).waitFor()
    assert.equal(await client.getByRole('table', { name: '各回合戰績' }).count(), 0)
  }
  assert.equal(display.url(), displayUrl)
  assert.equal(await page.getByLabel('A 隊名稱').inputValue(), '桃園')
  assert.equal(await page.getByLabel('B 隊名稱').inputValue(), '新竹')
  assert.equal((await fixture.database.query('SELECT count(*)::int n FROM public.host_question_history')).rows[0].n, 16)
  await page.getByRole('button', { name: '關閉房間', exact: true }).click()
  await page.getByRole('button', { name: '確認關閉房間' }).click()
  // Repeated reloads can exhaust the shared read budget. Allow a minute for Retry-After plus two polls.
  await Promise.all([page, display].map(client =>
    client.getByRole('heading', { name: '房間已結束' }).waitFor({ timeout: 85000 })))
  console.log('PASS isolated 390px host and desktop display: retry, capacity, pairing, team names, reconnect, topic choices, deadline, verdict, corrections, manual advance, sudden death, final standings, rematch, close')
} finally {
  await browser?.close()
  await fixture?.close()
  await server.close()
}
