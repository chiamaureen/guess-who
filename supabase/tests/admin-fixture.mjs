import { readFile } from 'node:fs/promises'
import { createGameFixture } from './game-fixture.mjs'

export async function createAdminFixture() {
  const fixture = await createGameFixture()
  const filename = '20261225020000_edit_catalog_details.sql'
  const draft = await readFile(new URL('../migration-drafts/' + filename, import.meta.url), 'utf8')
    .catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
  if (draft) await fixture.database.exec(draft)
  return fixture
}
