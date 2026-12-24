import { readFile } from 'node:fs/promises'
import { seedTiedRegulation, applyCompetitionMigration, competitionMigration } from './competition-migration.mjs'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createGameFixture, seedGameFixtures } from './game-fixture.mjs'
import { nonce, hashToken } from '../functions/room-system/crypto.ts'

async function setup(t) {
  const fixture = await createGameFixture(undefined, { beforeMigration: competitionMigration })
  t.after(() => fixture.close())
  const migrate = () => applyCompetitionMigration(fixture.database)
  const raw = async (action, body, headers = {}) => {
    const response = await fixture.roomHandler(new Request('https://edge.invalid/' + action, {
      method: 'POST',
      headers: { origin: fixture.config.origins[0], apikey: 'sb_publishable_fixture', 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    }))
    return response
  }
  const request = async (...args) => (await raw(...args)).json()
  const { data: host } = await request('host-session', { mode: 'bootstrap', bootstrapKey: nonce() })
  const headers = { 'x-host-credential': host.credential }
  return { raw, request, headers, migrate, rpc: fixture.rpc, database: fixture.database }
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
  // Isolate latest-match recovery without playing through the first match.
  await database.query('INSERT INTO public.competition_matches(room_id,match_number) VALUES ($1,2)', [room.id])
  const latest = await request('get-room-state', lookup, control)
  assert.equal(latest.data.competition.matchNumber, 2)
  assert.notEqual(latest.data.competition.matchId, competition.matchId)
  assert.deepEqual(latest.data.players, [])
  assert.equal((await request('close-room', lookup, control)).error.code, 'STALE_STATE')
  const close = await request('close-room', { ...lookup, matchId: latest.data.competition.matchId }, control)
  assert.equal(close.data.room.status, 'finished')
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
  const display = await request('join-room', { ...lookup, display: true, joinKey: nonce() })
  const { matchId, selection } = display.data.competition
  assert.deepEqual(selection.options.slice(0, 4).map(o => o.reason), ['', '', '無法排滿剩餘回合', '未開放'])
  const rejected = await request('pick-topic', {
    ...lookup, matchId, round: selection.round, turn: selection.turn, topicId: selection.options[2].id,
  }, control)
  assert.equal(rejected.error.code, 'INVALID_GROUPS')
  let board = selection
  for (const option of selection.options.slice(0, 2)) {
    const result = await request('pick-topic', {
      ...lookup, matchId, round: board.round, turn: board.turn, topicId: option.id,
    }, control)
    board = result.data.competition.selection
  }
  assert.equal(board.turn, null)
  assert.equal(board.options[3].reason, '未開放')
  assert.equal(board.systemTopicId, board.options[2].id)
  const restored = await request('get-room-state', lookup, { 'x-player-session': display.data.playerSession })
  assert.deepEqual(restored.data.competition.selection, board)
})

test('host picks two distinct topics in alternating order and display sees the same board', async t => {
  const { request, lookup, control, database, match } = await competition(t)
  await seedGameFixtures(database, 15)
  await database.exec(`INSERT INTO public.celebrity_question_groups
    SELECT c.id,g.id FROM public.celebrities c CROSS JOIN public.question_groups g
    JOIN public.celebrity_categories cc ON cc.celebrity_id=c.id AND cc.category_id=g.category_id`)
  const display = await request('join-room', { ...lookup, display: true, joinKey: nonce() })
  const screen = { 'x-player-session': display.data.playerSession }
  const board = async auth => (await request('get-room-state', lookup, auth)).data.competition.selection
  const initial = await board(control)
  assert.ok(initial && ['A','B'].includes(initial.turn))
  assert.deepEqual(initial, await board(screen))
  assert.equal(initial.round, 1)
  assert.equal(initial.options.length, 8)
  assert.ok(initial.options[4].reason)
  assert.ok(!/buckets|mask|60000000|PRIVATE/.test(JSON.stringify(initial)))
  const body = { ...lookup, matchId: match.matchId, round: 1, turn: initial.turn, topicId: initial.options[0].id }
  const pick = (changes = {}, auth = control) => request('pick-topic', { ...body, ...changes }, auth)
  assert.equal((await pick({}, screen)).error.code, 'UNAUTHORIZED')
  assert.equal((await pick({ matchId: crypto.randomUUID() })).error.code, 'STALE_STATE')
  assert.equal((await pick({ round: 2 })).error.code, 'STALE_STATE')
  assert.equal((await pick({ topicId: initial.options[4].id })).error.code, 'INVALID_GROUPS')
  assert.deepEqual(await board(control), initial)
  const next = (await pick()).data.competition.selection
  assert.equal(next.turn, initial.turn === 'A' ? 'B' : 'A')
  assert.equal(next.options[0].pickedBy, initial.turn)
  assert.equal((await pick()).error.code, 'STALE_STATE')
  assert.equal((await pick({ turn: next.turn })).error.code, 'INVALID_GROUPS')
  const final = await pick({ turn: next.turn, topicId: initial.options[1].id })
  assert.equal(final.data.competition.selection.turn, null)
  assert.equal(final.data.competition.selection.starter, initial.turn)
  const { systemTopicId } = final.data.competition.selection
  assert.ok(initial.options.slice(2).some(o => o.id === systemTopicId))
  const plans = async () => (await database.query(
    'SELECT position, topic_id, celebrity_id FROM public.competition_plan WHERE match_id=$1 ORDER BY position', [match.matchId])).rows
  const rows = await plans()
  assert.deepEqual(rows.map(r => r.position), [1,2,3,4,5])
  assert.equal(new Set(rows.map(r => r.celebrity_id)).size, 5)
  for (const [id, n] of [[initial.options[0].id,2],[initial.options[1].id,2],[systemTopicId,1]]) {
    assert.equal(rows.filter(r => r.topic_id === id).length, n)
  }
  assert.equal((await pick({ turn: next.turn, topicId: initial.options[1].id })).error.code, 'STALE_STATE')
  assert.deepEqual(await plans(), rows)
  assert.equal((await database.query('SELECT count(*)::int AS n FROM public.host_question_history')).rows[0].n, 0)
  const publicState = JSON.stringify(await board(screen))
  assert.ok(!rows.some(r => publicState.includes(r.celebrity_id)))
  assert.doesNotMatch(publicState, /position|answer|mask|buckets|plan/i)
  for (const role of ['anon','authenticated']) {
    await assert.rejects(database.transaction(tx => tx.exec('SET LOCAL ROLE '+role+'; SELECT * FROM public.competition_plan')), /permission denied/)
  }
  assert.deepEqual(await board(screen), final.data.competition.selection)
  assert.deepEqual(await board(control), final.data.competition.selection)
  // Only the future round progression engine can advance the round.
  for (const round of [2, 3]) {
    await database.query('UPDATE public.competition_matches SET selection_round=$1 WHERE id=$2', [round, match.matchId])
    const current = await board(control)
    assert.equal(current.turn, round === 2 ? next.turn : initial.turn)
    assert.equal(current.round, round)
    assert.equal(current.options.filter(option => option.pickedBy).length, 0)
  }
})

