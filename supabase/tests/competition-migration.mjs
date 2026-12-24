import { readFile, readdir } from 'node:fs/promises'

export const competitionMigration = '20261223010000_competition_rooms.sql'

// Upgrade tests deliberately start before T01. Browser fixtures already run
// every tracked migration, so only add the draft there until it is promoted.
export async function applyCompetitionMigration(database, { afterTracked = false } = {}) {
  const tracked = new URL('../migrations/', import.meta.url)
  const migrations = await readdir(tracked)
  for (const filename of [competitionMigration, '20261224010000_competition_selection.sql']) {
    const promoted = migrations.includes(filename)
    if (promoted && afterTracked) continue
    const folder = promoted ? tracked : new URL('../migration-drafts/', import.meta.url)
    await database.exec(await readFile(new URL(filename, folder), 'utf8'))
  }
}

// Only for an isolated, single-match fixture already positioned on regulation #15.
// Complete the earlier rounds with 2–2 and one unanswered question per round.
export async function seedTiedRegulation(database) {
  await database.exec(`
    UPDATE public.competition_matches SET score_a=6,score_b=6;
    WITH missing AS (
      SELECT r,n,row_number() OVER (ORDER BY r,n) AS seq
      FROM generate_series(1,3) r CROSS JOIN generate_series(1,5) n
      WHERE NOT EXISTS (SELECT FROM public.competition_plan WHERE round_number=r AND position=n)
    ), unused AS (
      SELECT id,row_number() OVER (ORDER BY id) AS seq FROM public.celebrities c
      WHERE NOT EXISTS (SELECT FROM public.competition_plan WHERE celebrity_id=c.id)
    )
    INSERT INTO public.competition_plan(match_id,round_number,position,topic_id,celebrity_id)
      SELECT m.id,r,n,(SELECT id FROM public.question_groups ORDER BY id LIMIT 1),u.id
      FROM missing JOIN unused u USING(seq) CROSS JOIN public.competition_matches m;
    UPDATE public.competition_plan p SET
      question_id=coalesce(question_id,gen_random_uuid()),game_image_id=a.id,
      deadline=now(),advance_confirmed_at=now(),revision=1,
      verdict=CASE WHEN position<=2 THEN 'A' WHEN position<=4 THEN 'B' ELSE 'none' END
      FROM public.game_image_assets a WHERE a.celebrity_id=p.celebrity_id AND (round_number,position)<>(3,5);
    INSERT INTO public.host_question_history(host_id,celebrity_id)
      SELECT h.id,p.celebrity_id FROM public.hosts h CROSS JOIN public.competition_plan p ON CONFLICT DO NOTHING;
  `)
}
