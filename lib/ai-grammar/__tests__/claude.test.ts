import { describe, it, expect, vi } from 'vitest'
import Anthropic from '@anthropic-ai/sdk'
import { callModelRaw, callGrammarModel, classifyStopReason, classifyBatchError } from '../claude'

function fakeClient(response: unknown | Error) {
  const create = vi.fn(async () => { if (response instanceof Error) throw response; return response })
  return { client: { messages: { create } } as unknown as Anthropic, create }
}
const usage = { input_tokens: 900, output_tokens: 300, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }
const ALL_NULL = { who_text: null, what_text: null, where_text: null, why_text: null, how_text: null, actions_taken: null }

describe('classifyStopReason (shared by callModelRaw and the batch collector, P2-16)', () => {
  it('refusal ⇒ refused with the category', () => {
    expect(classifyStopReason('refusal', 'cyber')).toEqual({ outcome: 'refused', errorCode: 'refusal:cyber' })
  })
  it('refusal with no category ⇒ unknown', () => {
    expect(classifyStopReason('refusal', null)).toEqual({ outcome: 'refused', errorCode: 'refusal:unknown' })
  })
  it('max_tokens ⇒ truncated', () => {
    expect(classifyStopReason('max_tokens', null)).toEqual({ outcome: 'truncated', errorCode: 'max_tokens' })
  })
  it('end_turn (or anything else) ⇒ null, proceed to parsing', () => {
    expect(classifyStopReason('end_turn', null)).toBeNull()
    expect(classifyStopReason(null, null)).toBeNull()
  })
})

describe('classifyBatchError (recheck finding 3 — batch `errored` results share the live billing-certainty contract)', () => {
  it.each([
    'invalid_request_error', 'authentication_error', 'permission_error',
    'not_found_error', 'rate_limit_error', 'overloaded_error',
  ])('%s ⇒ confirmed non-billed (none)', (type) => {
    expect(classifyBatchError(type)).toBe('none')
  })
  it('an unrecognised or internal error type ⇒ uncertain (estimate kept)', () => {
    expect(classifyBatchError('internal_server_error')).toBe('uncertain')
    expect(classifyBatchError('some_new_type_anthropic_adds_later')).toBe('uncertain')
  })
  it('null/undefined error type ⇒ uncertain, never assumed non-billed', () => {
    expect(classifyBatchError(null)).toBe('uncertain')
    expect(classifyBatchError(undefined)).toBe('uncertain')
  })
})