test('competing requests consume only one turn and never consume a person', async t => {
  const { request, lookup, control, database, match } = await competition(t)
  await seedGameFixtures(database, 15)
  await database.exec(`INSERT INTO public.celebrity_question_groups
    SELECT c.id,g.id FROM public.celebrities c CROSS JOIN public.question_groups g
    JOIN public.celebrity_categories cc ON cc.celebrity_id=c.id AND cc.category_id=g.category_id`)
  const display = await request('join-room', { ...lookup, display: true, joinKey: nonce() })
  const { turn, round, options } = display.data.competition.selection
  const pick = option => request('pick-topic', { ...lookup, matchId: match.matchId, round, turn, topicId: option.id }, control)
  const results = await Promise.all(options.slice(0,2).map(pick))
  assert.equal(results.filter(r => r.data).length, 1)
  assert.equal(results.find(r => r.error).error.code, 'STALE_STATE')
  const { data } = await request('get-room-state', lookup, control)
  assert.equal(data.competition.selection.options.filter(o => o.pickedBy).length, 1)
  assert.equal((await database.query('SELECT count(*)::int AS n FROM public.host_question_history')).rows[0].n, 0)
  for (const role of ['anon','authenticated']) {
    await assert.rejects(database.transaction(tx => tx.exec(`SET LOCAL ROLE ${role}; SELECT * FROM public.competition_picks`)), /permission denied/)
  }
})


test('overlapping pools preserve three rounds with one prior C history entry', async t => {
  const { request, lookup, control, database, match } = await competition(t)
  await seedGameFixtures(database, 16)
  // Only 1..6 can supply A. B may also use those people, but must leave them for A.
  await database.exec(`
    INSERT INTO public.celebrity_question_groups
      SELECT c.id,g.id FROM public.celebrities c CROSS JOIN public.question_groups g
      WHERE right(c.id::text,12)::int BETWEEN 1 AND 16 AND (
        (right(g.id::text,1)='1' AND right(c.id::text,12)::int <= 6) OR
        (right(g.id::text,1)='2' AND right(c.id::text,12)::int <= 12) OR
        (right(g.id::text,1)='3' AND right(c.id::text,12)::int >= 13));
    INSERT INTO public.host_question_history(host_id,celebrity_id)
      SELECT h.id,c.id FROM public.hosts h CROSS JOIN public.celebrities c WHERE right(c.id::text,12)::int=16`)
  await request('join-room', { ...lookup, display: true, joinKey: nonce() })
  for (let round = 1; round <= 3; round++) {
    await database.query('UPDATE public.competition_matches SET selection_round=$1 WHERE id=$2', [round, match.matchId])
    let board = (await request('get-room-state', lookup, control)).data.competition.selection
    for (const i of [1, 0]) {
      const result = await request('pick-topic', {
        ...lookup, matchId: match.matchId, round, turn: board.turn, topicId: board.options[i].id,
      }, control)
      assert.ok(result.data, JSON.stringify(result.error))
      board = result.data.competition.selection
    }
    assert.equal(board.systemTopicId, board.options[2].id)
    const history = await database.query('SELECT count(*)::int AS n FROM public.host_question_history')
    assert.equal(history.rows[0].n, 1 + (round - 1) * 5)
    // Simulate presentation only in the fixture. Duplicate history would violate the unique key.
    await database.query(`INSERT INTO public.host_question_history(host_id,celebrity_id)
      SELECT h.id,p.celebrity_id FROM public.hosts h CROSS JOIN public.competition_plan p
      WHERE p.match_id=$1 AND p.round_number=$2`, [match.matchId, round])
  }
  const result = await database.query('SELECT count(DISTINCT celebrity_id)::int AS n FROM public.competition_plan')
  assert.equal(result.rows[0].n, 15)
})

