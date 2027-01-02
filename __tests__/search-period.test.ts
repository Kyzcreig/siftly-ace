import { describe, expect, it } from 'vitest'
import { parseSearchPeriod } from '@/lib/search-period'

// A Thursday, late in the month: the newest posts are all from this month.
const NOW = new Date(2027, 0, 28, 15, 0)
const day = (d: Date) => d.toLocaleDateString('en-CA')
const read = (q: string, now = NOW) => {
  const p = parseSearchPeriod(q, now)
  return p && [day(p.from), day(p.to), p.rest]
}

describe('parseSearchPeriod (end day is exclusive)', () => {
  it.each([
    ['AI agents from last month', '2026-12-01', '2027-01-01', 'AI agents'],
    ['faster CI, from the last month', '2026-12-29', '2027-01-29', 'faster CI,'],
    ['past 2 weeks design', '2027-01-14', '2027-01-29', 'design'],
    ['last week', '2027-01-18', '2027-01-25', ''],
    ['memes this week', '2027-01-25', '2027-01-29', 'memes'],
    ['tools since last month', '2026-12-01', '2027-01-29', 'tools'],
    ['yesterday', '2027-01-27', '2027-01-28', ''],
    ['agents in October', '2026-10-01', '2026-11-01', 'agents'],
    ['agents January 2025', '2025-01-01', '2025-02-01', 'agents'],
    ['crypto from 2024', '2024-01-01', '2025-01-01', 'crypto'],
  ])('%s', (q, from, to, rest) => {
    expect(read(q)).toEqual([from, to, rest])
  })

  it('last month on the 31st is the month before, and crosses the year', () => {
    expect(read('last month', new Date(2027, 2, 31))).toEqual(['2027-02-01', '2027-03-01', ''])
    expect(read('last month', new Date(2027, 0, 1))).toEqual(['2026-12-01', '2027-01-01', ''])
  })

  it.each(['something I may use', 'march of progress', 'GPT 2024 prices', 'how to last longer', 'month planner'])(
    'names no time: %s', (q) => expect(read(q)).toBeNull(),
  )
})
