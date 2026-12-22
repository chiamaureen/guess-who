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
  const review = { id, revision: 2, note: 'review', reviewed: true }
  await assert.rejects(call('approve', { ...review, reviewed: false }), /INVALID/)
  await call('reject', review)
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
  assert.equal((await call('list')).events.length, 8)
  assert.equal((await db.query('select * from public.game_image_assets')).rows.length, 1)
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