test('eight topics lock across reloads until the third round system draw', async t => {
  const { request, lookup, control, database, match } = await competition(t)
  await seedGameFixtures(database, 15)
  await database.exec(`
    UPDATE public.categories SET is_active=true;
    INSERT INTO public.celebrity_categories SELECT DISTINCT c.id,g.category_id
      FROM public.celebrities c CROSS JOIN public.question_groups g ON CONFLICT DO NOTHING;
    INSERT INTO public.celebrity_question_groups SELECT c.id,g.id
      FROM public.celebrities c CROSS JOIN public.question_groups g`)
  const display = await request('join-room', { ...lookup, display: true, joinKey: nonce() })
  const screen = { 'x-player-session': display.data.playerSession }
  const used = new Set()
  for (let round = 1; round <= 3; round++) {
    await database.query('UPDATE public.competition_matches SET selection_round=$1 WHERE id=$2', [round, match.matchId])
    let board = (await request('get-room-state', lookup, control)).data.competition.selection
    const pick = topicId => request('pick-topic', { ...lookup, matchId: match.matchId, round, turn: board.turn, topicId }, control)
    assert.equal(board.options.filter(o => !o.reason).length, 8 - used.size)
    if (round === 2) {
      const locked = board.options.find(o => used.has(o.id))
      assert.equal(locked.reason, '本輪已使用')
      assert.equal((await pick(locked.id)).error.code, 'INVALID_GROUPS')
    }
    const chosen = []
    for (let i = 0; i < 2; i++) {
      const id = board.options.find(o => !o.reason).id
      assert.ok(!used.has(id))
      chosen.push(id)
      used.add(id)
      board = (await pick(id)).data.competition.selection
      assert.deepEqual((await request('get-room-state', lookup, screen)).data.competition.selection, board)
    }
    assert.ok(!chosen.includes(board.systemTopicId))
    assert.equal(used.has(board.systemTopicId), round === 3)
    used.add(board.systemTopicId)
    await database.query(`INSERT INTO public.host_question_history(host_id,celebrity_id)
      SELECT h.id,p.celebrity_id FROM public.hosts h CROSS JOIN public.competition_plan p
      WHERE p.match_id=$1 AND p.round_number=$2`, [match.matchId, round])
  }
  assert.equal(used.size, 8)
})

for (const singleton of [true, false]) {
  test(singleton ? 'reserve the last fresh singleton for the system' : 'unlock mid-round without repeating the first choice', async t => {
    const { request, lookup, control, database, match } = await competition(t)
    await seedGameFixtures(database, 15)
    await database.exec(`
      INSERT INTO public.celebrity_question_groups SELECT c.id,g.id
        FROM public.celebrities c CROSS JOIN public.question_groups g
        WHERE right(g.id::text,1)::int <= 3 OR
          (right(g.id::text,1)='4' AND right(c.id::text,12)::int <= ${singleton ? 1 : 15});
      UPDATE public.competition_matches SET selection_round=2, cycle_topics=ARRAY(
        SELECT id FROM public.question_groups ORDER BY id LIMIT 3)`)
    const display = await request('join-room', { ...lookup, display: true, joinKey: nonce() })
    let board = display.data.competition.selection
    const fresh = board.options[3].id
    const pick = topicId => request('pick-topic', { ...lookup, matchId: match.matchId, round: 2, turn: board.turn, topicId }, control)
    assert.equal(board.options[3].reason, singleton ? '僅供隨機' : '')
    assert.equal(board.options[0].reason, singleton ? '' : '本輪已使用')
    if (singleton) assert.equal((await pick(fresh)).error.code, 'INVALID_GROUPS')
    const first = singleton ? board.options[0].id : fresh
    board = (await pick(first)).data.competition.selection
    assert.equal((await pick(first)).error.code, 'INVALID_GROUPS')
    assert.equal(board.options[1].reason, '')
    board = (await pick(board.options[1].id)).data.competition.selection
    if (singleton) assert.equal(board.systemTopicId, fresh)
    else {
      assert.notEqual(board.systemTopicId, fresh)
      const cycle = (await database.query('SELECT cycle_topics FROM public.competition_matches')).rows[0].cycle_topics
      assert.deepEqual(new Set(cycle), new Set([board.options[1].id, board.systemTopicId]))
    }
  })
}

