// lib/detachment-posts/validate-fields.test.ts
//
// Pins the explicit-fields rule for TEMPORARY posts (see the module doc for
// why: the old Add form silently persisted permanent/BOTH/all-7-days/no-hours
// for what the admin meant as a temporary augmentation post).

import { describe, it, expect } from 'vitest'
import { validateTemporaryPostFields, type PostFieldsForValidation } from './validate-fields'

const PERMANENT_MINIMAL: PostFieldsForValidation = {
  post_type: 'permanent',
  shift_filter: '',
  days_active: [],
}

describe('validateTemporaryPostFields', () => {
  it('accepts a permanent post with no fields set at all — permanent keeps sensible defaults', () => {
    expect(validateTemporaryPostFields(PERMANENT_MINIMAL)).toEqual({ ok: true })
  })

  it('MUTATION CHECK: rejects the exact old-UI payload (code + name only) for a temporary post', () => {
    // Before this fix, PoolEditor's Add form sent only post_code + post_name;
    // createDetachmentPost filled in post_type='permanent', shift_filter='BOTH',
    // all 7 days, no hours regardless of what the admin intended. This test
    // encodes that old payload shape for post_type: 'temporary' and asserts it
    // is now rejected — if someone reverts the validation call, this is the
    // test that catches it (a version of this test with post_type reverted to
    // 'permanent' passes trivially and proves nothing, which is why it must
    // stay pinned to 'temporary').
    const oldUiPayload: PostFieldsForValidation = {
      post_type: 'temporary',
      shift_filter: undefined,
      days_active: undefined,
    }
    const result = validateTemporaryPostFields(oldUiPayload)
    expect(result.ok).toBe(false)
  })

  it('rejects a temporary post with no shift chosen', () => {
    const result = validateTemporaryPostFields({
      post_type: 'temporary',
      shift_filter: '',
      days_active: ['monday'],
      ds_start: '06:00',
      ds_end: '18:00',
    })
    expect(result).toEqual({ ok: false, error: expect.stringContaining('shift') })
  })

  it('rejects a temporary post with no days chosen', () => {
    const result = validateTemporaryPostFields({
      post_type: 'temporary',
      shift_filter: 'DS',
      days_active: [],
      ds_start: '06:00',
      ds_end: '18:00',
    })
    expect(result).toEqual({ ok: false, error: expect.stringContaining('day') })
  })

  it('rejects a temporary DS post missing the DS hours window', () => {
    const result = validateTemporaryPostFields({
      post_type: 'temporary',
      shift_filter: 'DS',
      days_active: ['monday'],
      ds_start: null,
      ds_end: null,
    })
    expect(result).toEqual({ ok: false, error: expect.stringContaining('DS') })
  })

  it('rejects a temporary NS post missing the NS hours window', () => {
    const result = validateTemporaryPostFields({
      post_type: 'temporary',
      shift_filter: 'NS',
      days_active: ['monday'],
      ns_start: '18:00',
      ns_end: '',
    })
    expect(result.ok).toBe(false)
  })

  it('rejects a temporary BOTH post missing either half of the hours', () => {
    const missingNs = validateTemporaryPostFields({
      post_type: 'temporary',
      shift_filter: 'BOTH',
      days_active: ['monday'],
      ds_start: '06:00',
      ds_end: '18:00',
      ns_start: '',
      ns_end: '',
    })
    expect(missingNs.ok).toBe(false)

    const missingDs = validateTemporaryPostFields({
      post_type: 'temporary',
      shift_filter: 'BOTH',
      days_active: ['monday'],
      ds_start: '',
      ds_end: '',
      ns_start: '18:00',
      ns_end: '06:00',
    })
    expect(missingDs.ok).toBe(false)
  })

  it('accepts a complete temporary DS post', () => {
    const result = validateTemporaryPostFields({
      post_type: 'temporary',
      shift_filter: 'DS',
      days_active: ['monday', 'tuesday'],
      ds_start: '06:00',
      ds_end: '18:00',
      ns_start: null,
      ns_end: null,
    })
    expect(result).toEqual({ ok: true })
  })

  it('accepts a complete temporary BOTH post with both windows filled', () => {
    const result = validateTemporaryPostFields({
      post_type: 'temporary',
      shift_filter: 'BOTH',
      days_active: ['saturday', 'sunday'],
      ds_start: '06:00',
      ds_end: '18:00',
      ns_start: '18:00',
      ns_end: '06:00',
    })
    expect(result).toEqual({ ok: true })
  })

  it('ignores hours entirely for a permanent post, even a permanent one with a shift and days set', () => {
    const result = validateTemporaryPostFields({
      post_type: 'permanent',
      shift_filter: 'BOTH',
      days_active: ['monday'],
      ds_start: null,
      ds_end: null,
      ns_start: null,
      ns_end: null,
    })
    expect(result).toEqual({ ok: true })
  })
})
