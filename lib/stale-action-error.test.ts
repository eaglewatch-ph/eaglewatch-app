import { describe, it, expect } from 'vitest'
import { isStaleServerActionError, toErrorShape } from './stale-action-error'

describe('isStaleServerActionError', () => {
  it('matches the Next server-action-reducer message (the EWIAPP-D signature)', () => {
    expect(
      isStaleServerActionError({
        name: 'Error',
        message: 'An unexpected response was received from the server.',
      }),
    ).toBe(true)
  })

  it('matches a missing Server Action after a deploy', () => {
    expect(
      isStaleServerActionError({ message: 'Failed to find Server Action "abc123".' }),
    ).toBe(true)
  })

  // The whole point of a narrow matcher: guard phones drop connections all day
  // (EWIAPP-Z / EWIAPP-H / EWIAPP-1F). Those must not raise "the app was
  // updated" — it would be wrong and would train people to ignore the banner.
  it.each([
    'TypeError: Load failed',
    'TypeError: Failed to fetch',
    'TypeError: network error',
    'AbortError: Lock broken by another request with the steal option.',
    'Failed to load chunk /_next/static/chunks/88a934fedb7fc865.js from module 964893',
  ])('ignores unrelated failure: %s', (message) => {
    expect(isStaleServerActionError({ message })).toBe(false)
  })

  it('is safe on empty input', () => {
    expect(isStaleServerActionError(null)).toBe(false)
    expect(isStaleServerActionError(undefined)).toBe(false)
    expect(isStaleServerActionError({})).toBe(false)
    expect(isStaleServerActionError({ message: null })).toBe(false)
  })
})

describe('toErrorShape', () => {
  it('unwraps an Error', () => {
    const e = new Error('An unexpected response was received from the server.')
    expect(toErrorShape(e)).toEqual({ name: 'Error', message: e.message })
  })

  it('accepts a bare string rejection', () => {
    expect(toErrorShape('boom')).toEqual({ message: 'boom' })
  })

  it('tolerates non-string name/message on a plain object', () => {
    expect(toErrorShape({ name: 1, message: {} })).toEqual({ name: undefined, message: undefined })
  })

  it('tolerates null / undefined / primitives', () => {
    expect(toErrorShape(null)).toEqual({})
    expect(toErrorShape(undefined)).toEqual({})
    expect(toErrorShape(42)).toEqual({})
  })
})
