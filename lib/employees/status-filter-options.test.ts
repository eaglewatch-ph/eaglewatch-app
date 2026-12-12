import { describe, it, expect } from 'vitest'
import { buildStatusFilterOptions } from './status-filter-options'
import { EMPLOYEE_TIERS } from './tiers'

describe('buildStatusFilterOptions', () => {
  it('orders options by tier and tags each with its tier label as group', () => {
    // one status from the Active tier and one from the In Process tier
    const active = EMPLOYEE_TIERS.find((t) => t.id === 'active')!.statuses[0]
    const inProc = EMPLOYEE_TIERS.find((t) => t.id === 'in_process')!.statuses[0]
    const opts = buildStatusFilterOptions([active, inProc])
    // In Process tier comes before Active tier in EMPLOYEE_TIERS order
    expect(opts.map((o) => o.value)).toEqual([inProc, active])
    expect(opts[0].group).toBe('In Process')
    expect(opts[1].group).toBe('Active')
  })

  it('only includes statuses that are present in the input', () => {
    const active = EMPLOYEE_TIERS.find((t) => t.id === 'active')!.statuses[0]
    const opts = buildStatusFilterOptions([active])
    expect(opts).toHaveLength(1)
    expect(opts[0].value).toBe(active)
  })

  it('appends an unknown (untiered) status ungrouped, never dropping it', () => {
    const active = EMPLOYEE_TIERS.find((t) => t.id === 'active')!.statuses[0]
    const opts = buildStatusFilterOptions([active, 'made_up_status'])
    const made = opts.find((o) => o.value === 'made_up_status')
    expect(made).toBeDefined()
    expect(made!.group).toBeUndefined()
    // grouped statuses come first, ungrouped appended last
    expect(opts[opts.length - 1].value).toBe('made_up_status')
  })

  it('falls back to the raw value when no STATUS_LABELS entry exists', () => {
    const opts = buildStatusFilterOptions(['made_up_status'])
    expect(opts[0].label).toBe('made_up_status')
  })
})
