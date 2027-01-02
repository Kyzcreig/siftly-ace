/**
 * Finds the time a search names ("from last month", "in October", "past 2 weeks") so the search can
 * look at the posts of that time. The AI only ever sees about 150 posts, mostly the newest ones.
 *
 * "last month" is the calendar month before this one; "the last month" and "past month" run up to now.
 */
export interface SearchPeriod {
  from: Date
  /** Exclusive */
  to: Date
  /** The query without the words that named the time */
  rest: string
}

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december']
const LEAD = '(?:\\b(?:from|in|during|within|over|since)\\s+)'
const UNIT = '(day|week|month|year)'

/** Midnight at the start of the calendar unit `back` units before the one `now` is in; weeks start on Monday. */
function startOf(unit: string, now: Date, back = 0): Date {
  const [y, m, d] = [now.getFullYear(), now.getMonth(), now.getDate()]
  if (unit === 'year') return new Date(y - back, 0, 1)
  if (unit === 'month') return new Date(y, m - back, 1)
  if (unit === 'week') return new Date(y, m, d - ((now.getDay() + 6) % 7) - 7 * back)
  return new Date(y, m, d - back)
}

/** `n` units before `now`, to the start of that day. */
function ago(unit: string, now: Date, n: number): Date {
  const [y, m, d] = [now.getFullYear(), now.getMonth(), now.getDate()]
  if (unit === 'year') return new Date(y - n, m, d)
  if (unit === 'month') return new Date(y, m, d - 30 * n)
  return new Date(y, m, d - (unit === 'week' ? 7 : 1) * n)
}

export function parseSearchPeriod(query: string, now = new Date()): SearchPeriod | null {
  const end = startOf('day', now, -1)
  const since = (words: string) => /^since\b/i.test(words)

  const rules: [RegExp, (m: RegExpMatchArray) => [Date, Date]][] = [
    [new RegExp(`${LEAD}?\\b(?:the\\s+)?(?:last|past)\\s+(\\d{1,3})\\s+${UNIT}s?\\b`, 'i'),
      (m) => [ago(m[2].toLowerCase(), now, Number(m[1])), end]],
    [new RegExp(`${LEAD}?\\b(?:the\\s+(?:last|past)|past)\\s+${UNIT}\\b`, 'i'),
      (m) => [ago(m[1].toLowerCase(), now, 1), end]],
    [new RegExp(`${LEAD}?\\blast\\s+${UNIT}\\b`, 'i'),
      (m) => [startOf(m[1].toLowerCase(), now, 1), since(m[0]) ? end : startOf(m[1].toLowerCase(), now)]],
    [new RegExp(`${LEAD}?\\bthis\\s+(week|month|year)\\b`, 'i'),
      (m) => [startOf(m[1].toLowerCase(), now), end]],
    [new RegExp(`${LEAD}?\\b(today|yesterday)\\b`, 'i'),
      (m) => /yesterday/i.test(m[1]) ? [startOf('day', now, 1), since(m[0]) ? end : startOf('day', now)] : [startOf('day', now), end]],
    // A month needs a word before it or a year after it: "may" and "march" are also plain words.
    [new RegExp(`(?:${LEAD}(${MONTHS.join('|')})(?:\\s+(20\\d\\d))?|\\b(${MONTHS.join('|')})\\s+(20\\d\\d))\\b`, 'i'),
      (m) => {
        const month = MONTHS.indexOf((m[1] ?? m[3]).toLowerCase())
        const named = m[2] ?? m[4]
        const year = named ? Number(named) : now.getFullYear() - (month > now.getMonth() ? 1 : 0)
        return [new Date(year, month, 1), since(m[0]) ? end : new Date(year, month + 1, 1)]
      }],
    [new RegExp(`${LEAD}(20\\d\\d)\\b`, 'i'),
      (m) => [new Date(Number(m[1]), 0, 1), since(m[0]) ? end : new Date(Number(m[1]) + 1, 0, 1)]],
  ]

  for (const [pattern, range] of rules) {
    const m = query.match(pattern)
    if (!m) continue
    const [from, to] = range(m)
    return { from, to, rest: query.replace(m[0], ' ').replace(/\s+/g, ' ').trim() }
  }
  return null
}
