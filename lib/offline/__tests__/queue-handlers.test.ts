/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, beforeEach } from 'vitest'
import {
  registerQueueHandler, getQueueHandler, _clearHandlersForTests,
  isNextRedirect, isNetworkError, type QueueHandler,
} from '@/lib/offline/queue-handlers'

describe('handler registry', () => {
  beforeEach(() => _clearHandlersForTests())

  it('register then get returns the handler', () => {
    const h: QueueHandler = async () => ({ ok: true })
    registerQueueHandler('guard-uir', h)
    expect(getQueueHandler('guard-uir')).toBe(h)
  })

  it('get returns undefined for an unregistered formId', () => {
    expect(getQueueHandler('nope')).toBeUndefined()
  })
})

describe('isNextRedirect', () => {
  it('detects the NEXT_REDIRECT digest', () => {
    expect(isNextRedirect({ digest: 'NEXT_REDIRECT;replace;/x;307;' })).toBe(true)
  })
  it('is false for other errors', () => {
    expect(isNextRedirect(new Error('boom'))).toBe(false)
    expect(isNextRedirect(null)).toBe(false)
  })
})

describe('isNetworkError', () => {
  it('detects a fetch TypeError', () => {
    expect(isNetworkError(new TypeError('Failed to fetch'))).toBe(true)
    expect(isNetworkError(new TypeError('NetworkError when attempting to fetch resource'))).toBe(true)
    expect(isNetworkError(new TypeError('Load failed'))).toBe(true)
  })
  it('is false for a non-network error', () => {
    expect(isNetworkError(new Error('validation failed'))).toBe(false)
    expect(isNetworkError(new TypeError('cannot read prop of undefined'))).toBe(false)
  })
})
