import { createAdminFixture } from './admin-fixture.mjs'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import sharp from 'sharp'
import { createGameFixture } from './game-fixture.mjs'

test('admin grants, revision checks, atomic review, deduplication and non-destructive disable', async (t) => {
  const { database: db } = await createAdminFixture()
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
  assert.equal(await call('photo', { id, revision: 5 }), photo)
  await call('disable', { ...review, revision: 5 })
  assert.equal(await call('photo', { id, revision: 6 }), photo)
  assert.equal((await call('list')).groups[0].count, 0)
  await call('restore', { ...review, revision: 6 })
  assert.equal(await call('photo', { id, revision: 7 }), photo)
  await assert.rejects(db.exec('delete from public.game_image_assets'), /foreign key/)
  await assert.rejects(
    db.exec('update public.question_submissions set photo=null where person_id is null'),
    /submission_image_location/,
  )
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

test('batch decisions are atomic, versioned and scoped to pending rows', async (t) => {
  const { database: db } = await createAdminFixture()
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
  const create = async (n) => {
    const photo = (
      await sharp({
        create: { width: 80, height: 80, channels: 3, background: ['red', 'green', 'blue', 'yellow'][n] },
      })
        .webp()
        .toBuffer()
    ).toString('base64')
    const details = {
      group: group.id,
      name: '人物' + n,
      qid: 'Q88' + n,
      author: 'fixture',
      source: 'https://example.org/page',
      url: 'https://example.org/image',
    }
    return { ...(await call('submit', { details, photo })), revision: 1, reviewed: true }
  }
  const a = await create(0),
    b = await create(1),
    c = await create(2),
    d = await create(3)
  await assert.rejects(call('bulkApprove', { rows: [] }), /INVALID/)
  await assert.rejects(call('bulkApprove', { rows: [a, { ...b, reviewed: false }] }), /INVALID/)
  await assert.rejects(call('bulkReject', { rows: [a, { ...b, revision: 2 }] }), /STALE/)
  await assert.rejects(call('bulkReject', { rows: [a, a] }), /STALE/)
  assert.equal((await call('list')).events.length, 4)
  assert.deepEqual(await call('bulkApprove', { rows: [a, b] }), { count: 2 })
  await assert.rejects(call('bulkReject', { rows: [a, c] }), /STALE/)
  assert.deepEqual(await call('bulkReject', { rows: [c, d], note: '請更換圖片' }), { count: 2 })
  const result = await call('list')
  assert.equal(result.catalog.length, 2)
  assert.equal(
    (
      await db.query(`select count(*)::int n from public.question_submissions s
    join public.game_image_assets a on a.id=s.game_image_id and a.celebrity_id=s.person_id
    where s.photo is null`)
    ).rows[0].n,
    2,
  )
  assert.equal(result.items.filter((i) => i.state === 'rejected' && i.reason === '請更換圖片').length, 2)
  assert.equal(result.events.length, 8)
  const duplicate = await create(0)
  const fresh = await create(2)
  await assert.rejects(call('bulkApprove', { rows: [fresh, duplicate] }), /DUPLICATE/)
  assert.equal((await call('list')).catalog.length, 2)
  assert.equal((await call('list')).items.filter((i) => i.state === 'pending').length, 2)
})

test('shared image upgrade rejects mismatches, keeps pending bytes and preserves approved and disabled previews', async (t) => {
  const filename = '20261222040000_shared_game_image.sql'
  const { database: db } = await createGameFixture(undefined, { beforeMigration: filename })
  t.after(() => db.close())
  const sql = await readFile(new URL('../migrations/' + filename, import.meta.url), 'utf8')
  const actor = crypto.randomUUID()
  await db.query('insert into public.question_admins values ($1)', [actor])
  const image = async (background) =>
    sharp({ create: { width: 64, height: 64, channels: 3, background } })
      .webp()
      .toBuffer()
  const photo = await image('red')
  const other = await image('green')
  await db.exec(`
    insert into public.celebrities(name_zh,subject_type,image_url,image_source,image_author,image_license,image_attribution,is_approved)
    select 'fixture'||n,'real_person','https://example.org/a','https://example.org/b','fixture','fixture','fixture',n=1
    from generate_series(1,2) n`)
  await db.query(
    'insert into public.game_image_assets(celebrity_id,png,is_approved) select id,$1,true from public.celebrities',
    [photo],
  )
  await db.query(
    `insert into public.question_submissions(state,details,person_id,photo)
    select case when is_approved then 'approved' else 'disabled' end,'{}',id,$1 from public.celebrities`,
    [other],
  )
  await db.query("insert into public.question_submissions(state,details,photo) values ('pending','{}',$1)", [
    other,
  ])
  await assert.rejects(db.exec(sql), /SHARED_IMAGE_MISMATCH/)
  await db.exec('ROLLBACK')
  await db.query('update public.question_submissions set photo=$1 where person_id is not null', [photo])
  await db.exec(sql)
  const results = await db.query(
    `select state, photo is null shared, game_image_id is not null linked,
    public.question_admin_action($1,'photo',jsonb_build_object('id',id,'revision',1)) as preview
    from public.question_submissions`,
    [actor],
  )
  assert.equal(results.rows.length, 3)
  for (const row of results.rows) {
    assert.equal(row.shared, row.state !== 'pending')
    assert.equal(row.linked, row.shared)
    assert.equal(row.preview, (row.shared ? photo : other).toString('base64'))
  }
})

test('manual submissions accept absent QIDs and still check metadata and duplicates', async t => {
  const { database: db } = await createAdminFixture()
  t.after(() => db.close())
  const actor = crypto.randomUUID()
  await db.query('insert into public.question_admins values ($1)', [actor])
  await db.exec('SET ROLE service_role')
  const call = async (op, payload = {}) => (await db.query(
    'select public.question_admin_action($1,$2,$3) data', [actor, op, JSON.stringify(payload)]
  )).rows[0].data
  const details = { group: (await call('list')).groups[0].id, name: 'No ID',
    source: 'https://example.org/source', url: 'https://example.org/photo', author: 'test' }
  const image = async background => (await sharp({ create: { width: 64, height: 64, channels: 3, background } })
    .webp().toBuffer()).toString('base64')
  const photo = await image('red')
  const draft = await call('draft', { details: { ...details, qid: '' }, photo })
  await call('submit', { id: draft.id, revision: 1, details })
  await call('approve', { id: draft.id, revision: 2, reviewed: true })
  for (const qid of ['Q0', '123', 'Q1x', 123, ['Q1']]) {
    await assert.rejects(call('submit', { details: { ...details, qid }, photo }), /INVALID/)
  }
  await assert.rejects(call('submit', { details: { ...details, author: '' }, photo }), /INVALID/)
  const secondPhoto = await image('blue')
  const approve = async (name, photo, qid) => {
    const { id } = await call('submit', { details: { ...details, name, qid }, photo })
    await call('approve', { id, revision: 1, reviewed: true })
  }
  await assert.rejects(approve(' no id ', secondPhoto), /DUPLICATE/)
  await assert.rejects(approve('Another', photo), /DUPLICATE/)
  await approve('Another', secondPhoto, '  ')
  const people = (await db.query('SELECT id, wikidata_id FROM public.celebrities')).rows
  assert.equal(new Set(people.map(p => p.id)).size, 2)
  assert.ok(people.every(p => p.wikidata_id === null))
  assert.equal((await call('list')).groups[0].count, 2)
})

test('catalog edits update metadata and group atomically without replacing the person or photo', async t => {
  const { database: db } = await createAdminFixture()
  t.after(() => db.close())
  const actor = crypto.randomUUID()
  await db.query('insert into public.question_admins values ($1)', [actor])
  await db.exec('SET ROLE service_role')
  const call = async (op, payload = {}, user = actor) => (await db.query(
    'select public.question_admin_action($1,$2,$3) data', [user, op, JSON.stringify(payload)]
  )).rows[0].data
  const groups = (await call('list')).groups
  const target = groups.find(g => g.category !== groups[0].category)
  const details = { group: groups[0].id, name: '原名', qid: 'Q321', author: 'test',
    source: 'https://example.org/source', url: 'https://example.org/photo' }
  const photo = (await sharp({ create: { width: 64, height: 64, channels: 3, background: 'red' } })
    .webp().toBuffer()).toString('base64')
  const { id } = await call('submit', { details, photo })
  const edit = { id, revision: 2, details: { ...details, group: target.id,
    name: '新名', english: 'New', author: 'Artist', qid: '', source: 'https://example.org/new' } }
  await assert.rejects(call('edit', { ...edit, revision: 1 }), /INVALID/)
  await call('approve', { id, revision: 1, reviewed: true })
  const original = (await call('list')).catalog[0]
  await db.query(`WITH host AS (INSERT INTO public.hosts(credential_hash) VALUES (repeat('a',64)) RETURNING id)
    INSERT INTO public.host_question_history(host_id,celebrity_id) SELECT id,$1 FROM host`, [original.id])
  await db.exec(`INSERT INTO public.celebrities(wikidata_id,name_zh,subject_type,image_url,image_source,image_author,image_license,image_attribution)
    VALUES('Q333','Other','real_person','https://example.org/p','https://example.org/s','fixture','fixture','fixture')`)
  for (const changes of [{ name: ' other ' }, { qid: 'Q333' }]) {
    await assert.rejects(call('edit', { ...edit, details: { ...edit.details, ...changes } }), /DUPLICATE/)
  }
  await assert.rejects(call('edit', edit, crypto.randomUUID()), /DENIED/)
  await assert.rejects(call('edit', { ...edit, photo }), /INVALID/)
  for (const changes of [{ name: '' }, { qid: 'Q0' }, { url: 'http://invalid' }, { author: '' }]) {
    await assert.rejects(call('edit', { ...edit, details: { ...edit.details, ...changes } }), /INVALID/)
  }
  await call('edit', edit)
  await assert.rejects(call('edit', edit), /STALE/)
  const result = await call('list')
  assert.equal(result.items[0].details.english, 'New')
  const changed = result.catalog.find(row => row.id === original.id)
  assert.equal(changed.name, '新名')
  assert.deepEqual(changed.categories, [target.category])
  assert.deepEqual((await db.query('SELECT celebrity_id FROM public.host_question_history')).rows,
    [{ celebrity_id: original.id }])
  assert.equal(result.groups[0].count, 0)
  assert.equal(result.groups.find(g => g.id === target.id).count, 1)
  assert.equal(result.events[0].action, 'edit')
  assert.equal(await call('photo', { id, revision: 3 }), photo)
  const person = (await db.query('select * from public.celebrities where id=$1', [original.id])).rows[0]
  assert.equal(person.wikidata_id, null)
  assert.equal(person.image_source, edit.details.source)
  assert.ok(person.image_attribution.includes('Artist'))
  await call('disable', { id, revision: 3 })
  await call('edit', { ...edit, revision: 4, details, reviewed: true })
  assert.equal((await call('list')).catalog.find(row => row.id === original.id).active, false)
  assert.equal(await call('photo', { id, revision: 5 }), photo)
})
