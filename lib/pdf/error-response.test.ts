// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { unstable_rethrow } from 'next/navigation'
import { isNextControlFlowError } from './error-response'

const withDigest = (digest: string) => Object.assign(new Error('x'), { digest })

// The house predicate must recognise everything Next's own `unstable_rethrow` rethrows, so a catch that uses it (the PDF
// routes, the guard-history coaching slot, the ai-grammar route handlers) can never swallow a framework signal.
describe('isNextControlFlowError', () => {
  // MUTATION: drop 'DYNAMIC_SERVER_USAGE' from the digest list -> red
  it.each([
    ['redirect', 'NEXT_REDIRECT;replace;/login;307;'],
    ['notFound (legacy)', 'NEXT_NOT_FOUND'],
    ['notFound / forbidden / unauthorized', 'NEXT_HTTP_ERROR_FALLBACK;404'],
    ['dynamic server usage (cookies()/headers() during a static render)', 'DYNAMIC_SERVER_USAGE'],
    ['bail out to client rendering', 'BAILOUT_TO_CLIENT_SIDE_RENDERING'],
    ['hanging prerender promise', 'HANGING_PROMISE_REJECTION'],
  ])('recognises %s', (_name, digest) => {
    expect(isNextControlFlowError(withDigest(digest))).toBe(true)
  })

  // MUTATION: drop the cause recursion -> red
  it('recognises a signal wrapped as an error cause (as unstable_rethrow does)', () => {
    expect(isNextControlFlowError(new Error('wrapped', { cause: withDigest('DYNAMIC_SERVER_USAGE') }))).toBe(true)
  })
  // MUTATION: drop the react.postpone check -> red
  it('recognises a React postpone', () => {
    expect(isNextControlFlowError({ $$typeof: Symbol.for('react.postpone') })).toBe(true)
  })

  // MUTATION: drop the isDynamicPostponeError check -> red
  it('recognises a dynamic postpone by its message, also as a cause (as unstable_rethrow does)', () => {
    const postponed = new Error('Route /x needs to bail out of prerendering at this point because it used cookies. It should not be caught by your own try/catch. Learn more: https://nextjs.org/docs/messages/ppr-caught-error')
    // Next's own unstable_rethrow is NOT asserted here: whether it rethrows a message-only postpone depends on the
    // runtime build Next resolves (it threw locally, not in CI), so it is not a stable oracle for this predicate.
    expect(isNextControlFlowError(postponed)).toBe(true)
    expect(isNextControlFlowError(new Error('wrapped', { cause: postponed }))).toBe(true)
    // only the full phrase pair counts
    expect(isNextControlFlowError(new Error('needs to bail out of prerendering at this point because it used x'))).toBe(false)
  })
  // The exported predicate has ONE parameter (the recursion depth is private). Fn.length cannot show it (a default parameter is not counted),
  // so the proof is the type: the directive below is an error under `npm run typecheck` the moment a second parameter exists again.
  // MUTATION: re-add `depth = 0` as a second parameter of isNextControlFlowError -> typecheck red (unused @ts-expect-error)
  it('does not accept a depth argument', () => {
    // @ts-expect-error -- a second argument must not type-check
    expect(isNextControlFlowError(new Error('x'), 4)).toBe(false)
  })

  it('is false for ordinary errors and non-errors', () => {
    expect(isNextControlFlowError(new Error('boom'))).toBe(false)
    expect(isNextControlFlowError(withDigest('SOME_OTHER_DIGEST'))).toBe(false)
    expect(isNextControlFlowError(null)).toBe(false)
    expect(isNextControlFlowError(undefined)).toBe(false)
    expect(isNextControlFlowError('NEXT_REDIRECT')).toBe(false)
    expect(isNextControlFlowError({ digest: 42 })).toBe(false)
  })
  it('a cause cycle terminates', () => {
    const a: Error & { cause?: unknown } = new Error('a')
    a.cause = a
    expect(isNextControlFlowError(a)).toBe(false)
  })

  // Parity with the framework: anything unstable_rethrow rethrows, we recognise.
  it('agrees with next/navigation unstable_rethrow on the signals it knows', () => {
    for (const e of [withDigest('NEXT_REDIRECT;replace;/x;307;'), withDigest('NEXT_HTTP_ERROR_FALLBACK;404'), withDigest('DYNAMIC_SERVER_USAGE'), withDigest('BAILOUT_TO_CLIENT_SIDE_RENDERING'), withDigest('HANGING_PROMISE_REJECTION')]) {
      expect(() => unstable_rethrow(e)).toThrow()
      expect(isNextControlFlowError(e)).toBe(true)
    }
    const plain = new Error('boom')
    expect(() => unstable_rethrow(plain)).not.toThrow()
    expect(isNextControlFlowError(plain)).toBe(false)
  })
})
