import { applyCompetitionMigration, competitionMigration } from './competition-migration.mjs'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createGameFixture, seedGameFixtures } from './game-fixture.mjs'
import { nonce, hashToken } from '../functions/room-system/crypto.ts'

async function setup(t) {
  const fixture = await createGameFixture(undefined, { beforeMigration: competitionMigration })
  t.after(() => fixture.close())
  const migrate = () => applyCompetitionMigration(fixture.database)
  const request = async (action, body, headers = {}) => {
    const response = await fixture.roomHandler(new Request('https://edge.invalid/' + action, {
      method: 'POST',
      headers: { origin: fixture.config.origins[0], apikey: 'sb_publishable_fixture', 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    }))
    return response.json()
  }
  const { data: host } = await request('host-session', { mode: 'bootstrap', bootstrapKey: nonce() })
  const headers = { 'x-host-credential': host.credential }
  return { request, headers, migrate, rpc: fixture.rpc, database: fixture.database }
}

test('competition host can retry creation and restore the same first match', async t => {
  const { request, headers, migrate, database } = await setup(t)
  await migrate()
  const input = { mode: 'competition', requestKey: nonce() }
  const first = await request('create-room', input, headers)
  assert.equal(first.error, undefined)
  const { room, hostToken, competition } = first.data
  assert.match(room.code, /^[A-Z0-9]{6}$/)
  assert.match(hostToken, /^gw_room_/)
  assert.equal(competition.matchNumber, 1)
  assert.notEqual(competition.matchId, room.id)
  const retry = await request('create-room', input, headers)
  assert.equal(retry.data.room.id, room.id)
  assert.ok(retry.data.hostToken === hostToken)
  const lookup = { roomCode: room.code }
  const control = { ...headers, 'x-room-token': hostToken }
  const restored = await request('get-room-state', lookup, control)
  assert.deepEqual(restored.data.competition, competition)
  assert.equal(restored.data.hostToken, undefined)
  assert.equal((await request('get-room-state', lookup, headers)).error.code, 'UNAUTHORIZED')

  const other = await request('create-room', { ...input, requestKey: nonce() }, headers)
  assert.ok(other.data.hostToken !== hostToken)
  assert.equal((await request('get-room-state', lookup, { ...headers, 'x-room-token': other.data.hostToken })).error.code, 'FORBIDDEN')
  assert.equal((await request('join-room', { ...lookup, nickname: '小明', joinKey: nonce() })).error.code, 'FORBIDDEN')
  assert.equal((await request('create-room', { ...input, categoryIds: [] }, headers)).error.code, 'INVALID_INPUT')
  // Seed a later match without exposing the rematch action planned for T17.
  await database.query('INSERT INTO public.competition_matches(room_id,match_number) VALUES ($1,2)', [room.id])
  const latest = await request('get-room-state', lookup, control)
  assert.equal(latest.data.competition.matchNumber, 2)
  assert.notEqual(latest.data.competition.matchId, competition.matchId)
  assert.deepEqual(latest.data.players, [])
  assert.equal((await request('close-room', lookup, control)).data.room.status, 'finished')
})

test('pre-upgrade category room keeps its host and player sessions and rejects mode changes', async t => {
  const { request, headers, migrate, database } = await setup(t)
  const { id } = (await database.query('SELECT id FROM public.categories WHERE is_active LIMIT 1')).rows[0]
  const input = { categoryIds: [id], requestKey: nonce() }
  const { data: room } = await request('create-room', input, headers)
  const lookup = { roomCode: room.room.code }
  const { data: player } = await request('join-room', { ...lookup, nickname: '小明', joinKey: nonce() })
  await migrate()
  for (const auth of [{ ...headers, 'x-room-token': room.hostToken }, { 'x-player-session': player.playerSession }]) {
    const { data } = await request('get-room-state', lookup, auth)
    assert.equal(data.competition, undefined)
    assert.equal(data.room.totalQuestions, 15)
    assert.equal(data.room.id, room.room.id)
    assert.equal(data.players.length, 1)
  }
  assert.equal((await request('create-room', input, headers)).data.room.id, room.room.id)
  const changed = await request('create-room', { mode: 'competition', requestKey: input.requestKey }, headers)
  assert.equal(changed.error.code, 'IDEMPOTENCY_CONFLICT')
  for (const role of ['anon', 'authenticated']) {
    await assert.rejects(database.transaction(async tx => {
      await tx.exec(`SET LOCAL ROLE ${role}; SELECT * FROM public.competition_matches`)
    }), /permission denied/)
    for (const name of ['room_system_action', 'room_legacy_action']) {
      const result = await database.query("SELECT has_function_privilege($1,$2,'EXECUTE') AS allowed", [role, 'public.' + name + '(text,jsonb)'])
      assert.equal(result.rows[0].allowed, false)
    }
  }
})

test('legacy play still ends at question 15 with the competition draft installed', async t => {
  const { request, headers, migrate, database, rpc } = await setup(t)
  await migrate()
  await seedGameFixtures(database)
  const ids = (await database.query('SELECT id FROM public.categories WHERE is_active')).rows.map(row => row.id)
  const { data } = await request('create-room', { categoryIds: ids, requestKey: nonce() }, headers)
  const auth = {
    host_hash: await hashToken('host', headers['x-host-credential']),
    room_token_hash: await hashToken('room', data.hostToken),
    room_code: data.room.code,
  }
  let state = await rpc('game', 'start-game', auth)
  for (let number = 1; number <= 15; number++) {
    assert.equal(state.question.number, number)
    const input = { ...auth, question_id: state.question.id }
    await rpc('game', 'reveal-answer', input)
    if (number < 15) state = await rpc('game', 'next-question', input)
    else {
      await assert.rejects(rpc('game', 'next-question', input), error => error.code === 'LAST_QUESTION')
      assert.equal((await rpc('game', 'finish-game', input)).room.status, 'finished')
    }
  }
})

async function competition(t) {
  const ctx = await setup(t)
  await ctx.migrate()
  const { data } = await ctx.request('create-room', { mode: 'competition', requestKey: nonce() }, ctx.headers)
  return { ...ctx, lookup: { roomCode: data.room.code }, match: data.competition,
    control: { ...ctx.headers, 'x-room-token': data.hostToken } }
}

test('one anonymous display can pair, resume, leave and never control a match', async t => {
  const { request, lookup, control } = await competition(t)
  const input = { ...lookup, display: true, joinKey: nonce() }
  const first = await request('join-room', input)
  assert.equal(first.error, undefined)
  assert.equal(first.data.hostToken, undefined)
  assert.deepEqual(first.data.players, [])
  assert.equal(first.data.competition.paired, true)
  const session = { 'x-player-session': first.data.playerSession }
  assert.ok((await request('join-room', input)).data.playerSession === first.data.playerSession)
  assert.equal((await request('join-room', { ...input, joinKey: nonce() })).error.code, 'DISPLAY_TAKEN')
  assert.equal((await request('get-room-state', lookup, control)).data.competition.paired, true)
  assert.equal((await request('close-room', lookup, session)).error.code, 'UNAUTHORIZED')
  assert.equal((await request('competition-capacity', lookup, session)).error.code, 'UNAUTHORIZED')
  assert.equal((await request('get-room-state', lookup, session)).data.room.status, 'waiting')
  assert.equal((await request('leave-room', lookup, session)).data.left, true)
  assert.equal((await request('get-room-state', lookup, control)).data.competition.paired, false)
  assert.equal((await request('join-room', { ...input, roomCode: '000000' })).error.code, 'ROOM_NOT_FOUND')
})

test('only the host edits stable team slots for the current match', async t => {
  const { request, lookup, control, match } = await competition(t)
  assert.equal(match.teamNames.length, 2)
  assert.notEqual(...match.teamNames)
  assert.ok([0,1,2,3].includes(match.palette))
  const input = { ...lookup, matchId: match.matchId, names: ['台北', '新竹'] }
  const save = await request('set-team-names', input, control)
  assert.deepEqual(save.data.competition.teamNames, input.names)
  const display = await request('join-room', { ...lookup, display: true, joinKey: nonce() })
  const session = { 'x-player-session': display.data.playerSession }
  assert.equal((await request('set-team-names', input, session)).error.code, 'UNAUTHORIZED')
  assert.equal((await request('set-team-names', { ...input, names: ['A',' A '] }, control)).error.code, 'INVALID_INPUT')
  assert.equal((await request('set-team-names', { ...input, matchId: crypto.randomUUID() }, control)).error.code, 'STALE_STATE')
  const restored = await request('get-room-state', lookup, session)
  assert.deepEqual(restored.data.competition.teamNames, input.names)
  assert.equal(restored.data.competition.palette, match.palette)
})

test('capacity checks distinct eligible people, 2+2+1, host history and privacy', async t => {
  const { request, lookup, control, database, headers } = await competition(t)
  const check = async () => (await request('competition-capacity', lookup, control)).data
  assert.equal((await request('competition-capacity', lookup, headers)).error.code, 'UNAUTHORIZED')
  await seedGameFixtures(database, 17)
  // 15 distinct people but B and C share the same two. One cannot fill even round one.
  const add = (group, first, last) => database.query(`
    INSERT INTO public.celebrity_question_groups
    SELECT id,$1 FROM public.celebrities WHERE right(id::text,12)::int BETWEEN $2 AND $3`,
    ['20000000-0000-4000-8000-' + String(group).padStart(12, '0'), first, last])
  await add(1,1,13)
  await add(2,14,15)
  await add(3,14,15)
  const low = await check()
  assert.equal(low.total, 15)
  assert.equal(low.canStart, false)
  assert.equal(low.groups[3].available, 0)
  assert.ok(!/60000000|SECRET|PRIVATE|members|mask|hash/.test(JSON.stringify(low)))
  await add(3,16,16)
  await add(4,17,17)
  const limited = await check()
  assert.equal(limited.groups[3].available, 1)
  assert.equal(limited.groups[3].eligibility, 'random')
  assert.equal(limited.canStart, false)
  await add(2,7,12)
  await add(3,1,6)
  const valid = await check()
  assert.equal(valid.canStart, true)
  assert.equal(valid.total, 17)
  assert.equal(valid.groups[1].eligibility, 'team')
  assert.deepEqual(await check(), valid)
  assert.equal((await database.query('SELECT count(*)::int AS n FROM public.host_question_history')).rows[0].n, 0)
  await database.exec(`INSERT INTO public.host_question_history(host_id,celebrity_id)
    SELECT h.id,c.id FROM public.hosts h CROSS JOIN public.celebrities c WHERE right(c.id::text,12)::int <= 3`)
  assert.equal((await check()).canStart, false)
  const other = (await request('host-session', { mode: 'bootstrap', bootstrapKey: nonce() })).data
  const auth = { 'x-host-credential': other.credential }
  const room = (await request('create-room', { mode: 'competition', requestKey: nonce() }, auth)).data
  const otherCapacity = await request('competition-capacity', { roomCode: room.room.code }, { ...auth, 'x-room-token': room.hostToken })
  assert.equal(otherCapacity.data.total, 17)
  assert.equal(otherCapacity.data.canStart, true)
  await database.exec('UPDATE public.celebrities SET is_approved=false WHERE right(id::text,12)::int=4; UPDATE public.game_image_assets SET is_approved=false WHERE right(celebrity_id::text,12)::int=5')
  assert.equal((await check()).total, 12)
})

test('disabled topics are excluded and three remaining groups can cycle at exact 6+6+3 capacity', async t => {
  const { request, lookup, control, database } = await competition(t)
  await seedGameFixtures(database, 19)
  await database.exec(`
    INSERT INTO public.celebrity_question_groups
      SELECT id, ('20000000-0000-4000-8000-00000000000' ||
        CASE WHEN n <= 6 THEN 1 WHEN n <= 12 THEN 2 WHEN n <= 15 THEN 3 ELSE 4 END)::uuid
      FROM (SELECT id, right(id::text,12)::int n FROM public.celebrities) people
  `)
  const result = (await request('competition-capacity', lookup, control)).data
  assert.equal(result.canStart, true)
  await database.exec("UPDATE public.question_groups SET is_active=false WHERE slug='taiwan-singers'")
  const reduced = (await request('competition-capacity', lookup, control)).data
  assert.equal(reduced.groups[3].eligibility, 'disabled')
  assert.equal(reduced.total, 15)
  assert.equal(reduced.canStart, true)
})