async function preparedQuestion(t, people = 15) {
  const { raw, request, lookup, control, database, match } = await competition(t)
  await seedGameFixtures(database, people)
  await database.exec(`INSERT INTO public.celebrity_question_groups
    SELECT c.id,g.id FROM public.celebrities c CROSS JOIN public.question_groups g
    JOIN public.celebrity_categories cc ON cc.celebrity_id=c.id AND cc.category_id=g.category_id`)
  const display = await request('join-room', { ...lookup, display: true, joinKey: nonce() })
  const screen = { 'x-player-session': display.data.playerSession }
  const input = { ...lookup, matchId: match.matchId, round: 1 }
  const present = (auth, changes = {}) => request('present-question', { ...input, ...changes }, auth)
  assert.equal((await present(screen)).error.code, 'UNAUTHORIZED')
  assert.equal((await present(control)).error.code, 'STALE_STATE')
  let board = display.data.competition.selection
  for (const option of board.options.slice(0, 2)) {
    board = (await request('pick-topic', { ...input, turn: board.turn, topicId: option.id }, control)).data.competition.selection
  }
  assert.equal((await present(control, { matchId: crypto.randomUUID() })).error.code, 'STALE_STATE')
  return { raw, request, lookup, control, database, match, screen, present }
}

test('host presents once, display gets an opaque question and authenticated neutral image', async t => {
  const { raw, request, lookup, control, database, match, screen, present } = await preparedQuestion(t)
  const [first, retry] = await Promise.all([present(control), present(control)])
  assert.ok(first.data, JSON.stringify(first.error))
  const q = first.data.competition.question
  assert.match(q.answer, /隔離測試人物/)
  assert.deepEqual(retry.data.competition.question, q)
  assert.deepEqual((await request('get-room-state', lookup, control)).data.competition.question, q)
  const publicState = (await request('get-room-state', lookup, screen)).data
  assert.deepEqual(publicState.competition.question, { id: q.id, round: 1, number: 1, scores: [0,0] })
  assert.doesNotMatch(JSON.stringify(publicState), /60000000-|隔離測試人物|PRIVATE|SECRET|answer|attribution|celebrity|topic/i)
  const photo = (auth, questionId = q.id) => raw('competition-image', { ...lookup, questionId }, auth)
  assert.equal((await photo({})).status, 401)
  assert.equal((await photo(screen, crypto.randomUUID())).ok, false)
  const image = await photo(screen)
  assert.equal(image.headers.get('content-type'), 'image/png')
  assert.equal(image.headers.get('content-disposition'), 'inline; filename="photo.png"')
  assert.equal(image.headers.get('cache-control'), 'no-store')
  const [row] = (await database.query(`SELECT a.png,g.name,c.name_zh FROM public.competition_plan p
    JOIN public.game_image_assets a ON a.celebrity_id=p.celebrity_id
    JOIN public.celebrities c ON c.id=p.celebrity_id JOIN public.question_groups g ON g.id=p.topic_id WHERE position=1`)).rows
  assert.equal(decodeURIComponent(image.headers.get('x-topic')), row.name)
  assert.equal(row.name_zh, q.answer)
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), Buffer.from(row.png))
  const receipt = image.headers.get('x-display-receipt')
  const ready = (auth, changes = {}) => request('display-ready', {
    ...lookup, matchId: match.matchId, questionId: q.id, receipt, elapsedMs: 0, ...changes,
  }, auth)
  assert.equal((await ready(control)).error.code, 'UNAUTHORIZED')
  assert.equal((await ready(screen, { receipt: nonce() })).error.code, 'UNAUTHORIZED')
  assert.equal((await ready(screen, { matchId: crypto.randomUUID() })).error.code, 'STALE_STATE')
  assert.ok((await ready(screen, { questionId: crypto.randomUUID() })).error)
  assert.equal((await request('get-room-state', lookup, control)).data.competition.question.deadline, undefined)
  const started = (await ready(screen)).data.competition.question
  assert.ok(started.deadline - started.serverNow > 9800 && started.deadline - started.serverNow <= 10000)
  assert.equal(started.answer, undefined)
  assert.equal((await ready(screen)).data.competition.question.deadline, started.deadline)
  assert.equal((await request('get-room-state', lookup, control)).data.competition.question.deadline, started.deadline)
  await database.query("UPDATE public.competition_plan SET deadline=clock_timestamp()-interval '1 second' WHERE question_id=$1", [q.id])
  const expired = (await ready(screen)).data.competition.question
  assert.ok(expired.deadline < expired.serverNow)
  assert.equal(expired.answer, undefined)
  assert.deepEqual(expired.scores, [0,0])
  assert.equal(expired.id, q.id)
  assert.equal((await database.query('SELECT count(*)::int AS n FROM public.host_question_history')).rows[0].n, 1)
  await request('close-room', lookup, control)
  assert.equal((await photo(screen)).ok, false)
  assert.equal((await present(control)).error.code, 'STALE_STATE')
})

