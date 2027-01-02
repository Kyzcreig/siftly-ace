/** GET /api/bookmarks?q= against a real SQLite file: which posts a few typed words find. */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { NextRequest } from 'next/server'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { searchExcerpt } from '@/lib/keyword-match'

const POSTS: [id: string, day: string, text: string][] = [
  ['theo', '2026-12-24', 'Make your CI way faster (and cheaper): I am tired of our CI being so slow.'],
  ['rajat', '2026-12-23', 'i think making ci/cd ridiculously fast is the way, 59 ways to get faster builds'],
  ['locker', '2026-11-28', '81% faster CI job by avoiding TypeScript parsing'],
  ['special', '2026-12-31', 'A faster way to do something specific, especially with decisions'],
  ['cjk', '2026-12-01', '用Claude写代码 错误模式'],
]

let dir: string
let search: (q: string, extra?: string) => Promise<{ ids: string[]; total: number }>

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'siftly-search-'))
  const file = join(dir, 'test.db')
  const db = new Database(file)
  const migrations = join(process.cwd(), 'prisma', 'migrations')
  for (const name of readdirSync(migrations).sort()) {
    if (!name.endsWith('.toml')) db.exec(readFileSync(join(migrations, name, 'migration.sql'), 'utf8'))
  }
  const insert = db.prepare(
    "INSERT INTO Bookmark (id, tweetId, text, authorHandle, authorName, tweetCreatedAt, importedAt, rawJson) VALUES (?, ?, ?, 'a', 'A', ?, ?, '{}')",
  )
  for (const [id, day, text] of POSTS) insert.run(id, id, text, `${day}T12:00:00.000+00:00`, `${day}T12:00:00.000+00:00`)
  db.close()

  process.env.DATABASE_URL = `file:${file}`
  const { GET } = await import('@/app/api/bookmarks/route')
  search = async (q, extra = '') => {
    const res = await GET(new NextRequest(`http://test/api/bookmarks?q=${encodeURIComponent(q)}${extra}`))
    const body = (await res.json()) as { bookmarks: { id: string }[]; total: number }
    return { ids: body.bookmarks.map((b) => b.id), total: body.total }
  }
})

afterAll(() => {
  delete process.env.DATABASE_URL
  rmSync(dir, { recursive: true, force: true })
})

describe('keyword search', () => {
  it('finds posts that hold all the words, in any order and apart from each other', async () => {
    expect((await search('CI faster')).ids).toEqual(['theo', 'rajat', 'locker'])
    expect((await search('faster CI')).ids).toEqual(['theo', 'rajat', 'locker'])
  })

  it('reads a short word as a word, not as letters inside other words', async () => {
    expect((await search('CI')).ids).not.toContain('special')
  })

  it('pages and counts the matches, in the asked order', async () => {
    expect(await search('CI', '&limit=1&page=2')).toEqual({ ids: ['rajat'], total: 3 })
    expect((await search('CI', '&sort=oldest')).ids).toEqual(['locker', 'rajat', 'theo'])
  })

  it('still finds something while a word is half typed, and inside text without spaces', async () => {
    expect((await search('spe')).ids).toEqual(['special'])
    expect((await search('cript')).ids).toEqual(['locker'])
    expect((await search('错误')).ids).toEqual(['cjk'])
    expect((await search('claude')).ids).toEqual(['cjk'])
  })

  it('finds nothing when one of the words is missing', async () => {
    expect(await search('CI bicycle')).toEqual({ ids: [], total: 0 })
  })
})

describe('search result text', () => {
  const show = (text: string, q: string) => searchExcerpt(text, q).map((p) => (p.hit ? `[${p.text}]` : p.text)).join('')

  it('marks the searched words', () => {
    expect(show('Make your CI way faster, not special https://t.co/abc', 'ci faster')).toBe('Make your [CI] way [faster], not special')
  })

  it('shows the part of a long post where the words are', () => {
    const shown = show(`${'Stop reviewing code line by line. '.repeat(10)}Then make CI much faster today.`, 'CI faster')
    expect(shown.startsWith('… ')).toBe(true)
    expect(shown).toContain('make [CI] much [faster] today.')
  })

  it('says so when the post goes on, and stops on a whole word', () => {
    expect(show('CI runs again. '.repeat(20), 'bicycle')).toMatch(/^CI runs .* (CI|runs|again\.) …$/)
  })

  it('keeps the match in view in text without spaces', () => {
    expect(show(`${'写'.repeat(300)}错误${'写'.repeat(300)}`, '错误')).toContain('写[错误]写')
  })

  it('shows the beginning when no word is matched', () => {
    expect(show('TypeScript parsing', 'cript')).toBe('TypeScript parsing')
  })
})
