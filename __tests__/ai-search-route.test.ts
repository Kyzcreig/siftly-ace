/**
 * Route-level integration test for POST /api/search/ai — Wave 5 Feature 3 hardening.
 *
 * The pure resolver (ai-provider-resolve.test.ts) proves the DECISION logic. This test
 * proves the WIRING: that the real route handler actually probes key availability at
 * request time and short-circuits the 90s CLI agentic path. We drive the real handler
 * with mocked boundaries (prisma, SDK client, CLI libs) and assert the hardened
 * behaviors that a screenshot/unit test would miss:
 *
 *   1. DB provider=anthropic but only OPENAI_API_KEY present -> resolves via OpenAI SDK,
 *      returns 200, and NEVER calls the codex/claude CLI (no 90s hang).
 *   2. No usable key for ANY provider -> fast clear 400 with the provider named, and the
 *      CLI is never invoked.
 *   3. Empty query -> fast 400 (basic guard intact).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// ── Mock boundaries BEFORE importing the route ────────────────────────────────
const settingValues = new Map<string, string>()
const bookmarkFindMany = vi.fn()
const categoryFindMany = vi.fn(async () => [])

vi.mock('@/lib/db', () => ({
  default: {
    setting: {
      findUnique: vi.fn(async ({ where: { key } }: { where: { key: string } }) => {
        const v = settingValues.get(key)
        return v === undefined ? null : { key, value: v }
      }),
    },
    bookmark: { findMany: (...args: unknown[]) => (bookmarkFindMany as (...a: unknown[]) => unknown)(...args) },
    category: { findMany: (...args: unknown[]) => (categoryFindMany as (...a: unknown[]) => unknown)(...args) },
  },
}))

vi.mock('@/lib/fts', () => ({ ftsSearch: vi.fn(async () => []) }))
vi.mock('@/lib/search-utils', () => ({ extractKeywords: (q: string) => q.split(/\s+/).filter(Boolean) }))

// SDK client mock — returns one valid match so the OpenAI path can "succeed".
const createMessage = vi.fn(async () => ({
  text: JSON.stringify({
    queryIntent: 'test',
    matches: [{ id: 'bk1', score: 0.9, reason: 'matches the query well' }],
    explanation: 'found one',
  }),
}))
const resolveAIClientForProvider = vi.fn(async (provider: string) => ({ provider, createMessage }))
vi.mock('@/lib/ai-client', async (importOriginal) => ({
  // Real env reading; its client's SDK call is stubbed per test through fetch.
  resolveSubscriptionClient: (await importOriginal<typeof import('@/lib/ai-client')>()).resolveSubscriptionClient,
  resolveAIClientForProvider: (...args: unknown[]) => (resolveAIClientForProvider as (...a: unknown[]) => unknown)(...args),
}))

// CLI libs — spied so we can PROVE they are never called on the hardened paths.
const codexPrompt = vi.fn(async () => ({ success: true, data: '{"matches":[],"explanation":"cli"}' }))
const claudePrompt = vi.fn(async () => ({ success: true, data: '{"matches":[],"explanation":"cli"}' }))
const getCodexCliAvailability = vi.fn(async () => true)
const getCliAvailability = vi.fn(async () => true)
vi.mock('@/lib/codex-cli', () => ({
  codexPrompt: (...a: unknown[]) => (codexPrompt as (...x: unknown[]) => unknown)(...a),
  getCodexCliAvailability: () => getCodexCliAvailability(),
}))
vi.mock('@/lib/claude-cli-auth', () => ({
  claudePrompt: (...a: unknown[]) => (claudePrompt as (...x: unknown[]) => unknown)(...a),
  getCliAvailability: () => getCliAvailability(),
  modelNameToCliAlias: (m: string) => m,
}))

import { POST } from '@/app/api/search/ai/route'
import { ftsSearch } from '@/lib/fts'

function makeRequest(body: unknown) {
  return new Request('http://localhost/api/search/ai', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }) as unknown as Parameters<typeof POST>[0]
}

const ENV_KEYS = ['SIFTLY_TRANSLATE_BASE_URL', 'SIFTLY_TRANSLATE_API_KEY', 'SIFTLY_TRANSLATE_MODEL', 'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'ANTHROPIC_API_KEY', 'ANTHROPIC_CLI_KEY', 'ANTHROPIC_BASE_URL', 'MINIMAX_API_KEY', 'MINIMAX_BASE_URL']
const savedEnv: Record<string, string | undefined> = {}

beforeEach(() => {
  vi.clearAllMocks()
  settingValues.clear()
  for (const k of ENV_KEYS) { savedEnv[k] = process.env[k]; delete process.env[k] }
  // One candidate bookmark so the handler reaches the AI step.
  bookmarkFindMany.mockImplementation(async () => [{
    id: 'bk1', tweetId: '1', text: 'a tweet about local LLM inference', authorHandle: 'a', authorName: 'A',
    tweetCreatedAt: new Date(), importedAt: new Date(), semanticTags: null, entities: null,
    mediaItems: [], categories: [],
  }])
})

afterEach(() => {
  vi.unstubAllGlobals()
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k]
    else process.env[k] = savedEnv[k]
  }
})

describe('POST /api/search/ai — F3 hardening (wiring)', () => {
  it('DB provider=anthropic but only OPENAI key present -> OpenAI SDK, 200, NEVER the 90s CLI', async () => {
    settingValues.set('aiProvider', 'anthropic') // preferred = anthropic (unusable: no anthropic key)
    process.env.OPENAI_API_KEY = 'fake-test-key-not-a-secret'

    const res = await POST(makeRequest({ query: 'anthropic-preferred openai-key case' }))
    expect(res.status).toBe(200)
    const data = await res.json() as { bookmarks: unknown[]; explanation: string }
    expect(data.bookmarks.length).toBe(1)
    // Resolved provider must be the auto-picked openai, not the preferred anthropic.
    expect(resolveAIClientForProvider).toHaveBeenCalledWith('openai', expect.anything())
    // The hardening guarantee: the agentic CLI path was never touched.
    expect(codexPrompt).not.toHaveBeenCalled()
    expect(claudePrompt).not.toHaveBeenCalled()
  })

  it('no usable key for any provider -> fast 400 naming the provider, CLI never invoked', async () => {
    settingValues.set('aiProvider', 'anthropic')
    // no env keys set (beforeEach cleared them), no DB keys -> nothing usable

    const res = await POST(makeRequest({ query: 'anything' }))
    expect(res.status).toBe(400)
    const data = await res.json() as { error: string; provider: string }
    expect(data.provider).toBe('anthropic')
    expect(data.error).toMatch(/no usable/i)
    expect(resolveAIClientForProvider).not.toHaveBeenCalled()
    expect(codexPrompt).not.toHaveBeenCalled()
    expect(claudePrompt).not.toHaveBeenCalled()
  })

  it('empty query -> fast 400 (basic guard intact)', async () => {
    const res = await POST(makeRequest({ query: '   ' }))
    expect(res.status).toBe(400)
    expect(codexPrompt).not.toHaveBeenCalled()
    expect(claudePrompt).not.toHaveBeenCalled()
  })

  it('DB provider=openai with the key present -> uses openai directly (db-preferred, no auto-pick)', async () => {
    settingValues.set('aiProvider', 'openai')
    process.env.OPENAI_API_KEY = 'fake-test-key-not-a-secret'

    const res = await POST(makeRequest({ query: 'openai-preferred direct case' }))
    expect(res.status).toBe(200)
    expect(resolveAIClientForProvider).toHaveBeenCalledWith('openai', expect.anything())
    expect(codexPrompt).not.toHaveBeenCalled()
    expect(claudePrompt).not.toHaveBeenCalled()
  })
})

describe('POST /api/search/ai: dates', () => {
  const promptFor = async (query: string) => {
    process.env.OPENAI_API_KEY = 'fake-test-key-not-a-secret'
    expect((await POST(makeRequest({ query }))).status).toBe(200)
    const [call] = createMessage.mock.calls[0] as unknown as [{ messages: { content: string }[] }]
    return call.messages[0].content
  }

  it('tells the model today and the day each post was posted', async () => {
    const prompt = await promptFor('date test')
    const today = new Date().toLocaleDateString('en-CA')
    expect(prompt).toContain(`TODAY: ${today}`)
    expect(prompt).toContain(`[bk1]\nposted: ${today}\ntext: `)
  })

  it('"last month" only looks at posts of last month, and does not search for the words', async () => {
    await promptFor('agents from last month')
    const now = new Date()
    const range = { gte: new Date(now.getFullYear(), now.getMonth() - 1, 1), lt: new Date(now.getFullYear(), now.getMonth(), 1) }
    const wheres = bookmarkFindMany.mock.calls.map(([a]) => (a as { where: Record<string, unknown> }).where)
    const searched = wheres.filter((w) => w.id !== 'never')
    expect(searched).toHaveLength(2)
    for (const w of searched) expect(w.tweetCreatedAt).toEqual(range)
    expect(ftsSearch).not.toHaveBeenCalled()
    expect(JSON.stringify(searched)).not.toMatch(/"(last|month)"/)
  })

  it('asks the word index without a category, not inside one: its best 150 are picked before the category applies', async () => {
    await promptFor('agents')
    expect(ftsSearch).toHaveBeenCalledTimes(1)
    await POST(makeRequest({ query: 'agents', category: 'design' }))
    expect(ftsSearch).toHaveBeenCalledTimes(1)
  })
})

describe('POST /api/search/ai: subscription proxy', () => {
  const proxyFetch = (status: number, body: unknown) =>
    vi.fn(async (..._args: [unknown, RequestInit?]) =>
      new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }))

  beforeEach(() => {
    process.env.SIFTLY_TRANSLATE_BASE_URL = 'http://proxy.test/v1'
    process.env.SIFTLY_TRANSLATE_API_KEY = 'fake-caller-key'
    // A metered key is also present: it must not be used.
    settingValues.set('aiProvider', 'openai')
    process.env.OPENAI_API_KEY = 'fake-test-key-not-a-secret'
  })

  it('answers through the proxy with the caller key, not the metered provider', async () => {
    const content = JSON.stringify({ matches: [{ id: 'bk1', score: 0.9, reason: 'r' }], explanation: 'found' })
    const fetchMock = proxyFetch(200, { choices: [{ message: { role: 'assistant', content } }] })
    vi.stubGlobal('fetch', fetchMock)

    const res = await POST(makeRequest({ query: 'proxy answers' }))
    expect(res.status).toBe(200)
    expect((await res.json() as { bookmarks: unknown[] }).bookmarks).toHaveLength(1)
    const [url, init] = fetchMock.mock.calls[0]
    expect(String(url)).toBe('http://proxy.test/v1/chat/completions')
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer fake-caller-key')
    expect(JSON.parse(String(init?.body)).model).toBe('terra')
    expect(resolveAIClientForProvider).not.toHaveBeenCalled()
  })

  it('proxy failure -> 502, never the metered provider or a CLI', async () => {
    vi.stubGlobal('fetch', proxyFetch(401, { error: { message: 'no' } }))

    const res = await POST(makeRequest({ query: 'proxy refuses' }))
    expect(res.status).toBe(502)
    expect(resolveAIClientForProvider).not.toHaveBeenCalled()
    expect(codexPrompt).not.toHaveBeenCalled()
    expect(claudePrompt).not.toHaveBeenCalled()
  })
})