for (const [verdict, scores] of [['A',[1,0]], ['B',[0,1]], ['none',[0,0]]]) {
  test('host verdict ' + verdict + ' reveals exactly once to both clients', async t => {
    const { raw, request, lookup, control, database, match, screen, present } = await preparedQuestion(t)
    const q = (await present(control)).data.competition.question
    const input = { ...lookup, matchId: match.matchId, questionId: q.id }
    const judge = (auth, changes = {}) => request('judge-question', { ...input, verdict, ...changes }, auth)
    assert.equal((await judge(screen)).error.code, 'UNAUTHORIZED')
    assert.equal((await judge(control)).error.code, 'NOT_READY')
    const photo = await raw('competition-image', { ...lookup, questionId: q.id }, screen)
    await request('display-ready', { ...input, receipt: photo.headers.get('x-display-receipt'), elapsedMs: 0 }, screen)
    if (verdict === 'B') await database.query("UPDATE public.competition_plan SET deadline=now()-interval '1 second' WHERE question_id=$1", [q.id])
    assert.equal((await judge(control, { matchId: crypto.randomUUID() })).error.code, 'STALE_STATE')
    assert.equal((await judge(control, { questionId: crypto.randomUUID() })).error.code, 'STALE_STATE')
    assert.equal((await judge(control, { verdict: 'both' })).error.code, 'INVALID_INPUT')
    assert.equal((await judge(screen)).error.code, 'UNAUTHORIZED')
    const get = async auth => (await request('get-room-state', lookup, auth)).data.competition.question
    assert.equal((await get(screen)).answer, undefined)
    const replies = await Promise.all([judge(control), judge(control)])
    assert.equal((await judge(control, { verdict: verdict === 'A' ? 'B' : 'A' })).error.code, 'STALE_STATE')
    for (const result of [...replies.map(r => r.data.competition.question), await get(screen), await get(control)]) {
      assert.equal(result.verdict, verdict)
      assert.deepEqual(result.scores, scores)
      assert.equal(result.answer, q.answer)
      assert.equal(result.id, q.id)
    }
    await request('close-room', lookup, control)
    assert.equal((await judge(control)).error.code, 'STALE_STATE')
  })
}

async function correctableQuestion(t, people = 15) {
  const { raw, request, lookup, control, database, match, screen, present } = await preparedQuestion(t, people)
  const q = (await present(control)).data.competition.question
  const input = { ...lookup, matchId: match.matchId, questionId: q.id }
  const image = await raw('competition-image', { ...lookup, questionId: q.id }, screen)
  await request('display-ready', { ...input, receipt: image.headers.get('x-display-receipt'), elapsedMs: 0 }, screen)
  const correct = (verdict, revision, auth = control, changes = {}) =>
    request('correct-verdict', { ...input, verdict, revision, ...changes }, auth)
  const read = async (auth = screen) => (await request('get-room-state', lookup, auth)).data.competition.question
  const judge = () => request('judge-question', { ...input, verdict: 'A' }, control)
  return { correct, read, judge, database, screen, control, q, request, raw, input, lookup }
}

test('corrections replace points, survive retries and reject stale revisions and old questions', async t => {
  const { correct, read, judge, database, screen, control } = await correctableQuestion(t)
  assert.equal((await correct('B', 1)).error.code, 'STALE_STATE')
  await judge()
  assert.deepEqual((await read()).scores, [1,0])
  assert.equal((await correct('B', 1, screen)).error.code, 'UNAUTHORIZED')
  assert.equal((await correct('B', 1, control, { matchId: crypto.randomUUID() })).error.code, 'STALE_STATE')
  const replies = await Promise.all([correct('B', 1), correct('B', 1)])
  for (const reply of replies) assert.deepEqual(reply.data.competition.question.scores, [0,1])
  assert.equal((await read()).revision, 2)
  assert.equal((await correct('none', 1)).error.code, 'STALE_STATE')
  await correct('none', 2)
  assert.equal((await correct('B', 1)).error.code, 'STALE_STATE')
  for (const auth of [control,screen]) {
    const current = await read(auth)
    assert.deepEqual(current.scores, [0,0])
    assert.equal(current.verdict, 'none')
    assert.equal(current.revision, 3)
  }
  await database.exec('UPDATE public.rooms SET current_question=2')
  assert.equal((await correct('A', 3)).error.code, 'STALE_STATE')
})

for (const sudden of [false,true]) {
  test((sudden ? 'sudden death' : 'question 15') + ' remains correctable until confirmed advance', async t => {
    const { database, q, judge, correct, read } = await correctableQuestion(t)
    // Isolate the end-of-match boundary without implementing progression here.
    await database.exec('UPDATE public.rooms SET current_question=15; UPDATE public.competition_matches SET selection_round=3, score_a=6, score_b=6')
    if (sudden) await database.exec('UPDATE public.competition_matches SET sudden_question=7')
    await database.query('UPDATE public.competition_plan SET round_number=$1, position=$2 WHERE question_id=$3',
      [sudden ? 0 : 3, sudden ? 7 : 5, q.id])
    await judge()
    assert.deepEqual((await read()).scores, [7,6])
    await correct('B',1)
    assert.deepEqual((await read()).scores, [6,7])
    await correct('none',2)
    assert.deepEqual((await read()).scores, [6,6])
    await database.query('UPDATE public.competition_plan SET advance_confirmed_at=now() WHERE question_id=$1', [q.id])
    assert.equal((await correct('A',3)).error.code, 'STALE_STATE')
    assert.equal((await read()).locked, true)
  })
}

