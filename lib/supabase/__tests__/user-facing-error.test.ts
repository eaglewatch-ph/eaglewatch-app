import { describe, it, expect, vi, beforeEach } from 'vitest'

const addBreadcrumb = vi.hoisted(() => vi.fn())
vi.mock('@sentry/nextjs', () => ({ addBreadcrumb: (...a: unknown[]) => addBreadcrumb(...a) }))

import { userFacingDbError } from '../user-facing-error'

const FALLBACK = 'Could not do the thing — try again.'
beforeEach(() => { addBreadcrumb.mockReset() })

describe('userFacingDbError — deliberate business-rule raises pass through', () => {
  it('P0001 (a plain RAISE EXCEPTION) keeps its message, trimmed, and leaves no breadcrumb', () => {
    expect(userFacingDbError({ code: 'P0001', message: '  Payroll period is closed.  ' }, FALLBACK)).toBe('Payroll period is closed.')
    expect(addBreadcrumb).not.toHaveBeenCalled()
  })
  it.each(['EWT01', 'EWT02', 'EWT99', 'SG404', 'SG409', 'SG422'])('%s (the app\'s own code) keeps its message', (code) => {
    expect(userFacingDbError({ code, message: 'Reload the proposal before saving.' }, FALLBACK)).toBe('Reload the proposal before saving.')
    expect(addBreadcrumb).not.toHaveBeenCalled()
  })
})

describe('userFacingDbError — everything else is redacted to the fixed sentence', () => {
  it.each([
    ['a unique violation', '23505', 'duplicate key value violates unique constraint "uq_x"'],
    ['an RLS denial', '42501', 'new row violates row-level security policy for table "x"'],
    ['a foreign-key violation', '23503', 'update or delete on table "x" violates foreign key constraint "x_fk"'],
    ['a developer-facing 22023', '22023', 'submit_sa_payroll_dmc: actor and fingerprint are required'],
    ['an unmapped PostgREST code', 'PGRST116', 'JSON object requested, multiple (or no) rows returned'],
    ['a near-miss EWT code (one digit)', 'EWT1', 'looks like ours but is not'],
    ['a near-miss EWT code (three digits)', 'EWT011', 'looks like ours but is not'],
    ['an EWT code with a prefix', 'XEWT01', 'looks like ours but is not'],
    ['a lowercase ewt code', 'ewt01', 'looks like ours but is not'],
    ['a near-miss SG code (two digits)', 'SG42', 'looks like ours but is not'],
    ['a near-miss SG code (four digits)', 'SG4220', 'looks like ours but is not'],
  ])('%s → fallback, never the raw text, breadcrumb carries the code only', (_n, code, message) => {
    const out = userFacingDbError({ code, message }, FALLBACK)
    expect(out).toBe(FALLBACK)
    expect(out).not.toContain(message)
    expect(addBreadcrumb).toHaveBeenCalledTimes(1)
    expect(addBreadcrumb).toHaveBeenCalledWith({ category: 'db.error.redacted', message: code, level: 'warning' })
  })

  it('a network failure ({ error, status: 0 } — the error has an empty code) → fallback, breadcrumb "unknown"', () => {
    const networkError = { message: 'TypeError: Failed to fetch', details: '', hint: '', code: '' }
    expect(userFacingDbError(networkError, FALLBACK)).toBe(FALLBACK)
    expect(addBreadcrumb).toHaveBeenCalledWith({ category: 'db.error.redacted', message: 'unknown', level: 'warning' })
  })
  it('an error with no code at all → fallback, breadcrumb "unknown"', () => {
    expect(userFacingDbError({ message: 'fetch failed' }, FALLBACK)).toBe(FALLBACK)
    expect(addBreadcrumb).toHaveBeenCalledWith({ category: 'db.error.redacted', message: 'unknown', level: 'warning' })
  })
  it.each([['empty', ''], ['whitespace', '   '], ['missing', undefined]])('P0001 with a %s message → fallback (nothing to show), breadcrumb P0001', (_n, message) => {
    expect(userFacingDbError({ code: 'P0001', message }, FALLBACK)).toBe(FALLBACK)
    expect(addBreadcrumb).toHaveBeenCalledWith({ category: 'db.error.redacted', message: 'P0001', level: 'warning' })
  })
  it('a non-string code or message from a hand-built error never throws', () => {
    expect(userFacingDbError({ code: 42 as unknown as string, message: { x: 1 } as unknown as string }, FALLBACK)).toBe(FALLBACK)
  })
  it('null / undefined (no error at all) → fallback, and no breadcrumb', () => {
    expect(userFacingDbError(null, FALLBACK)).toBe(FALLBACK)
    expect(userFacingDbError(undefined, FALLBACK)).toBe(FALLBACK)
    expect(addBreadcrumb).not.toHaveBeenCalled()
  })
  it('a Sentry that throws never breaks the action: the fallback still comes back', () => {
    addBreadcrumb.mockImplementation(() => { throw new Error('sentry down') })
    expect(userFacingDbError({ code: '23505', message: 'dup' }, FALLBACK)).toBe(FALLBACK)
  })
})

describe('userFacingDbError — storage retirement protocol (EW410 / EW411) maps to its own fixed text', () => {
  it('EW410 → the "take the photo again" sentence, never the exception text, no redaction breadcrumb', () => {
    const out = userFacingDbError({ code: 'EW410', message: 'storage_ref_retired' }, FALLBACK)
    expect(out).toBe('This photo was removed before the report was saved. Please take the photo again.')
    expect(addBreadcrumb).not.toHaveBeenCalled()
  })
  it('EW411 → the generic retry sentence', () => {
    expect(userFacingDbError({ code: 'EW411', message: 'storage_ref_isolation' }, FALLBACK)).toBe('Could not save the photo right now. Please try again.')
  })
  it('a message-only (re-thrown) retirement error is mapped too', () => {
    expect(userFacingDbError({ message: 'storage_ref_retired' }, FALLBACK)).toContain('Please take the photo again')
  })
})
