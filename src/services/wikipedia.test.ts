import { afterEach, expect, it, vi } from 'vitest'
import { lookupPerson, parseArticle } from './wikipedia'

afterEach(() => {
  vi.unstubAllGlobals()
})
it('reads Chinese variants, mobile and canonical article links without query or fragment', () => {
  expect(parseArticle('https://zh.wikipedia.org/zh-tw/%E7%91%9E#bio')).toEqual({
    host: 'zh.wikipedia.org',
    title: '瑞',
  })
  expect(parseArticle('https://en.m.wikipedia.org/wiki/Ryan_Gosling?x=1').title).toBe('Ryan_Gosling')
  expect(parseArticle('https://ja.wikipedia.org/w/index.php?title=Example').title).toBe('Example')
})
it.each([
  'http://zh.wikipedia.org/wiki/Test',
  'https://zh.wikipedia.org.example.com/wiki/X',
  'https://zh.wikipedia.org/wiki/A%7CB',
  'https://zh.wikipedia.org/',
  'https://zh.wikipedia.org/wiki/%ZZ',
])('rejects %s', (link) => expect(() => parseArticle(link)).toThrow())
it('retains editable article data when labels and image are unavailable', async () => {
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({ query: { pages: [{ ns: 0, title: '人物', pageprops: { wikibase_item: 'Q123' } }] } }),
      )
      .mockRejectedValue(new Error()),
  )
  const result = await lookupPerson('https://zh.wikipedia.org/wiki/人物')
  expect(result).toMatchObject({ name: '人物', qid: 'Q123' })
  expect(result.image).toBeUndefined()
})
it('refuses disambiguation pages', async () => {
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValue(
        Response.json({
          query: { pages: [{ ns: 0, pageprops: { wikibase_item: 'Q123', disambiguation: '' } }] },
        }),
      ),
  )
  await expect(lookupPerson('https://zh.wikipedia.org/wiki/人')).rejects.toThrow('消歧義')
})