test('manual regulation plays all 15 even at 15–0, retries never skip and final confirmation locks', async t => {
  const { raw, request, lookup, control, database, match } = await competition(t)
  await seedGameFixtures(database, 15)
  await database.exec(`
    UPDATE public.categories SET is_active=true;
    INSERT INTO public.celebrity_categories SELECT DISTINCT c.id,g.category_id
      FROM public.celebrities c CROSS JOIN public.question_groups g ON CONFLICT DO NOTHING;
    INSERT INTO public.celebrity_question_groups SELECT c.id,g.id
      FROM public.celebrities c CROSS JOIN public.question_groups g`)
  const display = await request('join-room', { ...lookup, display: true, joinKey: nonce() })
  const screen = { 'x-player-session': display.data.playerSession }
  const input = { ...lookup, matchId: match.matchId }
  const read = async () => (await request('get-room-state', lookup, screen)).data.competition
  const used = new Set()
  const starter = display.data.competition.selection.turn
  let state = display.data.competition
  for (let round = 1; round <= 3; round++) {
    // Simulate time between rounds only in the isolated fixture.
    await database.exec("UPDATE public.room_api_rate_limits SET window_started_at=window_started_at-interval '2 minutes'")
    assert.equal(state.question, undefined)
    assert.equal(state.selection.round, round)
    assert.equal(state.selection.turn, round === 2 ? (starter === 'A' ? 'B' : 'A') : starter)
    const topics = []
    for (let pick = 0; pick < 2; pick++) {
      const topicId = state.selection.options.find(o => !o.reason).id
      assert.ok(!used.has(topicId))
      topics.push(topicId)
      state = (await request('pick-topic', { ...input, round, topicId, turn: state.selection.turn }, control)).data.competition
    }
    topics.push(state.selection.systemTopicId)
    assert.equal(new Set(topics).size, 3)
    for (const topic of topics) used.add(topic)
    assert.equal(used.size, Math.min(round * 3, 8))
    state = (await request('present-question', { ...input, round }, control)).data.competition
    for (let position = 1; position <= 5; position++) {
      const n = (round - 1) * 5 + position
      const q = state.question
      assert.equal(q.round, round)
      assert.equal(q.number, position)
      assert.equal((await read()).question.answer, undefined)
      const body = { ...input, questionId: q.id }
      const advance = (auth = control, revision = 1) => request('advance-question', { ...body, revision }, auth)
      if (n === 1) {
        assert.equal((await advance(screen)).error.code, 'UNAUTHORIZED')
        assert.equal((await advance()).error.code, 'STALE_STATE')
      }
      const image = await raw('competition-image', { ...lookup, questionId: q.id }, screen)
      await request('display-ready', { ...body, receipt: image.headers.get('x-display-receipt'), elapsedMs: 0 }, screen)
      await request('judge-question', { ...body, verdict: 'A' }, control)
      const revealed = (await read()).question
      assert.equal(revealed.id, q.id)
      assert.equal(revealed.locked, false)
      assert.deepEqual(revealed.scores, [n,0])
      if (n === 15) assert.equal((await advance(control, 2)).error.code, 'STALE_STATE')
      const result = await advance()
      assert.ok(result.data, JSON.stringify(result.error))
      state = result.data.competition
      const retry = (await advance()).data.competition
      assert.equal(retry.question?.id, state.question?.id)
      assert.deepEqual(retry.selection, state.selection)
      if (position === 5) {
        assert.equal((await request('correct-verdict', { ...body, revision: 1, verdict: 'B' }, control)).error.code, 'STALE_STATE')
        assert.deepEqual((await read()).selection, state.selection)
      }
    }
    const rows = (await database.query('SELECT topic_id FROM public.competition_plan WHERE round_number=$1 AND advance_confirmed_at IS NOT NULL', [round])).rows
    assert.deepEqual(topics.map(id => rows.filter(r => r.topic_id === id).length), [2,2,1])
  }
  const final = (await read()).question
  assert.equal(final.locked, true)
  assert.deepEqual(final.scores, [15,0])
  const summary = (await read()).summary
  assert.deepEqual(summary, { winner: 'A', totals: [15,0], rounds: [[5,0,0],[5,0,0],[5,0,0]], extra: null })
  assert.deepEqual(state.summary, summary)
  assert.equal((await request('close-room', lookup, screen)).error.code, 'UNAUTHORIZED')
  assert.deepEqual((await read()).summary, summary)
  assert.equal((await request('close-room', lookup, control)).data.room.status, 'finished')
  assert.equal((await database.query('SELECT count(DISTINCT celebrity_id)::int AS n FROM public.host_question_history')).rows[0].n, 15)
})

