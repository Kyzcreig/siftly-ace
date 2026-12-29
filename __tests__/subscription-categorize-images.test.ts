/**
 * Categorize and image analysis ask the subscription proxy, and nothing else, when it is
 * configured. A proxy failure is reported and leaves the images untagged so they are retried.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mediaUpdate = vi.fn(async (_args: { data: { imageTags: string } }) => ({}))
vi.mock('@/lib/db', () => ({
  default: {
    // A metered key is saved in Settings: it must not be used.
    setting: {
      findUnique: vi.fn(async ({ where: { key } }: { where: { key: string } }) =>
        ({ aiProvider: { value: 'openai' }, openaiApiKey: { value: 'fake-metered-key' } })[key] ?? null),
    },
    mediaItem: {
      findMany: vi.fn(async () => [{ id: 'm1', url: 'https://img.test/a.jpg', thumbnailUrl: null, type: 'photo' }]),
      findFirst: vi.fn(async () => null),
      count: vi.fn(async () => 1),
      update: (args: { data: { imageTags: string } }) => mediaUpdate(args),
    },
  },
}))

const cliPrompt = vi.fn(async () => ({ success: true, data: '[]' }))
let cliAvailable = true
vi.mock('@/lib/codex-cli', () => ({
  codexPrompt: () => cliPrompt(),
  getCodexCliAvailability: async () => cliAvailable,
}))

import { POST } from '@/app/api/analyze/images/route'
import { resolveSubscriptionClient } from '@/lib/ai-client'
import { categorizeBatch } from '@/lib/categorizer'
import { analyzeBatch, enrichBatchSemanticTags } from '@/lib/vision-analyzer'

type FetchArgs = [input: unknown, init?: RequestInit]
function stubFetch(status: number, content: string) {
  const mock = vi.fn(async (...[input]: FetchArgs) => {
    if (String(input).startsWith('https://img.test/')) return new Response(new Uint8Array(1000))
    return Response.json(
      status === 200 ? { choices: [{ message: { role: 'assistant', content } }] } : { error: { message: 'refused' } },
      { status },
    )
  })
  vi.stubGlobal('fetch', mock)
  return () => mock.mock.calls
    .filter(([input]) => !String(input).startsWith('https://img.test/'))
    .map(([input, init]) => ({ url: String(input), body: JSON.parse(String(init?.body)) }))
}

const analyze = () =>
  POST(new Request('http://localhost/', { method: 'POST', body: '{}' }) as unknown as Parameters<typeof POST>[0])

beforeEach(() => {
  vi.clearAllMocks()
  cliAvailable = true
  vi.stubEnv('SIFTLY_TRANSLATE_BASE_URL', 'http://proxy.test/v1')
  vi.stubEnv('SIFTLY_TRANSLATE_API_KEY', 'fake-caller-key')
  vi.stubEnv('SIFTLY_TRANSLATE_MODEL', 'terra')
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe('categorize through the subscription proxy', () => {
  it('categorizes and tags with the proxy model, never the CLI', async () => {
    const calls = stubFetch(200, '[{"tweetId":"1","id":"1","tags":["llm"],"assignments":[{"category":"dev-tools","confidence":0.9}]}]')
    const client = resolveSubscriptionClient()!.client

    expect(await categorizeBatch([{ tweetId: '1', text: 'a' }], client))
      .toEqual([{ tweetId: '1', assignments: [{ category: 'dev-tools', confidence: 0.9 }] }])
    expect((await enrichBatchSemanticTags([{ id: '1', text: 'a', imageTags: [] }], client))[0].tags).toEqual(['llm'])

    expect(calls().map((c) => [c.url, c.body.model])).toEqual([
      ['http://proxy.test/v1/chat/completions', 'terra'],
      ['http://proxy.test/v1/chat/completions', 'terra'],
    ])
    expect(cliPrompt).not.toHaveBeenCalled()
  })

  it('proxy failure throws, never the CLI', async () => {
    stubFetch(401, '')
    await expect(categorizeBatch([{ tweetId: '1', text: 'a' }], resolveSubscriptionClient()!.client)).rejects.toThrow('401')
    expect(cliPrompt).not.toHaveBeenCalled()
  })
})

describe('POST /api/analyze/images', () => {
  it('sends the image to the proxy and stores its answer', async () => {
    const calls = stubFetch(200, '{"tags":["chart"]}')
    const res = await analyze()
    expect(res.status).toBe(200)
    expect(calls()).toHaveLength(1)
    expect(calls()[0].url).toBe('http://proxy.test/v1/chat/completions')
    expect(calls()[0].body.model).toBe('terra')
    expect(calls()[0].body.messages[0].content[0].image_url.url).toMatch(/^data:image\/jpeg;base64,/)
    expect(mediaUpdate).toHaveBeenCalledWith({ where: { id: 'm1' }, data: { imageTags: '{"tags":["chart"]}' } })
  })

  it('proxy failure -> 502, image left untagged, no CLI', async () => {
    const calls = stubFetch(401, '')
    const res = await analyze()
    expect(res.status).toBe(502)
    expect((await res.json() as { error: string }).error).toMatch(/^Image analysis failed: 401/)
    expect(calls().every((c) => c.url.startsWith('http://proxy.test/'))).toBe(true)
    expect(mediaUpdate).not.toHaveBeenCalled()
    expect(cliPrompt).not.toHaveBeenCalled()
  })

  it('an image the proxy rejects (400) is marked as tried, not reported as an outage', async () => {
    stubFetch(400, '')
    expect((await analyze()).status).toBe(200)
    expect(mediaUpdate).toHaveBeenCalledWith({ where: { id: 'm1' }, data: { imageTags: '{}' } })
  })
})

it('no proxy, no key, no CLI -> says no provider is configured, image left untagged', async () => {
  cliAvailable = false
  await expect(analyzeBatch([{ id: 'm1', url: 'https://img.test/a.jpg', thumbnailUrl: null, type: 'photo' }], null))
    .rejects.toThrow('No AI provider is configured.')
  expect(mediaUpdate).not.toHaveBeenCalled()
})
