import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { FONT, STYLE } from '../scripts/html_report'

// Neon Noir palette gate for the brief report (morning digest, x-feed brief), hermes-home t_2e94115c.
// The style block must be the docs.ace re-skin catalogue's replacement for the former Luxe Noir
// STYLE (hermes-home var/docs-portal/reskin/catalogue.json, entry fa14fd5c0f4d ->
// replacements/brief-report.css), so new briefs and re-skinned archived briefs carry the same bytes.
const CATALOGUE_REPLACEMENT_SHA256 = 'b19b3e8298d45784e27733f3785e5ffd47f32beedc90c7717e5f367ac99b0e49'

// neon-noir.tokens.json colours (hermes-skills design-md/references), the only hexes allowed.
const NEON = new Set([
  '#22e4ff', '#0c070d', '#150e15', '#1d151d', '#261d26', '#1b131b', '#322732', '#f3eaf1', '#b5a5b5',
  '#907e90', '#172c36', '#44e7ef', '#f6c5f1', '#fd60d9', '#1a242b', '#2c202b', '#2c1629',
])

describe('brief report theme', () => {
  it('is the catalogue replacement block, byte for byte', () => {
    const block = `<style>${STYLE}</style>`
    expect(createHash('sha256').update(block, 'utf8').digest('hex')).toBe(CATALOGUE_REPLACEMENT_SHA256)
  })

  it('uses only Neon Noir colours', () => {
    const hexes = (STYLE.match(/#[0-9a-fA-F]{3,8}\b/g) ?? []).map((h) => h.toLowerCase())
    expect(hexes.length).toBeGreaterThan(0)
    expect(hexes.filter((h) => !NEON.has(h))).toEqual([])
    expect(STYLE).not.toContain('201,162,94') // the Luxe gold as rgba
  })

  it('loads no webfont', () => {
    expect(FONT).toBe('')
    expect(STYLE).not.toMatch(/Fraunces|Inter Tight|fonts\.googleapis|@font-face/)
  })
})