describe('callModelRaw (the shared transport)', () => {
  it('sends json_schema output, low effort, 16k max_tokens, no retries, 25s timeout, and returns raw text on success', async () => {
    const { client, create } = fakeClient({ stop_reason: 'end_turn', usage, content: [{ type: 'text', text: '{"a":1}' }] })
    const r = await callModelRaw({ kind: 'ci', model: 'claude-sonnet-5', system: 'sys', userContent: '{}', schema: { type: 'object' } }, { client })
    expect(r).toMatchObject({ ok: true, text: '{"a":1}', usage: { input: 900, output: 300 } })
    const [params, opts] = create.mock.calls[0] as unknown as [Record<string, any>, Record<string, any>]
    expect(params.model).toBe('claude-sonnet-5')
    expect(params.max_tokens).toBe(16000)
    // System prompt caching (spec §6; config.ts prices every call as a cache write).
    expect(params.system).toEqual([{ type: 'text', text: 'sys', cache_control: { type: 'ephemeral' } }])
    expect(params.output_config.effort).toBe('low')
    expect(params.output_config.format).toEqual({ type: 'json_schema', schema: { type: 'object' } })
    expect(opts).toEqual({ timeout: 25_000, maxRetries: 0 })
  })
  it('deps.timeoutMs / maxRetries set the call budget: one overall abort signal, the SDK retries', async () => {
    const { client, create } = fakeClient({ stop_reason: 'end_turn', usage, content: [{ type: 'text', text: '{}' }] })
    await callModelRaw({ kind: 'uir', model: 'm', system: 's', userContent: 'u', schema: {} }, { client, timeoutMs: 40_000, maxRetries: 2 })
    const [, opts] = create.mock.calls[0] as unknown as [unknown, Record<string, any>]
    expect(opts).toMatchObject({ timeout: 40_000, maxRetries: 2 })
    expect(opts.signal).toBeInstanceOf(AbortSignal)
  })
  it('an aborted call (the overall budget ran out) ⇒ timeout, billing uncertain', async () => {
    const { client } = fakeClient(new Anthropic.APIUserAbortError())
    expect(await callModelRaw({ kind: 'uir', model: 'm', system: 's', userContent: 'u', schema: {} }, { client, timeoutMs: 1000 }))
      .toMatchObject({ ok: false, outcome: 'error', errorCode: 'timeout', billing: 'uncertain', usage: null })
  })
  it('refusal ⇒ refused with the category, billing uncertain (usage is present)', async () => {
    const { client } = fakeClient({ stop_reason: 'refusal', stop_details: { category: 'cyber' }, usage, content: [] })
    expect(await callModelRaw({ kind: 'ci', model: 'm', system: 's', userContent: 'u', schema: {} }, { client }))
      .toMatchObject({ ok: false, outcome: 'refused', errorCode: 'refusal:cyber', billing: 'uncertain', usage: { input: 900, output: 300 } })
  })
  it('max_tokens ⇒ truncated, billing uncertain (usage is present)', async () => {
    const { client } = fakeClient({ stop_reason: 'max_tokens', usage, content: [{ type: 'text', text: '{' }] })
    expect(await callModelRaw({ kind: 'ci', model: 'm', system: 's', userContent: 'u', schema: {} }, { client }))
      .toMatchObject({ ok: false, outcome: 'truncated', billing: 'uncertain', usage: { input: 900, output: 300 } })
  })
  it('unrecognised thrown error ⇒ error, code unknown, billing uncertain, usage null (contract-v2 #1)', async () => {
    const { client } = fakeClient(new Error('boom'))
    expect(await callModelRaw({ kind: 'ci', model: 'm', system: 's', userContent: 'u', schema: {} }, { client }))
      .toMatchObject({ ok: false, outcome: 'error', errorCode: 'unknown', billing: 'uncertain', usage: null })
  })
  it('APIConnectionTimeoutError ⇒ timeout, billing uncertain (may still have been billed)', async () => {
    const { client } = fakeClient(new Anthropic.APIConnectionTimeoutError())
    expect(await callModelRaw({ kind: 'ci', model: 'm', system: 's', userContent: 'u', schema: {} }, { client }))
      .toMatchObject({ ok: false, outcome: 'error', errorCode: 'timeout', billing: 'uncertain', usage: null })
  })
  it('APIConnectionError (network) ⇒ error, billing uncertain', async () => {
    const { client } = fakeClient(new Anthropic.APIConnectionError({ message: 'ECONNRESET' }))
    expect(await callModelRaw({ kind: 'ci', model: 'm', system: 's', userContent: 'u', schema: {} }, { client }))
      .toMatchObject({ ok: false, outcome: 'error', errorCode: 'network', billing: 'uncertain', usage: null })
  })
  it.each([
    ['BadRequestError', () => new Anthropic.BadRequestError(400, {}, 'bad request', new Headers()), 'bad_request'],
    ['AuthenticationError', () => new Anthropic.AuthenticationError(401, {}, 'unauthorized', new Headers()), 'auth'],
    ['PermissionDeniedError', () => new Anthropic.PermissionDeniedError(403, {}, 'forbidden', new Headers()), 'permission_denied'],
    ['NotFoundError', () => new Anthropic.NotFoundError(404, {}, 'not found', new Headers()), 'not_found'],
    ['RateLimitError', () => new Anthropic.RateLimitError(429, {}, 'rate limited', new Headers()), 'rate_limited'],
  ] as const)('%s (confirmed pre-generation 4xx) ⇒ billing none, usage null', async (_name, makeErr, expectedCode) => {
    const { client } = fakeClient(makeErr())
    expect(await callModelRaw({ kind: 'ci', model: 'm', system: 's', userContent: 'u', schema: {} }, { client }))
      .toMatchObject({ ok: false, outcome: 'error', errorCode: expectedCode, billing: 'none', usage: null })
  })
  it('a 5xx (InternalServerError) ⇒ error, billing uncertain — NOT confirmed non-billed', async () => {
    const { client } = fakeClient(new Anthropic.InternalServerError(500, {}, 'server error', new Headers()))
    expect(await callModelRaw({ kind: 'ci', model: 'm', system: 's', userContent: 'u', schema: {} }, { client }))
      .toMatchObject({ ok: false, outcome: 'error', errorCode: 'api_500', billing: 'uncertain', usage: null })
  })
})