for (const available of [0, 1, 7]) {
  test('sudden death with ' + available + ' unused people keeps history and requires confirmation', async t => {
    const { request, raw, database, control, screen, input, lookup } = await correctableQuestion(t, 15 + available)
    // Place the isolated match at the tied regulation boundary, with all topics locked.
    await database.exec(`
      UPDATE public.rooms SET current_question=15;
      UPDATE public.competition_matches SET selection_round=3,score_a=6,score_b=6,
        cycle_topics=ARRAY(SELECT id FROM public.question_groups);
      UPDATE public.competition_plan SET round_number=3,position=5 WHERE question_id IS NOT NULL;
    `)
    await seedTiedRegulation(database)
    const history = async () => (await database.query('SELECT count(*)::int n FROM public.host_question_history')).rows[0].n
    const send = async (action, body, auth = control) => {
      const result = await request(action, body, auth)
      assert.ok(result.data, JSON.stringify(result.error))
      return result.data.competition
    }
    const start = { ...lookup, matchId: input.matchId, round: 0 }
    await send('judge-question', { ...input, verdict: 'none' })
    assert.ok((await request('present-question', start, control)).error)
    let state = await send('advance-question', { ...input, revision: 1 })
    assert.equal(state.suddenState, available ? 'ready' : 'draw')
    assert.equal(await history(), 15)
    const expected = { winner: available === 7 ? 'B' : 'draw', totals: [6,available === 7 ? 7 : 6],
      rounds: [[2,2,1],[2,2,1],[2,2,1]], extra: available === 7 ? [0,1,6] : [0,0,available] }
    if (!available) {
      assert.deepEqual(state.summary, expected)
      assert.equal((await send('get-room-state', lookup, screen)).suddenState, 'draw')
      return
    }
    assert.equal(state.summary, undefined)
    assert.ok((await request('present-question', start, screen)).error)
    state = await send('present-question', start)
    assert.equal((await send('present-question', start)).question.id, state.question.id)
    for (let i = 1; i <= available; i++) {
      if (i === 4) await database.exec("UPDATE public.room_api_rate_limits SET window_started_at=window_started_at-interval '2 minutes'")
      const q = state.question
      assert.equal(q.round, 0)
      assert.equal(q.number, i)
      assert.equal(q.deadline, undefined)
      assert.equal(await history(), 15 + i)
      const body = { ...input, questionId: q.id }
      const image = await raw('competition-image', { ...lookup, questionId: q.id }, screen)
      const shown = await send('display-ready', { ...body, receipt: image.headers.get('x-display-receipt'), elapsedMs: 0 }, screen)
      assert.equal(shown.question.answer, undefined)
      assert.ok(shown.question.deadline - shown.question.serverNow > 9800)
      const deciding = i === 7
      state = await send('judge-question', { ...body, verdict: deciding ? 'A' : 'none' })
      if (deciding) {
        state = await send('correct-verdict', { ...body, verdict: 'B', revision: 1 })
        assert.deepEqual(state.question.scores, [6,7])
        assert.equal(state.question.locked, false)
        assert.equal(state.summary, undefined)
      }
      const advance = { ...body, revision: state.question.revision }
      state = await send('advance-question', advance)
      assert.equal((await send('advance-question', advance)).question.id, state.question.id)
    }
    assert.equal(state.suddenState, available === 1 ? 'draw' : 'B')
    assert.equal(state.question.locked, true)
    assert.equal((await send('get-room-state', lookup, screen)).suddenState, state.suddenState)
    assert.deepEqual(state.summary, expected)
    assert.deepEqual((await send('get-room-state', lookup, screen)).summary, expected)
    assert.equal(await history(), 15 + available)
  })
}

