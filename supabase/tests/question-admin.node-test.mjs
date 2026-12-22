import { test } from 'node:test'
import assert from 'node:assert/strict'
import sharp from 'sharp'
import { createGameFixture } from './game-fixture.mjs'

test('admin grants, revision checks, atomic review, deduplication and non-destructive disable', async (t) => {
  const { database: db } = await createGameFixture()
  t.after(() => db.close())
  const actor = crypto.randomUUID()
  const call = (op, payload = {}, role = 'service_role') =>
    db.transaction(async (tx) => {
      await tx.exec('SET LOCAL ROLE ' + role)
      return (
        await tx.query('select public.question_admin_action($1,$2,$3) data', [
          actor,
          op,
          JSON.stringify(payload),
        ])
      ).rows[0].data
    })
  await assert.rejects(call('list'), /DENIED/)
  await db.query('insert into public.question_admins values ($1)', [actor])
  for (const role of ['anon', 'authenticated'])
    await assert.rejects(call('list', {}, role), /permission denied/)
  const group = (await call('list')).groups[0]
  const photo = (
    await sharp({ create: { width: 64, height: 64, channels: 3, background: 'red' } })
      .webp()
      .toBuffer()
  ).toString('base64')
  const details = {
    group: group.id,
    name: '測試',
    qid: 'Q999',
    source: 'https://example.org/source',
    url: 'https://example.org/photo',
    author: 'test',
  }
  await assert.rejects(call('submit', { details, photo: 'AAAA' }))
  const { id } = await call('draft', { details, photo })
  assert.equal(await call('photo', { id, revision: 1 }), photo)
  await call('submit', { id, revision: 1, details })
  const review = { id, revision: 2, reviewed: true }
  await assert.rejects(call('reject', { ...review, note: 'a'.repeat(501) }), /INVALID/)
  await assert.rejects(call('approve', { ...review, reviewed: false }), /INVALID/)
  await call('reject', { ...review, note: '' })
  await assert.rejects(call('approve', review), /STALE/)
  await call('submit', { id, revision: 3, details })
  await call('approve', { ...review, revision: 4 })
  assert.equal((await call('list')).groups[0].count, 1)
  const published = (await db.query('select image_license,image_attribution from public.celebrities')).rows[0]
  assert.equal(published.image_license, '詳見來源頁面')
  assert.ok(published.image_attribution.includes(details.source))
  const duplicate = await call('submit', { details, photo })
  await assert.rejects(call('approve', { ...review, ...duplicate, revision: 1 }), /DUPLICATE/)
  await call('disable', { ...review, revision: 5 })
  assert.equal((await call('list')).groups[0].count, 0)
  await call('restore', { ...review, revision: 6 })
  const { events } = await call('list')
  assert.equal(events.length, 8)
  assert.ok(events.every((event) => event.note === ''))
  assert.equal((await db.query('select * from public.game_image_assets')).rows.length, 1)
  // A previously approved import and an unreviewed import share the same category.
  await db.exec(`
    INSERT INTO public.celebrities(id,name_zh,subject_type,image_url,image_source,image_author,image_license,image_attribution,is_approved)
    SELECT ('ffffffff-ffff-4fff-8fff-fffffffffff'||n)::uuid,'舊人物'||n,subject_type,image_url,image_source,image_author,image_license,image_attribution,n=1
      FROM public.celebrities CROSS JOIN generate_series(1,2) n WHERE wikidata_id='Q999';
    INSERT INTO public.game_image_assets(celebrity_id,png,is_approved)
      SELECT p.id,a.png,true FROM public.celebrities p CROSS JOIN public.game_image_assets a WHERE p.name_zh LIKE '舊人物%';
  `)
  const catalog = async () => (await call('list')).catalog
  const initial = await catalog()
  assert.equal(initial.length, 3)
  assert.equal(initial.find((p) => p.submission === id).categories[0], group.category)
  const active = initial.filter((p) => p.active)
  assert.equal(active.length, 2)
  const old = initial.find((p) => !p.active)
  assert.equal(old.canEnable, false)
  await assert.rejects(call('bulkEnable', { rows: [old], reviewed: true }), /INVALID/)
  await assert.rejects(call('bulkDisable', { rows: [] }), /INVALID/)
  await assert.rejects(call('bulkDisable', { rows: [...active, active[0]] }), /STALE/)
  assert.deepEqual(await catalog(), initial)
  await call('bulkDisable', { rows: active })
  const disabled = await call('list')
  assert.equal(disabled.groups[0].count, 0)
  assert.equal(disabled.items.find((i) => i.id === id).state, 'disabled')
  assert.ok(disabled.catalog.every((p) => !p.active))
  const rows = disabled.catalog.filter((p) => p.canEnable)
  assert.equal(rows.length, 2)
  await assert.rejects(call('bulkEnable', { rows }), /INVALID/)
  await assert.rejects(call('bulkEnable', { rows: active, reviewed: true }), /STALE/)
  await call('bulkEnable', { rows, reviewed: true })
  const restored = await call('list')
  assert.equal(restored.groups[0].count, 1)
  assert.equal(restored.catalog.filter((p) => p.active).length, 2)
  assert.equal(restored.events.filter((e) => e.action.startsWith('bulk')).length, 4)
  assert.equal(restored.items.find((i) => i.id === id).revision, 9)
  await call('submit', { details: { ...details, group: '20000000-0000-4000-8000-000000000008' }, photo })
  await assert.rejects(call('submit', { details: { ...details, source: '' }, photo }), /INVALID/)
})

import { handleAdmin } from '../functions/question-admin/handler.ts'
test('admin endpoint authenticates origin, key and user and ignores caller-supplied actor', async () => {
  const origin = 'https://example.org'
  const deps = {
    origins: [origin],
    keys: ['fixture'],
    identify: async (token) => (token === 'valid' ? 'verified' : undefined),
    execute: async (actor) => actor,
  }
  const call = (
    headers = {},
    body = JSON.stringify({ op: 'list', actor_id: 'spoof', payload: { actor_id: 'spoof' } }),
  ) =>
    handleAdmin(
      new Request(origin, {
        method: 'POST',
        headers: {
          origin,
          apikey: 'fixture',
          authorization: 'Bearer valid',
          'content-type': 'application/json',
          ...headers,
        },
        body,
      }),
      deps,
    )
  assert.equal((await call({ origin: 'https://invalid.example' })).status, 403)
  assert.equal((await call({ apikey: 'wrong' })).status, 401)
  assert.equal((await call({ authorization: 'Bearer fake' })).status, 401)
  assert.equal((await call({}, 'x'.repeat(440001))).status, 413)
  assert.deepEqual(await (await call()).json(), { data: 'verified' })
})
