import { describe, it, expect, vi, afterEach } from 'vitest'
import { checkAutoCloseReadiness, checkBodyVersion, probeWriterGuard, MIN_BODY_VERSION, WRITER_GUARD_READY_RPC, BODY_VERSION_RPC } from '../auto-close-readiness'

type Answer = { data?: unknown; error?: unknown }
const sbWith = (answers: Record<string, Answer>) => ({
  rpc: vi.fn(async (fn: string) => ({ data: answers[fn]?.data ?? null, error: answers[fn]?.error ?? null })),
})

afterEach(() => vi.restoreAllMocks())

describe('probeWriterGuard (issue #1911)', () => {
  it('true -> present, false -> missing', async () => {
    expect(await probeWriterGuard(sbWith({ [WRITER_GUARD_READY_RPC]: { data: true } }))).toBe('present')
    expect(await probeWriterGuard(sbWith({ [WRITER_GUARD_READY_RPC]: { data: false } }))).toBe('missing')
  })

  it('any other shape is not an answer: unknown', async () => {
    for (const data of [null, 1, 'true', [], {}]) {
      expect(await probeWriterGuard(sbWith({ [WRITER_GUARD_READY_RPC]: { data } })), JSON.stringify(data)).toBe('unknown')
    }
  })

  it.each([
    ['PGRST202', { code: 'PGRST202', message: 'Could not find the function public.detachment_auto_close_writer_guard_ready' }],
    ['42883', { code: '42883', message: 'function public.detachment_auto_close_writer_guard_ready() does not exist' }],
  ])('the gate function is not installed (%s): a constant warning and unknown - NOT missing, and no error log', async (_c, error) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await probeWriterGuard(sbWith({ [WRITER_GUARD_READY_RPC]: { error } }))).toBe('unknown')
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][0]).toBe('[auto-close] writer guard gate function not installed')
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/Could not find|does not exist/) // never the PostgREST message
    expect(err).not.toHaveBeenCalled()
  })

  it('any other error is logged as an error and is unknown', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await probeWriterGuard(sbWith({ [WRITER_GUARD_READY_RPC]: { error: { code: 'XX000', message: 'boom' } } }))).toBe('unknown')
    expect(err).toHaveBeenCalledTimes(1)
  })
})

describe('checkBodyVersion / checkAutoCloseReadiness', () => {
  it('requires the PR 2b body (version >= 3)', async () => {
    expect(MIN_BODY_VERSION).toBe(3)
    expect(await checkBodyVersion(sbWith({ [BODY_VERSION_RPC]: { data: 3 } }))).toBe('ok')
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(await checkBodyVersion(sbWith({ [BODY_VERSION_RPC]: { data: 2 } }))).toBe('not_upgraded')
  })

  it('a missing gate twin is "unverified", never "writer_guard_missing"', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const sb = sbWith({ [BODY_VERSION_RPC]: { data: 3 }, [WRITER_GUARD_READY_RPC]: { error: { code: '42883' } } })
    expect(await checkAutoCloseReadiness(sb)).toEqual({ ok: false, reason: 'unverified' })
    expect(await checkAutoCloseReadiness(sbWith({ [BODY_VERSION_RPC]: { data: 3 }, [WRITER_GUARD_READY_RPC]: { data: false } }))).toEqual({ ok: false, reason: 'writer_guard_missing' })
    expect(await checkAutoCloseReadiness(sbWith({ [BODY_VERSION_RPC]: { data: 3 }, [WRITER_GUARD_READY_RPC]: { data: true } }))).toEqual({ ok: true })
  })
})
