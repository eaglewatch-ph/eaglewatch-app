import { describe, it, expect, vi, beforeEach } from 'vitest'

const addBreadcrumb = vi.hoisted(() => vi.fn())
vi.mock('@sentry/nextjs', () => ({ addBreadcrumb: (...a: unknown[]) => addBreadcrumb(...a) }))

import { writeFailure, thrownFailure, failedText, maybeDoneText, PERMISSION_DENIED } from '../action-failure'

const O = { verb: 'Remove', done: 'removed', refused: 'Could not remove the thing — try again.' }
const crumb = (category: string, message: string) => ({ category, message, level: 'warning' })
beforeEach(() => { addBreadcrumb.mockReset() })

describe('the two sentences', () => {
  it('failedText / maybeDoneText are house rule S, verbatim', () => {
    expect(failedText('Remove')).toBe('Remove failed — check your connection and try again.')
    expect(maybeDoneText('Remove', 'removed')).toBe('Remove failed — check your connection and try again. It may already be removed.')
  })
})

describe('writeFailure — a returned write error', () => {
  it.each([
    ['an FK violation', '23503', 409, 'update or delete on table "x" violates foreign key constraint "x_fk"'],
    ['an RLS denial', '42501', 403, 'new row violates row-level security policy for table "x"'],
    ['a statement timeout (the statement was cancelled, nothing committed)', '57014', 500, 'canceling statement due to statement timeout'],
  ])('%s is a DEFINITE refusal: the fixed sentence, no uncertain flag, redaction breadcrumb carries the code only', (_n, code, status, message) => {
    const r = writeFailure({ code, message }, status, O)
    expect(r).toEqual({ error: O.refused })
    expect(r).not.toHaveProperty('uncertain')
    expect(JSON.stringify(r)).not.toContain(message)
    expect(addBreadcrumb).toHaveBeenCalledWith(crumb('db.error.redacted', code))
  })
  it('a deliberate business-rule raise (P0001) is definite AND keeps its message', () => {
    expect(writeFailure({ code: 'P0001', message: 'This guard has hours on a signed DMC.' }, 400, O))
      .toEqual({ error: 'This guard has hours on a signed DMC.' })
  })
  it.each([
    ['a network failure (status 0, empty code)', { code: '', message: 'TypeError: Failed to fetch' }, 0],
    ['a coded error on a status-0 response', { code: '23503', message: 'x' }, 0],
    ['a 5xx with no code', { message: 'upstream request timeout' }, 504],
    ['a connection-class code (08006)', { code: '08006', message: 'connection failure' }, 503],
    ['a server-shutdown code (57P01)', { code: '57P01', message: 'terminating connection due to administrator command' }, 503],
    ['a PostgREST cannot-reach code (PGRST000)', { code: 'PGRST000', message: 'Could not connect with the database' }, 503],
  ])('%s is UNCERTAIN: the maybe-done sentence + uncertain:true, raw text absent, uncertain breadcrumb', (_n, error, status) => {
    const r = writeFailure(error, status, O)
    expect(r).toEqual({ error: maybeDoneText('Remove', 'removed'), uncertain: true })
    expect(JSON.stringify(r)).not.toContain(error.message)
    expect(addBreadcrumb).toHaveBeenCalledWith(crumb('action.uncertain', (error as { code?: string }).code || 'unknown'))
  })
  it('a Sentry that throws never turns a failure into a throw', () => {
    addBreadcrumb.mockImplementation(() => { throw new Error('sentry down') })
    expect(writeFailure({ code: '', message: 'x' }, 0, O)).toEqual({ error: maybeDoneText('Remove', 'removed'), uncertain: true })
  })
})

describe('thrownFailure — an exception inside the action', () => {
  it('rethrows a NEXT_REDIRECT untouched (the digest check the actions always had)', () => {
    const redirect = Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;replace;/login;307;' })
    expect(() => thrownFailure(redirect, { verb: 'Remove', done: 'removed', wrote: true })).toThrow(redirect)
  })
  it('rethrows the signed-out Error untouched, so the caller sees "signed out", not a fixed failure sentence', () => {
    const signedOut = Object.assign(new Error('Signed out.'), { digest: 'EW_SIGNED_OUT' })
    expect(() => thrownFailure(signedOut, { verb: 'Remove', done: 'removed', wrote: false })).toThrow(signedOut)
  })
  it('a thrown gate denial (requireAdmin) is the permission sentence, whether or not a write was issued', () => {
    const denial = new Error('Forbidden: admin role required')
    expect(thrownFailure(denial, { verb: 'Remove', done: 'removed', wrote: false })).toEqual({ error: PERMISSION_DENIED })
    expect(thrownFailure(denial, { verb: 'Remove', done: 'removed', wrote: true })).toEqual({ error: PERMISSION_DENIED })
  })
  it('an unrelated "Forbidden" message is NOT mistaken for the gate denial (exact match only)', () => {
    const r = thrownFailure(new Error('Forbidden: something else entirely'), { verb: 'Remove', done: 'removed', wrote: false })
    expect(r).toEqual({ error: failedText('Remove') })
  })
  it('thrown BEFORE the write was issued: the fixed sentence only, no uncertain flag, raw text absent', () => {
    const r = thrownFailure(new Error('connect ECONNREFUSED 10.0.0.5:5432'), { verb: 'Remove', done: 'removed', wrote: false })
    expect(r).toEqual({ error: failedText('Remove') })
    expect(r).not.toHaveProperty('uncertain')
    expect(JSON.stringify(r)).not.toContain('ECONNREFUSED')
    expect(addBreadcrumb).toHaveBeenCalledWith(crumb('action.threw', 'before-write'))
  })
  it('thrown AFTER the write was issued: the maybe-done sentence + uncertain:true', () => {
    const r = thrownFailure(new Error('socket hang up'), { verb: 'Remove', done: 'removed', wrote: true })
    expect(r).toEqual({ error: maybeDoneText('Remove', 'removed'), uncertain: true })
    expect(addBreadcrumb).toHaveBeenCalledWith(crumb('action.threw', 'after-write'))
  })
  it.each([['a string', 'boom'], ['null', null], ['undefined', undefined], ['a number', 42]])('%s thrown never crashes the handler', (_n, thrown) => {
    expect(thrownFailure(thrown, { verb: 'Remove', done: 'removed', wrote: false })).toEqual({ error: failedText('Remove') })
  })
})
