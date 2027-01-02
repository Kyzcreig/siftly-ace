/**
 * Keyword search rules shared by GET /api/bookmarks (what matches) and the search box (what it shows).
 * Every word must be in the post, in any order. A word matches from the start of a word, and a word of up to
 * three letters must be the whole word: "CI" finds "CI/CD", not "specific".
 */

const LETTER = '[\\p{Script=Latin}\\p{N}]'
const WHOLE_WORD_MAX = 3

export function searchWords(query: string): string[] {
  return query.split(/\s+/).filter(Boolean)
}

function wordSource(word: string): string {
  const literal = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const end = word.length <= WHOLE_WORD_MAX ? `s?(?!${LETTER})` : ''
  return `(?<!${LETTER})${literal}${end}`
}

export function matchesAllWords(text: string, words: string[]): boolean {
  return words.every((w) => new RegExp(wordSource(w), 'iu').test(text))
}

export interface ExcerptPart {
  text: string
  hit: boolean
}

const EXCERPT_LENGTH = 140
const LEAD_IN = 30

/** The stretch of the post that holds the most of the searched words, cut into plain and matched parts. */
export function searchExcerpt(text: string, query: string): ExcerptPart[] {
  const clean = text.replace(/https?:\/\/t\.co\/\S+/g, '').replace(/\s+/g, ' ').trim()
  const words = searchWords(query)
  if (words.length === 0) return clean ? [{ text: clean.slice(0, EXCERPT_LENGTH), hit: false }] : []

  const hits = [...clean.matchAll(new RegExp(words.map(wordSource).join('|'), 'giu'))]
    .map((m) => ({ start: m.index, end: m.index + m[0].length, word: m[0].toLowerCase() }))

  let from = 0
  let most = 0
  for (const hit of hits) {
    const near = hits.filter((h) => h.start >= hit.start && h.end <= hit.start + EXCERPT_LENGTH - LEAD_IN)
    const distinct = new Set(near.map((h) => h.word)).size
    if (distinct > most) {
      most = distinct
      from = hit.start
    }
  }
  // Start a little before the first match and end on a whole word, where the text has spaces.
  // A match near the start keeps the post's own beginning.
  const first = from
  from = Math.max(0, first - LEAD_IN)
  const space = clean.indexOf(' ', from)
  if (from > 0 && space >= 0 && space < first) from = space + 1
  let to = Math.min(clean.length, from + EXCERPT_LENGTH)
  if (to < clean.length) {
    const lastSpace = clean.lastIndexOf(' ', to)
    if (lastSpace > first + EXCERPT_LENGTH / 2) to = lastSpace
  }

  const parts: ExcerptPart[] = []
  let at = from
  const push = (end: number, hit: boolean) => {
    if (end > at) parts.push({ text: clean.slice(at, end), hit })
    at = end
  }
  for (const hit of hits) {
    if (hit.start < from || hit.end > to) continue
    push(hit.start, false)
    push(hit.end, true)
  }
  push(to, false)
  if (from > 0) parts.unshift({ text: '… ', hit: false })
  if (to < clean.length) parts.push({ text: ' …', hit: false })
  return parts
}
