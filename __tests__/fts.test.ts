/** The search index (bookmark_fts) against a real SQLite file: filled whole, never left empty, never silent. */
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const POSTS: [id: string, day: string, text: string][] = [
  ['a-new', '2026-12-30', 'One long post that only says agent once, between many other words about a day at the sea with friends'],
  ['b-cpp', '2026-12-02', 'C++ templates'],
  ['c-gpt', '2026-12-01', 'GPT-6 is out'],
  ['z-old', '2025-01-01', 'agent memory: how an agent keeps its memory'],
]

let dir: string
let db: Database.Database
let fts: typeof import('@/lib/fts')

const count = () => (db.prepare('SELECT count(*) AS n FROM bookmark_fts').get() as { n: number }).n
const run = (...args: string[]) =>
  spawnSync(process.execPath, ['node_modules/tsx/dist/cli.mjs', ...args], { encoding: 'utf8', env: process.env })

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'siftly-fts-'))
  const file = join(dir, 'test.db')
  db = new Database(file)
  const migrations = join(process.cwd(), 'prisma', 'migrations')
  for (const name of readdirSync(migrations).sort()) {
    if (!name.endsWith('.toml')) db.exec(readFileSync(join(migrations, name, 'migration.sql'), 'utf8'))
  }
  const insert = db.prepare(
    "INSERT INTO Bookmark (id, tweetId, text, authorHandle, authorName, tweetCreatedAt, importedAt, rawJson) VALUES (?, ?, ?, 'a', 'A', ?, ?, '{}')",
  )
  for (const [id, day, text] of POSTS) insert.run(id, id, text, `${day}T12:00:00.000+00:00`, `${day}T12:00:00.000+00:00`)
  const media = db.prepare("INSERT INTO MediaItem (id, bookmarkId, type, url, imageTags) VALUES (?, 'b-cpp', 'photo', 'u', ?)")
  media.run('m1', '{"tags":["whiteboard"]}')
  media.run('m2', null)
  media.run('m3', '{"tags":["giraffe"]}')
  process.env.DATABASE_URL = `file:${file}`
})

beforeEach(async () => {
  vi.resetModules()
  delete (globalThis as { prisma?: unknown }).prisma
  fts = await import('@/lib/fts')
  await fts.ensureFtsTable()
  db.exec('DELETE FROM bookmark_fts')
})

afterEach(() => vi.restoreAllMocks())

afterAll(() => {
  db.close()
  delete process.env.DATABASE_URL
  rmSync(dir, { recursive: true, force: true })
})

describe('bookmark_fts', () => {
  it('holds every post once after a rebuild, with the tags of all its media, and ranks the best fit first', async () => {
    await fts.rebuildFts()
    expect(await fts.rebuildFts()).toBe(POSTS.length)
    expect(count()).toBe(POSTS.length)
    expect(await fts.ftsSearch(['agent', 'memory'])).toEqual(['z-old', 'a-new'])
    expect(await fts.ftsSearch(['whiteboard'])).toEqual(['b-cpp'])
    expect(await fts.ftsSearch(['giraffe'])).toEqual(['b-cpp'])
  })

  it('keeps the previous index when a rebuild fails halfway', async () => {
    await fts.rebuildFts()
    db.exec('ALTER TABLE MediaItem RENAME TO MediaItemGone')
    try {
      await expect(fts.rebuildFts()).rejects.toThrow()
    } finally {
      db.exec('ALTER TABLE MediaItemGone RENAME TO MediaItem')
    }
    expect(count()).toBe(POSTS.length)
  })

  it.each(['c++', 'gpt-6', 'AND', 'OR', 'NOT', 'NEAR', 'near(', 'text:x', '"', 'a"b', '++'])(
    'still finds the other words when one of them is %s',
    async (word) => {
      await fts.rebuildFts()
      expect(await fts.ftsSearch([word, 'memory'])).toContain('z-old')
    },
  )

  it('says once that the index is empty while posts exist, and nothing when a filled index has no match', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await fts.rebuildFts()
    expect(await fts.ftsSearch(['bicycle'])).toEqual([])
    expect(warn).not.toHaveBeenCalled()

    db.exec('DELETE FROM bookmark_fts')
    expect(await fts.ftsSearch(['agent'])).toEqual([])
    expect(await fts.ftsSearch(['agent'])).toEqual([])
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][0]).toContain('bookmark_fts is empty')
  })

  it('is filled by the command of the daily import, and the command-line search then returns the best match first', async () => {
    const { buildDailyIngestStages } = await import('@/scripts/daily-ingest')
    const stage = buildDailyIngestStages().find((s) => s.name === 'fts')
    const rebuilt = run(...(stage?.args.slice(1) ?? []))
    expect(rebuilt.stdout).toContain(`rows=${POSTS.length}`)
    expect(count()).toBe(POSTS.length)

    const search = run('cli/siftly.ts', 'search', 'agent memory', '--limit', '1')
    expect(JSON.parse(search.stdout).bookmarks.map((b: { id: string }) => b.id)).toEqual(['z-old'])
  }, 60_000)
})
