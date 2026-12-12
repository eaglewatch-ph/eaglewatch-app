// Per-kind Anthropic API key routing: UIR may bill a separate account via the
// OPTIONAL ANTHROPIC_API_KEY_UIR; every other kind (and UIR with that unset or
// blank) uses ANTHROPIC_API_KEY. Fake keys only; the SDK is mocked, no network.
import { beforeEach, describe, expect, it, vi } from 'vitest'

const created = vi.hoisted((): { apiKey: string | undefined }[] => [])
const messagesCreate = vi.hoisted((): { apiKey: string | undefined }[] => [])
vi.mock('@anthropic-ai/sdk', () => ({
  default: class {
    apiKey: string | undefined
    constructor(opts?: { apiKey?: string }) { this.apiKey = opts?.apiKey; created.push({ apiKey: opts?.apiKey }) }
    messages = {
      create: async () => {
        messagesCreate.push({ apiKey: this.apiKey })
        return { stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: 'text', text: '{}' }] }
      },
    }
  },
}))

import { allClients, apiKeyAccountLabels, apiKeyEnvFor, apiKeyIdFor, otherApiKeyIdFor, clientFor, otherClientFor, resetClientCache } from '../keys'
import { callModelRaw, callGrammarModel } from '../claude'

const MAIN = 'sk-ant-test-main'
const UIR = 'sk-ant-test-uir'
const keyOf = (c: unknown) => (c as { apiKey?: string }).apiKey

beforeEach(() => {
  created.length = 0
  messagesCreate.length = 0
  resetClientCache()
  vi.stubEnv('ANTHROPIC_API_KEY', MAIN)
  vi.stubEnv('ANTHROPIC_API_KEY_UIR', UIR)
})

describe('apiKeyEnvFor', () => {
  it('uir with both set ⇒ the UIR env var; every other kind ⇒ the main one', () => {
    expect(apiKeyEnvFor('uir')).toBe('ANTHROPIC_API_KEY_UIR')
    for (const k of ['ci', 'ias', 'inspection', 'dar'] as const) expect(apiKeyEnvFor(k)).toBe('ANTHROPIC_API_KEY')
  })
  it.each([[''], ['   ']])('uir with the UIR key %j ⇒ falls back to the main env var', (v) => {
    vi.stubEnv('ANTHROPIC_API_KEY_UIR', v)
    expect(apiKeyEnvFor('uir')).toBe('ANTHROPIC_API_KEY')
  })
  it('uir with the UIR key absent ⇒ falls back to the main env var', () => {
    vi.stubEnv('ANTHROPIC_API_KEY_UIR', undefined)
    expect(apiKeyEnvFor('uir')).toBe('ANTHROPIC_API_KEY')
  })
})

describe('clientFor', () => {
  it('builds the client with the key of the kind', () => {
    expect(keyOf(clientFor('uir'))).toBe(UIR)
    expect(keyOf(clientFor('ci'))).toBe(MAIN)
  })
  it('uir falls back to the main key when the UIR key is unset or blank', () => {
    vi.stubEnv('ANTHROPIC_API_KEY_UIR', '')
    expect(keyOf(clientFor('uir'))).toBe(MAIN)
  })
  it('caches one client per distinct key value (a fallback UIR shares the main client)', () => {
    expect(clientFor('uir')).toBe(clientFor('uir'))
    expect(clientFor('ci')).toBe(clientFor('dar'))
    expect(clientFor('uir')).not.toBe(clientFor('ci'))
    expect(created).toHaveLength(2)
    vi.stubEnv('ANTHROPIC_API_KEY_UIR', '')
    expect(clientFor('uir')).toBe(clientFor('ci'))
  })
  it('a UIR key equal to the main key plus whitespace shares the main client, built with a trimmed key', () => {
    vi.stubEnv('ANTHROPIC_API_KEY_UIR', MAIN + '\n')
    expect(clientFor('uir')).toBe(clientFor('ci'))
    expect(created).toHaveLength(1)
    expect(created.map((c) => c.apiKey)).toEqual([MAIN])
  })
  it('a padded distinct UIR key reaches the SDK constructor trimmed', () => {
    vi.stubEnv('ANTHROPIC_API_KEY_UIR', `  ${UIR} \n`)
    expect(keyOf(clientFor('uir'))).toBe(UIR)
    expect(created.map((c) => c.apiKey)).toEqual([UIR])
  })
})

