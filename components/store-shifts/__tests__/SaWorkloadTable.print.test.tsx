import { describe, it, expect, vi } from 'vitest'
import { render } from '@testing-library/react'
import { SaWorkloadTable } from '../SaWorkloadTable'
import type { SaWorkload } from '@/lib/store-shifts/sa-workload'

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(''),
  usePathname: () => '/d',
  useRouter: () => ({ replace: () => {}, push: () => {} }),
}))

const row = (i: number): SaWorkload => ({
  sa: `SA ${String(i).padStart(2, '0')}`, employeeId: null, stores: 20 - i, vacancies: 0, dqCount: 0,
  dayShifts: 5, nightShifts: 2, schedManHours: 40, authManHours: 41, relievers: 1,
})

describe('SaWorkloadTable print', () => {
  it('prints EVERY row (the on-screen table is paginated at 10) and hides the screen UI on paper', () => {
    const rows = Array.from({ length: 13 }, (_, i) => row(i))
    const { container } = render(
      <SaWorkloadTable rows={rows} activeSa="all" onFilter={() => {}} onView={() => {}} manHours="sched" showNight />,
    )
    const printBlock = container.querySelector('.print\\:block')!
    expect(printBlock).not.toBeNull()
    expect(printBlock.className).toContain('hidden')
    expect(printBlock.querySelectorAll('tbody tr')).toHaveLength(13)
    // on-screen desktop table shows one page only, and is hidden in print
    const screenTable = container.querySelector('.md\\:block')!
    expect(screenTable.className).toContain('print:hidden')
    expect(screenTable.querySelectorAll('tbody tr')).toHaveLength(10)
    // the cards and the pager do not print either
    expect(container.querySelector('.md\\:hidden')!.className).toContain('print:hidden')
    expect(container.querySelector('.border-t.px-4.pb-3')!.className).toContain('print:hidden')
    // no interactive controls in the printed table
    expect(printBlock.querySelectorAll('button, [role="button"]')).toHaveLength(0)
  })
})
