import { readFile } from 'node:fs/promises'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createGameFixture, seedGameFixtures } from './game-fixture.mjs'
import { nonce, hashToken } from '../functions/room-system/crypto.ts'

async function setup(t) {
  const fixture = await createGameFixture()
  t.after(() => fixture.close())
  const migrate = async () => fixture.database.exec(await readFile(new URL('../migration-drafts/20261223010000_competition_rooms.sql', import.meta.url), 'utf8'))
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
