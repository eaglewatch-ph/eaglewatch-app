import { describe, it, expect } from 'vitest'
import { rethrowIfRedirect } from '../action-failure'

describe('rethrowIfRedirect', () => {
  it('re-throws a Next redirect signal', () => {
    const e = Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;replace;/login;307;' })
    expect(() => rethrowIfRedirect(e)).toThrow(e)
  })
  it('lets ordinary failures through to the inline-error path', () => {
    expect(() => rethrowIfRedirect(new Error('Forbidden'))).not.toThrow()
    expect(() => rethrowIfRedirect(null)).not.toThrow()
    expect(() => rethrowIfRedirect('boom')).not.toThrow()
  })
})
