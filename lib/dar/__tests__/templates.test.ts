import { describe, it, expect } from 'vitest'
import { applyTemplateDefaults } from '../templates'
import type { ExistingEntry } from '../build-roster'

describe('applyTemplateDefaults', () => {
  const baseTemplate = {
    'post-1': {
      default_guard_id: 'guard-1',
      default_status_code: 'present',
      default_time_in: '06:00',
      default_time_out: '18:00',
    },
  }

  it('adds rows for posts not in existing entries', () => {
    const out = applyTemplateDefaults([], baseTemplate, [])
    expect(out.length).toBe(2) // DS + NS
    expect(out[0].post_id).toBe('post-1')
    expect(out[0].shift).toBe('DS')
    expect(out[1].shift).toBe('NS')
    expect(out[0].guard_id).toBe('guard-1')
    expect(out[0].status_code).toBe('present')
  })

  it('skips template entries when the (post, shift) already exists', () => {
    const existing: ExistingEntry[] = [{
      post_id: 'post-1',
      shift: 'DS',
      guard_id: 'guard-other',
      status_code: 'present',
      time_in: null,
      time_out: null,
      draft_or_submitted: 'submitted',
    }]
    const out = applyTemplateDefaults(existing, baseTemplate, [])
    expect(out.length).toBe(2) // 1 existing + 1 NS from template
    expect(out[0].guard_id).toBe('guard-other') // existing preserved
    expect(out[1].shift).toBe('NS')
    expect(out[1].guard_id).toBe('guard-1') // from template
  })

  it('movement precedence: swaps default_status_code for active movement', () => {
    const movements = [{ guard_id: 'guard-1', movement_type: 'vacation_leave' }]
    const out = applyTemplateDefaults([], baseTemplate, movements)
    expect(out[0].status_code).toBe('VL')
    expect(out[1].status_code).toBe('VL')
    expect(out[0].guard_id).toBe('guard-1')
  })

  it('movement precedence: respects unknown movement_type (passes through)', () => {
    const movements = [{ guard_id: 'guard-1', movement_type: 'something_new' }]
    const out = applyTemplateDefaults([], baseTemplate, movements)
    expect(out[0].status_code).toBe('present') // template default preserved
  })

  it('ignores movements for guards not in any template entry', () => {
    const movements = [{ guard_id: 'guard-99', movement_type: 'vacation_leave' }]
    const out = applyTemplateDefaults([], baseTemplate, movements)
    expect(out[0].status_code).toBe('present')
  })

  it('handles template entries with null default_guard_id', () => {
    const tmpl = {
      'post-2': {
        default_guard_id: null,
        default_status_code: 'day_off',
        default_time_in: null,
        default_time_out: null,
      },
    }
    const out = applyTemplateDefaults([], tmpl, [])
    expect(out[0].guard_id).toBeNull()
    expect(out[0].status_code).toBe('day_off')
  })
})
