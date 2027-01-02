import { describe, it, expect } from 'vitest'
import { render } from '@testing-library/react'
import { SaWorkloadTable } from '../SaWorkloadTable'
import type { SaWorkload } from '@/lib/store-shifts/sa-workload'

const row = (i: number): SaWorkload => ({
  sa: `SA ${String(i).padStart(2, '0')}`, employeeId: null, stores: 20 - i, vacancies: 0, dqCount: 0,
  dayShifts: 5, nightShifts: 2, schedManHours: 40, authManHours: 41, relievers: 1,
})

describe('SaWorkloadTable print', () => {
  // The paper copy is the only SA table left on the Dashboard: a missing row or a copy showing on screen is the failure.
  it('prints EVERY row, on paper only, with no controls', () => {
    const rows = Array.from({ length: 13 }, (_, i) => row(i))
    const { container } = render(<SaWorkloadTable rows={rows} manHours="sched" showNight />)
    const printBlock = container.querySelector('.print\\:block')!
    expect(printBlock.className).toContain('hidden')
    expect(printBlock.querySelectorAll('tbody tr')).toHaveLength(13)
    expect(container.querySelectorAll('table')).toHaveLength(1)
    expect(printBlock.querySelectorAll('button, [role="button"]')).toHaveLength(0)
  })
})
