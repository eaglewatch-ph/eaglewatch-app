import { describe, it, expect } from 'vitest'
import { isDuplicateClientSubmission, isDefiniteRefusal } from '../idempotency'

describe('isDuplicateClientSubmission', () => {
  it('is TRUE for a 23505 raised by the client_submission_id index (idempotent replay)', () => {
    expect(isDuplicateClientSubmission({
      code: '23505',
      message: 'duplicate key value violates unique constraint "sa_inspections_sp_client_submission_id_key"',
      details: 'Key (client_submission_id)=(b3f1...) already exists.',
    })).toBe(true)
  })

  it('is FALSE for a 23505 on a DIFFERENT unique index (the 2026-06-26 inspection_ref outage)', () => {
    // This is the exact failure that must NOT be swallowed as success.
    expect(isDuplicateClientSubmission({
      code: '23505',
      message: 'duplicate key value violates unique constraint "sa_inspections_sp_inspection_ref_key"',
      details: 'Key (inspection_ref)=(INS-2026-100) already exists.',
    })).toBe(false)
  })

  it('is FALSE for non-23505 errors', () => {
    expect(isDuplicateClientSubmission({ code: '23503', message: 'foreign key violation' })).toBe(false)
    expect(isDuplicateClientSubmission({ code: '42703', message: 'column does not exist' })).toBe(false)
  })

  it('is FALSE for null / undefined / non-error input', () => {
    expect(isDuplicateClientSubmission(null)).toBe(false)
    expect(isDuplicateClientSubmission(undefined)).toBe(false)
    expect(isDuplicateClientSubmission('boom')).toBe(false)
  })

  it('matches on details when the constraint name is absent from message', () => {
    expect(isDuplicateClientSubmission({
      code: '23505',
      message: 'duplicate key value violates unique constraint',
      details: 'Key (client_submission_id)=(abc) already exists.',
    })).toBe(true)
  })
})

describe('isDefiniteRefusal', () => {
  it.each([
    ['foreign-key violation 23503', '23503'],
    ['check violation 23514', '23514'],
    ['unique violation 23505', '23505'],
    ['insufficient privilege 42501', '42501'],
    ['undefined table 42P01', '42P01'],
    ['PostgREST PGRST116 (a real, answered refusal)', 'PGRST116'],
  ])('is TRUE for %s on a real response', (_n, code) => {
    expect(isDefiniteRefusal({ code }, 400)).toBe(true)
    expect(isDefiniteRefusal({ code }, undefined)).toBe(true)
  })

  it.each([
    ['connection exception 08006', '08006'],
    ['connection failure 08001', '08001'],
    ['admin shutdown 57P01', '57P01'],
    ['crash shutdown 57P02', '57P02'],
    ['PostgREST PGRST000 (cannot connect)', 'PGRST000'],
    ['PostgREST PGRST001', 'PGRST001'],
    ['PostgREST PGRST002', 'PGRST002'],
  ])('is FALSE for the connection/gateway class %s', (_n, code) => {
    expect(isDefiniteRefusal({ code }, 503)).toBe(false)
  })

  it('is FALSE when the error has no code, or the code is not a string', () => {
    expect(isDefiniteRefusal({ code: '' }, 500)).toBe(false)
    expect(isDefiniteRefusal({}, 500)).toBe(false)
    expect(isDefiniteRefusal({ code: 23503 }, 400)).toBe(false)
  })

  it('is FALSE for a transport error (status 0), even with a database-looking code', () => {
    expect(isDefiniteRefusal({ code: '23503' }, 0)).toBe(false)
    expect(isDefiniteRefusal({ code: '' }, 0)).toBe(false)
  })

  it('is FALSE for a null / undefined error', () => {
    expect(isDefiniteRefusal(null, 200)).toBe(false)
    expect(isDefiniteRefusal(undefined, undefined)).toBe(false)
  })
})
