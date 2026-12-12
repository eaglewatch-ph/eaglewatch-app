import { describe, it, expect } from 'vitest'
import { parseLifecycleForm, lifecycleChanged } from '../lifecycle-form'

const fd = (o: Record<string, string>) => { const f = new FormData(); for (const [k, v] of Object.entries(o)) f.set(k, v); return f }

describe('parseLifecycleForm', () => {
  it('parses the hidden initial triple, empty strings become null', () => {
    const lc = parseLifecycleForm(fd({ status: 'terminated', start_date: '2026-01-01', end_date: '2026-10-01',
      initial_status: 'operational', initial_start_date: '', initial_end_date: '' }), null)
    expect(lc.initial).toEqual({ status: 'operational', startDate: null, endDate: null })
    expect(lc).toMatchObject({ status: 'terminated', startDate: '2026-01-01', endDate: '2026-10-01' })
  })
  it('drops end_date for an active status', () => {
    expect(parseLifecycleForm(fd({ status: 'operational', end_date: '2026-10-01', initial_status: 'operational' }), null).endDate).toBeNull()
    expect(parseLifecycleForm(fd({ status: 'single_post', end_date: '2026-10-01', initial_status: 'operational' }), null).endDate).toBeNull()
  })
  it('reads the reopen radios', () => {
    expect(parseLifecycleForm(fd({ status: 'operational', reopen: 'mistake', initial_status: 'terminated' }), null).reopen).toEqual({ kind: 'mistake' })
    expect(parseLifecycleForm(fd({ status: 'operational', reopen: 'reopened', reopened_on: '2026-10-01', initial_status: 'terminated' }), null).reopen)
      .toEqual({ kind: 'reopened', on: '2026-10-01' })
    expect(parseLifecycleForm(fd({ status: 'operational', initial_status: 'terminated' }), null).reopen).toBeNull()
  })
  it('falls back to the pre-read row when initial_status is absent', () => {
    const lc = parseLifecycleForm(fd({ status: 'operational' }), { status: 'terminated', start_date: '2025-01-01', end_date: '2026-02-02' })
    expect(lc.initial).toEqual({ status: 'terminated', startDate: '2025-01-01', endDate: '2026-02-02' })
  })
})

describe('lifecycleChanged', () => {
  it('is false for an unrelated edit of a legacy undated terminated store', () => {
    const lc = parseLifecycleForm(fd({ status: 'terminated', end_date: '', start_date: '',
      initial_status: 'terminated', initial_start_date: '', initial_end_date: '' }), null)
    expect(lifecycleChanged(lc)).toBe(false)
  })
  it('is true when any of the three differs', () => {
    const base = { initial_status: 'operational', initial_start_date: '', initial_end_date: '' }
    expect(lifecycleChanged(parseLifecycleForm(fd({ ...base, status: 'single_post' }), null))).toBe(true)
    expect(lifecycleChanged(parseLifecycleForm(fd({ ...base, status: 'operational', start_date: '2026-01-01' }), null))).toBe(true)
    expect(lifecycleChanged(parseLifecycleForm(fd({ ...base, status: 'terminated', end_date: '2026-01-01' }), null))).toBe(true)
  })
})
