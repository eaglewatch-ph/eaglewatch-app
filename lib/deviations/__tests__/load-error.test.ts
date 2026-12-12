import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  createLoadErrorTracker,
  describeLoadFailure,
  errorMessage,
  isStatementTimeout,
} from '../load-error'

// The tracker logs every failure; silence it so a passing run stays readable.
beforeEach(() => { vi.spyOn(console, 'error').mockImplementation(() => {}) })
afterEach(() => { vi.restoreAllMocks() })

describe('isStatementTimeout', () => {
  it('recognises the SQLSTATE PostgREST forwards', () => {
    expect(isStatementTimeout({ code: '57014', message: 'canceling statement due to statement timeout' })).toBe(true)
  })
  // The shape that actually took the McDonald's page down: the code is dropped
  // by a wrapper, only the text survives.
  it('recognises the message alone when the code is gone', () => {
    expect(isStatementTimeout({ message: 'canceling statement due to statement timeout' })).toBe(true)
  })
  it('recognises an aborted fetch', () => {
    const e = new Error('The operation was aborted')
    e.name = 'AbortError'
    expect(isStatementTimeout(e)).toBe(true)
  })
  it('does not claim a timeout for an ordinary permission failure', () => {
    expect(isStatementTimeout({ code: '42501', message: 'permission denied for relation' })).toBe(false)
  })
  it('is safe on nulls and non-objects', () => {
    expect(isStatementTimeout(null)).toBe(false)
    expect(isStatementTimeout('boom')).toBe(false)
  })
})

describe('errorMessage', () => {
  it('prefers the message', () => {
    expect(errorMessage(new Error('nope'))).toBe('nope')
    expect(errorMessage({ message: 'from postgrest' })).toBe('from postgrest')
  })
  it('falls back to details, then the code', () => {
    expect(errorMessage({ details: 'a detail' })).toBe('a detail')
    expect(errorMessage({ code: '57014' })).toBe('error 57014')
  })
})

describe('createLoadErrorTracker', () => {
  it('reports no failure when nothing errored — the ordinary case', () => {
    const t = createLoadErrorTracker('test')
    expect(t.note('streaks', null)).toBe(false)
    expect(t.note('names', undefined)).toBe(false)
    expect(t.failure()).toBeNull()
  })

  it('records a failure and says whether it is fatal', () => {
    const t = createLoadErrorTracker('test')
    expect(t.note('streaks', { message: 'boom' }, { fatal: true })).toBe(true)
    expect(t.failure()).toEqual({
      sources: ['streaks'],
      fatal: true,
      timedOut: false,
      detail: 'boom',
    })
  })

  it('logs `logSource` in place of a data-bearing source, and keeps the source for the banner', () => {
    const t = createLoadErrorTracker('test')
    t.note('deviations for Acme Foods', { message: 'boom' }, { fatal: true, logSource: 'deviations' })
    expect(t.failure()?.sources).toEqual(['deviations for Acme Foods'])
    expect(console.error).toHaveBeenCalledWith(
      '[deviations] load failed',
      expect.objectContaining({ source: 'deviations' }),
    )
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain('Acme')
  })

  it('stays non-fatal when only decorative reads fail', () => {
    const t = createLoadErrorTracker('test')
    t.note('guard names', { message: 'boom' })
    expect(t.failure()?.fatal).toBe(false)
  })

  it('one fatal source among several makes the whole load fatal', () => {
    const t = createLoadErrorTracker('test')
    t.note('guard names', { message: 'a' })
    t.note('streaks', { message: 'b' }, { fatal: true })
    const f = t.failure()!
    expect(f.fatal).toBe(true)
    expect(f.sources).toEqual(['guard names', 'streaks'])
  })

  it('deduplicates a source noted twice but keeps the stronger verdict', () => {
    const t = createLoadErrorTracker('test')
    t.note('SA assignments', { message: 'a' })
    t.note('SA assignments', { message: 'a' }, { fatal: true })
    const f = t.failure()!
    expect(f.sources).toEqual(['SA assignments'])
    expect(f.fatal).toBe(true)
  })

  // The first failure owns the wording: a timeout usually cascades into
  // downstream noise, and the noise must not relabel the cause.
  it('keeps the first failure as the reported detail', () => {
    const t = createLoadErrorTracker('test')
    t.note('streaks', { code: '57014', message: 'canceling statement due to statement timeout' }, { fatal: true })
    t.note('guard names', { message: 'no rows' })
    const f = t.failure()!
    expect(f.detail).toMatch(/statement timeout/)
    expect(f.timedOut).toBe(true)
  })

  it('still flags a timeout that only shows up on a later source', () => {
    const t = createLoadErrorTracker('test')
    t.note('detachments', { message: 'network blip' }, { fatal: true })
    t.note('streaks', { code: '57014' }, { fatal: true })
    expect(t.failure()?.timedOut).toBe(true)
  })
})

describe('describeLoadFailure', () => {
  it('offers a shorter period when the query ran out of time', () => {
    const copy = describeLoadFailure({ sources: ['streaks'], fatal: true, timedOut: true, detail: null })
    expect(copy.offerShorterPeriod).toBe(true)
    expect(copy.title).toMatch(/too large/i)
  })

  it('never lets a fatal failure read as a clean result', () => {
    const copy = describeLoadFailure({ sources: ['streaks'], fatal: true, timedOut: false, detail: null })
    expect(copy.body).toMatch(/not reliable|not zero|not a real count/i)
  })

  it('degrades quietly when only decoration failed', () => {
    const copy = describeLoadFailure({ sources: ['guard names'], fatal: false, timedOut: false, detail: null })
    expect(copy.offerShorterPeriod).toBe(false)
    expect(copy.title).toMatch(/details/i)
  })
})
