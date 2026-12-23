import { readFile, readdir } from 'node:fs/promises'

export const competitionMigration = '20261223010000_competition_rooms.sql'

// Upgrade tests deliberately start before T01. Browser fixtures already run
// every tracked migration, so only add the draft there until it is promoted.
export async function applyCompetitionMigration(database, { afterTracked = false } = {}) {
  const tracked = new URL('../migrations/', import.meta.url)
  const promoted = (await readdir(tracked)).includes(competitionMigration)
  if (promoted && afterTracked) return
  const folder = promoted ? tracked : new URL('../migration-drafts/', import.meta.url)
  await database.exec(await readFile(new URL(competitionMigration, folder), 'utf8'))
}