describe('otherClientFor / allClients', () => {
  it('the other account than the kind uses, only when a distinct second key exists', () => {
    expect(keyOf(otherClientFor('uir'))).toBe(MAIN)
    expect(keyOf(otherClientFor('ci'))).toBe(UIR)
    expect(allClients().map(keyOf)).toEqual([MAIN, UIR])
  })
  it('null / single client when there is no distinct UIR key', () => {
    vi.stubEnv('ANTHROPIC_API_KEY_UIR', '')
    expect(otherClientFor('uir')).toBeNull()
    expect(otherClientFor('ci')).toBeNull()
    vi.stubEnv('ANTHROPIC_API_KEY_UIR', MAIN)
    expect(otherClientFor('uir')).toBeNull()
    expect(allClients().map(keyOf)).toEqual([MAIN])
  })
})

describe('the transport sends each kind through its own key', () => {
  const params = { model: 'm', system: 's', userContent: 'u', schema: {} }
  it('callModelRaw: uir ⇒ UIR key, ci ⇒ main key', async () => {
    await callModelRaw({ kind: 'uir', ...params })
    await callModelRaw({ kind: 'ci', ...params })
    expect(messagesCreate.map((c) => c.apiKey)).toEqual([UIR, MAIN])
  })
  it('callModelRaw: uir with the UIR key blank ⇒ main key', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY_UIR', '')
    await callModelRaw({ kind: 'uir', ...params })
    expect(messagesCreate.map((c) => c.apiKey)).toEqual([MAIN])
  })
  it('callGrammarModel (review): the review kind picks the key', async () => {
    await callGrammarModel('uir', 'm', { what_text: 'x' })
    await callGrammarModel('ci', 'm', { what_text: 'x' })
    expect(messagesCreate.map((c) => c.apiKey)).toEqual([UIR, MAIN])
  })
})

describe('apiKeyIdFor / otherApiKeyIdFor (what is recorded on ai_grammar_runs.api_key)', () => {
  it('uir with a UIR key ⇒ "uir" (other: "main"); every other kind ⇒ "main" (other: "uir")', () => {
    expect(apiKeyIdFor('uir')).toBe('uir')
    expect(otherApiKeyIdFor('uir')).toBe('main')
    for (const k of ['ci', 'ias', 'inspection', 'dar'] as const) {
      expect(apiKeyIdFor(k)).toBe('main')
      expect(otherApiKeyIdFor(k)).toBe('uir')
    }
  })
  it.each([[''], ['   ']])('uir with the UIR key %j ⇒ "main" (the fallback is what bills)', (v) => {
    vi.stubEnv('ANTHROPIC_API_KEY_UIR', v)
    expect(apiKeyIdFor('uir')).toBe('main')
  })
})

describe('apiKeyAccountLabels', () => {
  it('reads the account labels from the non-secret env vars, trimmed', () => {
    vi.stubEnv('ANTHROPIC_API_KEY_ACCOUNT', '  main-account  ')
    vi.stubEnv('ANTHROPIC_API_KEY_UIR_ACCOUNT', 'uir-account')
    expect(apiKeyAccountLabels()).toEqual({ main: 'main-account', uir: 'uir-account' })
  })
  it.each([[undefined], [''], ['   ']])('unset/blank (%j) ⇒ "main key" / "UIR key"', (v) => {
    vi.stubEnv('ANTHROPIC_API_KEY_ACCOUNT', v)
    vi.stubEnv('ANTHROPIC_API_KEY_UIR_ACCOUNT', v)
    expect(apiKeyAccountLabels()).toEqual({ main: 'main key', uir: 'UIR key' })
  })
})
