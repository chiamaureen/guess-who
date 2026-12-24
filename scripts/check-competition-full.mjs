import assert from 'node:assert/strict'
import { createServer } from 'vite'
import { startBrowserFixture } from '../supabase/tests/browser-fixture.mjs'
import { applyCompetitionMigration } from '../supabase/tests/competition-migration.mjs'

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? 'playwright')
const api = 'https://abcdefghijklmnopqrst.supabase.co'
const server = await createServer({ envFile: false, server: { host: '127.0.0.1', port: 0, hmr: false },
  define: {
    'import.meta.env.VITE_ENABLE_COMPETITION': JSON.stringify('true'),
    'import.meta.env.VITE_SUPABASE_URL': JSON.stringify(api),
    'import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY': JSON.stringify('sb_publishable_fixture'),
  },
})
let fixture, browser
try {
  await server.listen()
  const base = new URL(server.resolvedUrls.local[0])
  fixture = await startBrowserFixture({ gamePeople: 33, port: 0, origin: base.origin })
  await applyCompetitionMigration(fixture.database, { afterTracked: true })
  // Set up eight overlapping groups before play. No state edits during the match.
  await fixture.database.exec(`
    UPDATE public.categories SET is_active=true;
    INSERT INTO public.celebrity_categories SELECT DISTINCT c.id,g.category_id
      FROM public.celebrities c CROSS JOIN public.question_groups g ON CONFLICT DO NOTHING;
    INSERT INTO public.celebrity_question_groups SELECT c.id,g.id FROM public.celebrities c
      CROSS JOIN public.question_groups g ON CONFLICT DO NOTHING`)
  browser = await chromium.launch({ channel: 'chrome', headless: true })
  const host = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true })
  const screen = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  const button = (client, name) => client.getByRole('button', { name, exact: true })
  const heading = (client, name) => client.getByRole('heading', { name, exact: true })
  const board = client => client.getByRole('region', { name: '主題選擇' })
  const stage = client => client.getByRole('region', { name: '當前題目' })
  let leaked = false
  for (const client of [host, screen]) {
    client.setDefaultTimeout(85000)
    await client.route('**/*', async route => {
      const url = new URL(route.request().url())
      if (url.origin === base.origin) return route.continue()
      if (url.origin !== api || !url.pathname.startsWith('/functions/v1/room-system/')) return route.abort()
      const response = await route.fetch({ url: fixture.url + url.pathname, headers: { ...route.request().headers(), origin: base.origin } })
      if (client === screen && response.ok() && response.headers()['content-type']?.startsWith('application/json')) {
        const data = (await response.json()).data
        const q = data?.competition?.question
        if ((q && !q.verdict && q.answer !== undefined) || /60000000-|PRIVATE|SECRET|celebrity_id|hostToken|attribution/.test(JSON.stringify(data))) leaked = true
      }
      if (!response.ok()) console.log('Fixture', url.pathname, response.status())
      return route.fulfill({ response })
    })
  }
  await screen.addInitScript(() => {
    window.flips = []
    window.sound = false
    document.addEventListener('play', () => { window.sound = true }, true)
    document.addEventListener('animationstart', e => {
      const li = e.target.closest('[aria-label="本回合主題"] li')
      if (li) window.flips.push([...li.parentElement.children].indexOf(li))
    })
  })
  await host.goto(base.href)
  await host.getByRole('link', { name: '主持雙隊競賽', exact: true }).click({ timeout: 4000 })
  await button(host, '建立雙隊競賽房間').click()
  const code = await host.locator('.lobby-code').innerText()
  await screen.goto(base.href)
  await screen.getByRole('main').getByRole('link', { name: '配對公共螢幕', exact: true }).click()
  await screen.getByLabel('房間代碼').fill(code)
  await button(screen, '連接螢幕').click()
  await board(host).waitFor()
  await host.getByLabel('A 隊名稱').fill('台北')
  await host.getByLabel('B 隊名稱').fill('新竹')
  await button(host, '儲存隊名').click()
  await screen.getByText('台北', { exact: true }).waitFor()
  const start = await board(host).getByRole('heading').innerText()
  const topics = new Set()
  const answers = new Set()
  const score = [0,0]
  async function play(round, n, winner) {
    const text = round ? `第 ${round} 回合 ／ 第 ${n} 題，共 5 題` : `驟死賽 ／ 第 ${n} 題`
    for (const client of [host, screen]) await heading(client, text).waitFor()
    const answer = await stage(host).getByText(/^正確答案/).innerText()
    assert.ok(!answers.has(answer))
    answers.add(answer)
    await stage(screen).getByRole('img', { name: '本題照片' }).waitFor()
    await stage(screen).getByRole('timer').waitFor()
    const topic = await stage(screen).getByRole('heading', { level: 2 }).innerText()
    assert.equal(await stage(screen).getByRole('button').count(), 0)
    assert.equal(await stage(screen).getByText(answer).count(), 0)
    const choice = ['A · 台北答對','B · 新竹答對','無人答對'][winner]
    const control = button(host, choice)
    const box = await control.boundingBox()
    assert.ok(box && box.height >= 48 && box.x >= 0 && box.x + box.width <= 390)
    await control.tap()
    if (winner < 2) score[winner]++
    await stage(screen).getByText(answer, { exact: true }).waitFor()
    for (const client of [host,screen]) {
      assert.deepEqual(await stage(client).getByText(/^\d+ 分$/).allTextContents(), score.map(v => v + ' 分'))
      assert.ok(await client.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    }
    assert.ok(!leaked)
    console.log('PASS round',round,'question',n,'score',score.join('-'))
    return topic
  }
  for (let round = 1; round <= 3; round++) {
    await board(screen).waitFor()
    const turn = await board(host).getByRole('heading').innerText()
    assert.equal(turn === start, round !== 2)
    const choices = []
    for (let i=0;i<2;i++) {
      const option = board(host).locator('button:enabled').first()
      choices.push(await option.locator('strong').innerText())
      await option.tap()
      if (!i) await board(host).getByText('本回合已選').waitFor()
    }
    const reveal = screen.getByRole('region', { name: '本回合主題' })
    await reveal.getByText('等待主持人出題').waitFor()
    const cards = await reveal.locator('strong').allTextContents()
    assert.deepEqual(cards.slice(0,2), choices)
    assert.equal(new Set(cards).size, 3)
    for (const name of cards) topics.add(name)
    assert.equal(topics.size, Math.min(8, round*3))
    assert.deepEqual(await screen.evaluate(() => window.flips), Array(round).fill([0,1,2]).flat())
    await button(host,'出題').tap()
    const drawn = []
    for (let n=1;n<=5;n++) {
      drawn.push(await play(round,n,[0,1,0,1,2][n-1]))
      if (round===1 && n===2) {
        await screen.context().setOffline(true)
        await screen.context().setOffline(false)
        await host.reload()
        await button(host,'下一題').waitFor()
      }
      await button(host,n<5 ? '下一題' : round<3 ? '進入下一回合選題' : '確認正規賽結果並鎖定比分').tap()
    }
    assert.deepEqual(cards.map(name => drawn.filter(v => v===name).length),[2,2,1])
  }
  await screen.getByText('正規賽平手，請兩隊各派一位王牌').waitFor()
  await button(host,'王牌就位，開始驟死賽').tap()
  for (let i=1;i<=3;i++) {
    await play(0,i,i===3 ? 1 : 2)
    await button(host,i===3 ? '確認勝隊並結束驟死賽' : '驟死賽下一題').tap()
  }
  for (const client of [host,screen]) {
    await heading(client,'新竹贏得驟死賽').waitFor()
    assert.deepEqual(await client.locator('tfoot td').allTextContents(),['6','7','5'])
  }
  assert.equal(await screen.evaluate(() => window.sound || window.flips.length !== 9), false)
  await button(host,'再玩一場').tap()
  for (const client of [host,screen]) await heading(client,'雙隊競賽 · 第 2 場').waitFor()
  assert.equal(answers.size,18)
  assert.equal((await fixture.database.query('SELECT count(DISTINCT celebrity_id)::int n FROM public.host_question_history')).rows[0].n,18)
  console.log('PASS 15 + 3 distinct, three silent reveals, 6–7, same-room rematch')
} finally {
  await browser?.close()
  await fixture?.close()
  await server.close()
}
