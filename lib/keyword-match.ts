/**
 * Keyword search rules for GET /api/bookmarks.
 * Every word must be in the post, in any order. A word matches from the start of a word, and a word of up to
 * three letters must be the whole word: "CI" finds "CI/CD", not "specific".
 */

const LETTER = '[\\p{Script=Latin}\\p{N}]'
const WHOLE_WORD_MAX = 3

export function searchWords(query: string): string[] {
  return query.split(/\s+/).filter(Boolean)
}

function wordPattern(word: string): RegExp {
  const literal = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const end = word.length <= WHOLE_WORD_MAX ? `s?(?!${LETTER})` : ''
  return new RegExp(`(?<!${LETTER})${literal}${end}`, 'iu')
}

export function matchesAllWords(text: string, words: string[]): boolean {
  return words.every((w) => wordPattern(w).test(text))
}