for (const names of ['default','custom','mixed']) {
  test('same-room rematch preserves history, pairing and ' + names + ' names', async t => {
    const { database, request, lookup, screen, control, input, judge } = await correctableQuestion(t, 30)
    const rematch = (auth = control) => request('rematch', { ...lookup, matchId: input.matchId }, auth)
    assert.equal((await rematch()).error.code, 'STALE_STATE')
    const read = async () => (await request('get-room-state', lookup, screen)).data
    const original = await read()
    if (names !== 'default') await database.query('UPDATE public.competition_matches SET team_a=$1,team_b=$2',
      ['台北', names === 'custom' ? '新竹' : original.competition.teamNames[1]])
    await database.exec(`
      UPDATE public.rooms SET current_question=15;
      UPDATE public.competition_matches SET selection_round=3;
      UPDATE public.competition_plan SET round_number=3,position=5 WHERE question_id IS NOT NULL;`)
    await seedTiedRegulation(database)
    await judge()
    const result = (await request('advance-question', { ...input,revision:1 }, control)).data.competition
    assert.equal(result.summary.winner, 'A')
    assert.equal((await rematch(screen)).error.code, 'UNAUTHORIZED')
    await database.exec('UPDATE public.celebrities SET is_approved=false WHERE id=(SELECT id FROM public.celebrities WHERE id NOT IN (SELECT celebrity_id FROM public.host_question_history) LIMIT 1)')
    const refused = await rematch()
    assert.match(refused.data.rematchReason, /14/)
    assert.deepEqual((await read()).competition.summary, result.summary)
    await database.exec('UPDATE public.celebrities SET is_approved=true')
    // Enough people, but two active topics cannot form a 2+2+1 round.
    await database.exec("UPDATE public.question_groups SET is_active=false WHERE right(id::text,1) IN ('3','4')")
    assert.match((await rematch()).data.rematchReason, /無法排出三回合/)
    assert.deepEqual((await read()).competition.summary, result.summary)
    await database.exec("UPDATE public.question_groups SET is_active=true WHERE right(id::text,1) IN ('3','4')")
    const responses = await Promise.all([rematch(),rematch()])
    const next = await read()
    for (const r of responses) assert.equal(r.data.competition.matchId, next.competition.matchId)
    assert.equal(next.room.id, original.room.id)
    assert.equal(next.viewer.id, original.viewer.id)
    assert.equal(next.room.currentQuestion, 0)
    const m = next.competition
    assert.equal(m.matchNumber, 2)
    assert.notEqual(m.matchId, input.matchId)
    assert.notEqual(m.palette, original.competition.palette)
    assert.equal(m.paired, true)
    assert.equal(m.selection.round, 1)
    assert.equal(m.selection.starter, m.selection.turn)
    assert.ok(m.selection.options.every(o => !o.pickedBy))
    assert.deepEqual(m.teamNames, [
      names === 'default' ? ['藍隊','紫隊','綠隊','紅隊'][m.palette] : '台北',
      names === 'custom' ? '新竹' : ['橘隊','黃隊','粉紅隊','藍隊'][m.palette],
    ])
    assert.equal((await request('close-room', { ...lookup, matchId: input.matchId }, control)).error.code, 'STALE_STATE')
    assert.equal((await request('advance-question', { ...input,revision:1 }, control)).error.code, 'STALE_STATE')
    assert.equal((await request('correct-verdict', { ...input,revision:1,verdict:'B' }, control)).error.code, 'STALE_STATE')
    assert.deepEqual((await database.query('SELECT score_a,score_b FROM public.competition_matches ORDER BY match_number')).rows,
      [{score_a:7,score_b:6},{score_a:0,score_b:0}])
    assert.equal((await database.query('SELECT count(*)::int n FROM public.host_question_history')).rows[0].n,15)
    assert.equal((await database.query('SELECT count(*)::int n FROM public.competition_plan WHERE advance_confirmed_at IS NOT NULL')).rows[0].n,15)
    assert.equal((await request('pick-topic', { ...lookup, matchId:input.matchId, round:1,
      turn:m.selection.turn, topicId:m.selection.options[0].id }, control)).error.code, 'STALE_STATE')
    let board = m.selection
    for (const option of board.options.slice(0,2)) {
      const picked = await request('pick-topic', { ...lookup, matchId:m.matchId, round:1, turn:board.turn, topicId:option.id }, control)
      board = picked.data.competition.selection
    }
    assert.equal((await database.query('SELECT count(*)::int n FROM public.competition_plan p JOIN public.host_question_history h USING(celebrity_id) WHERE p.match_id=$1',[m.matchId])).rows[0].n,0)
    const nextQuestion = await request('present-question', { ...lookup, matchId:m.matchId, round:1 }, control)
    assert.deepEqual(nextQuestion.data.competition.question.scores, [0,0])
    assert.equal((await read()).competition.question.number, 1)
    assert.equal((await database.query('SELECT count(*)::int n FROM public.host_question_history')).rows[0].n,16)
  })
}

test('expanded catalog keeps all ten topics on capacity and paired selection screens', async t => {
  const { request, lookup, control, database } = await competition(t)
  const sql = await readFile(new URL('../expand-question-groups.sql', import.meta.url), 'utf8')
  await database.exec(sql)
  await database.exec(sql)
  const result = await request('competition-capacity', lookup, control)
  assert.equal(result.data.groups.length, 10)
  const display = await request('join-room', { ...lookup, display: true, joinKey: nonce() })
  const options = display.data.competition.selection.options
  assert.equal(options.length, 10)
  for (const name of ['歷史人物', 'YouTuber / 網紅', '台灣藝人']) {
    assert.equal(options.find(o => o.name === name)?.reason, '無可用人物')
  }
  await seedGameFixtures(database, 15)
  await database.exec(`
    INSERT INTO public.celebrity_categories
      SELECT c.id,g.category_id FROM public.celebrities c CROSS JOIN public.question_groups g ON CONFLICT DO NOTHING;
    INSERT INTO public.celebrity_question_groups
      SELECT c.id,g.id FROM public.celebrities c CROSS JOIN public.question_groups g
  `)
  const { matchId, selection } = display.data.competition
  let turn = selection.turn
  for (const option of options.slice(-2)) {
    const pick = await request('pick-topic', { ...lookup, matchId, turn, round: 1, topicId: option.id }, control)
    turn = pick.data.competition.selection.turn
  }
  assert.equal(turn, null)
  assert.equal((await database.query('SELECT DISTINCT celebrity_id FROM public.competition_plan')).rows.length, 5)
})
