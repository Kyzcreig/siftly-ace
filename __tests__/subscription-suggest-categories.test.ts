/**
 * "Suggest categories" asks the subscription proxy, and nothing else, when it is configured.
 * A proxy failure is returned as the error.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

vi.mock('@/lib/db', () => ({
  default: {
    setting: { findUnique: vi.fn(async () => null) },
    bookmark: {
      findMany: vi.fn(async () => Array.from({ length: 100 }, (_, i) => ({
        id: `b${i}`, tweetId: String(i), text: `tweet ${i}`, authorHandle: 'a', semanticTags: null, entities: null,
      }))),
    },
  },
}))

const cliPrompt = vi.fn(async () => ({ success: true, data: '{"suggestions":[]}' }))
vi.mock('@/lib/codex-cli', () => ({ codexPrompt: () => cliPrompt(), getCodexCliAvailability: async () => true }))
vi.mock('@/lib/claude-cli-auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/claude-cli-auth')>()),
  claudePrompt: () => cliPrompt(),
  getCliAvailability: async () => true,
}))

import { GET } from '@/app/api/categories/suggest/route'

function stubFetch(status: number, content: string) {
  const mock = vi.fn(async (_input: unknown, _init?: RequestInit) => Response.json(
    status === 200 ? { choices: [{ message: { role: 'assistant', content } }] } : { error: { message: 'refused' } },
    { status },
  ))
  vi.stubGlobal('fetch', mock)
  return mock
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubEnv('SIFTLY_TRANSLATE_BASE_URL', 'http://proxy.test/v1')
  vi.stubEnv('SIFTLY_TRANSLATE_API_KEY', 'fake-caller-key')
  vi.stubEnv('SIFTLY_TRANSLATE_MODEL', 'terra')
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

it('returns the proxy model\'s suggestions, never the CLI', async () => {
  const fetchMock = stubFetch(200, '{"suggestions":[{"name":"Rust Programming","exampleTweetIds":["3"]}]}')
  const res = await GET()
  expect(res.status).toBe(200)
  const { suggestions } = await res.json()
  expect(suggestions).toMatchObject([{ slug: 'rust-programming', exampleBookmarks: [{ tweetId: '3' }] }])
  expect(fetchMock).toHaveBeenCalledTimes(1)
  expect(String(fetchMock.mock.calls[0][0])).toBe('http://proxy.test/v1/chat/completions')
  expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body)).model).toBe('terra')
  expect(cliPrompt).not.toHaveBeenCalled()
})

it('proxy failure is the error, no other provider or CLI is asked', async () => {
  const fetchMock = stubFetch(401, '')
  const res = await GET()
  expect(res.status).toBe(500)
  expect((await res.json()).error).toMatch(/^Category suggestion failed: 401/)
  expect(fetchMock).toHaveBeenCalledTimes(1)
  expect(cliPrompt).not.toHaveBeenCalled()
})