describe('callGrammarModel (review wrapper: builds the prompt, validates {text, categories})', () => {
  it('parses a valid response into typed fields', async () => {
    const { client } = fakeClient({
      stop_reason: 'end_turn', usage,
      content: [{ type: 'text', text: JSON.stringify({ ...ALL_NULL, what_text: { text: 'Seen.', categories: ['clarity'] } }) }],
    })
    const r = await callGrammarModel('uir', 'claude-sonnet-5', { what_text: 'nakita' }, { client })
    expect(r).toMatchObject({ ok: true, fields: { what_text: { text: 'Seen.', categories: ['clarity'] } }, usage: { input: 900, output: 300 } })
  })
  it('bad JSON ⇒ error, never partial fields, billing uncertain (the call WAS made)', async () => {
    const { client } = fakeClient({ stop_reason: 'end_turn', usage, content: [{ type: 'text', text: 'not json' }] })
    expect(await callGrammarModel('uir', 'claude-sonnet-5', { what_text: 'abc' }, { client })).toMatchObject({ ok: false, outcome: 'error', errorCode: 'invalid_json', billing: 'uncertain', usage: { input: 900, output: 300 } })
  })
  it('a hard validation failure (e.g. an unknown category) ⇒ error, propagates the reason, billing uncertain', async () => {
    const { client } = fakeClient({
      stop_reason: 'end_turn', usage,
      content: [{ type: 'text', text: JSON.stringify({ ...ALL_NULL, what_text: { text: 'Seen.', categories: ['made_up'] } }) }],
    })
    const r = await callGrammarModel('uir', 'claude-sonnet-5', { what_text: 'nakita' }, { client })
    expect(r).toMatchObject({ ok: false, outcome: 'error', errorCode: 'invalid_output:unknown_category:what_text', billing: 'uncertain' })
  })
  it('changed text with empty categories no longer fails the run: kept with an inferred category', async () => {
    const { client } = fakeClient({
      stop_reason: 'end_turn', usage,
      content: [{ type: 'text', text: JSON.stringify({ ...ALL_NULL, what_text: { text: 'Seen.', categories: [] } }) }],
    })
    const r = await callGrammarModel('uir', 'claude-sonnet-5', { what_text: 'nakita' }, { client })
    expect(r).toMatchObject({ ok: true, fields: { what_text: { text: 'Seen.', categories: ['grammar'] } } })
  })
  // MUTATION: revert prompt.ts to the strict `fv.text !== original` compare → changed_no_categories (red).
  it('CRLF (pilot blocker): an unchanged multi-line CRLF field echoed back in LF is ok, sent in LF, returned as the original bytes', async () => {
    const original = 'Guard saw the suspect.\r\nHe ran to Gate 2.'
    const { client, create } = fakeClient({
      stop_reason: 'end_turn', usage,
      content: [{ type: 'text', text: JSON.stringify({ ...ALL_NULL, what_text: { text: 'Guard saw the suspect.\nHe ran to Gate 2.', categories: [] } }) }],
    })
    const r = await callGrammarModel('uir', 'claude-sonnet-5', { what_text: original }, { client })
    expect(r).toMatchObject({ ok: true, fields: { what_text: { text: original, categories: [] } } })
    const [params] = create.mock.calls[0] as unknown as [Record<string, any>]
    expect(params.messages[0].content).not.toContain('\\r')   // the JSON user content carries no \\r escape
  })
  it('propagates a raw-transport failure (refusal) unchanged, including billing', async () => {
    const { client } = fakeClient({ stop_reason: 'refusal', stop_details: { category: 'cyber' }, usage, content: [] })
    expect(await callGrammarModel('ci', 'claude-opus-5-5', { what_text: 'x y z' }, { client })).toMatchObject({ ok: false, outcome: 'refused', errorCode: 'refusal:cyber', billing: 'uncertain' })
  })
  it('propagates a CONFIRMED non-billed raw-transport failure (auth) unchanged', async () => {
    const { client } = fakeClient(new Anthropic.AuthenticationError(401, {}, 'unauthorized', new Headers()))
    expect(await callGrammarModel('ci', 'claude-opus-5-5', { what_text: 'x y z' }, { client })).toMatchObject({ ok: false, outcome: 'error', errorCode: 'auth', billing: 'none', usage: null })
  })
})
