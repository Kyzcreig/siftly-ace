import React from 'react'
import { expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'

vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams('q=faster CI') }))
// The card imports it, and its CSS modules do not load in node.
vi.mock('react-tweet', () => ({ EmbeddedTweet: () => null }))

import BookmarksPage from '@/app/bookmarks/page'

it('opens with the words of the address in the search box', () => {
  const input = renderToStaticMarkup(<BookmarksPage />).match(/<input[^>]*placeholder="Search bookmarks..."[^>]*>/)?.[0]
  expect(input).toContain('value="faster CI"')
})
