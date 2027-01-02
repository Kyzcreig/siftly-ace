/**
 * SQLite FTS5 virtual table for fast full-text search across bookmarks.
 * FTS5 uses Porter stemming and tokenization — much faster than LIKE '%keyword%' table scans.
 *
 * The table is rebuilt by the daily import and after categorize runs. At search time it provides ranked ID lists
 * that replace the LIKE-based keyword conditions in the search route.
 */

import prisma from '@/lib/db'

const FTS_TABLE = 'bookmark_fts'

export async function ensureFtsTable(): Promise<void> {
  await prisma.$executeRawUnsafe(`
    CREATE VIRTUAL TABLE IF NOT EXISTS ${FTS_TABLE} USING fts5(
      bookmark_id UNINDEXED,
      text,
      semantic_tags,
      entities,
      image_tags,
      tokenize='porter unicode61'
    )
  `)
}

/**
 * Rebuild the FTS5 table from all bookmarks and return how many it holds.
 * One transaction: a rebuild that dies halfway leaves the previous index in place.
 * The only writer of this table. Runs in the daily import, after a categorize run,
 * and by hand with scripts/rebuild-fts.ts.
 */
export async function rebuildFts(): Promise<number> {
  await ensureFtsTable()
  const [, inserted] = await prisma.$transaction([
    prisma.$executeRawUnsafe(`DELETE FROM ${FTS_TABLE}`),
    prisma.$executeRawUnsafe(`
      INSERT INTO ${FTS_TABLE}(bookmark_id, text, semantic_tags, entities, image_tags)
      SELECT b.id, b.text, coalesce(b.semanticTags, ''), coalesce(b.entities, ''),
        coalesce((SELECT group_concat(m.imageTags, ' ') FROM MediaItem m WHERE m.bookmarkId = b.id), '')
      FROM Bookmark b
    `),
  ])
  return inserted
}

let warnedEmpty = false

/** An empty index looks like "no match" to the caller, so say it once per process. */
async function warnIfEmpty(): Promise<void> {
  if (warnedEmpty) return
  const [row] = await prisma.$queryRaw<{ empty: number | bigint }[]>`
    SELECT EXISTS(SELECT 1 FROM Bookmark) AND NOT EXISTS(SELECT 1 FROM bookmark_fts) AS empty
  `
  if (!Number(row.empty)) return
  warnedEmpty = true
  console.warn('[fts] bookmark_fts is empty while posts exist: search uses the newest matches, not the best. Fill it: npx tsx scripts/rebuild-fts.ts')
}

/**
 * Search FTS5 table for bookmarks matching the given keywords.
 * Returns bookmark IDs ordered by relevance rank.
 * Returns [] on error (caller should fall back to LIKE queries).
 */
export async function ftsSearch(keywords: string[]): Promise<string[]> {
  if (keywords.length === 0) return []

  try {
    await ensureFtsTable()

    // Quote each keyword: bare, `c++` or `gpt-6` is a syntax error and AND / NEAR an operator
    const terms = keywords
      .map((kw) => kw.replace(/"/g, ' ').trim())
      .filter((kw) => kw.length >= 2)
      .map((kw) => `"${kw}"`)

    if (terms.length === 0) return []

    // Build FTS5 MATCH query with OR between terms
    const matchQuery = terms.join(' OR ')

    const results = await prisma.$queryRaw<{ bookmark_id: string }[]>`
      SELECT bookmark_id FROM bookmark_fts
      WHERE bookmark_fts MATCH ${matchQuery}
      ORDER BY rank
      LIMIT 150
    `
    if (results.length === 0) await warnIfEmpty()
    return results.map((r) => r.bookmark_id)
  } catch (err) {
    console.error('[fts] search failed, falling back to the newest matches:', err)
    return []
  }
}
