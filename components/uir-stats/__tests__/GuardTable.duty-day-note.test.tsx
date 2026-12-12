import { describe, it, expect } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import { GuardTable } from '../GuardTable'
import { DUTY_DAY_RULE_TEXT } from '@/lib/uir/duty-day-note'
import type { UirStatsResult } from '@/lib/uir-stats/types'

const guard = { guard_id: 'g1', guard_code: 'G1', guard: 'Ana', site: 'Site', n: 4, rejected: 1, with_photo: 2, guard_days: 10, per_duty_day: 0.5 }
const withRows = { guards: { most_filed: [guard], most_rejected: [], below_2: [] } } as unknown as UirStatsResult
const noRows = { guards: { most_filed: [], most_rejected: [], below_2: [] } } as unknown as UirStatsResult
const mount = (result: UirStatsResult, showTable = false) => render(<GuardTable result={result} showTable={showTable} onToggleTable={() => {}} />)

describe('GuardTable — duty-day rate note (UIRs ÷ duty days can differ from Per duty day)', () => {
  it('default view: the note carries the duty-day rule and says it can differ from UIRs ÷ duty days', () => {
    mount(withRows)
    const note = screen.getByTestId('duty-day-rate-note')
    expect(note).toHaveTextContent(DUTY_DAY_RULE_TEXT)
    expect(note).toHaveTextContent(/can differ from UIRs ÷ duty days/)
  })
  it('default view: the Per duty day header points at the note (aria-describedby) and has a title', () => {
    mount(withRows)
    const header = screen.getByRole('columnheader', { name: 'Per duty day' })
    expect(header.getAttribute('aria-describedby')).toBe(screen.getByTestId('duty-day-rate-note').id)
    expect(header.getAttribute('title')).toBe(DUTY_DAY_RULE_TEXT)
  })
  it('table view: the note is still rendered, outside the generated table, and the column says it is by duty day', () => {
    mount(withRows, true)
    const note = screen.getByTestId('duty-day-rate-note')
    expect(note).toHaveTextContent(DUTY_DAY_RULE_TEXT)
    expect(within(screen.getByRole('table')).queryByTestId('duty-day-rate-note')).toBeNull()
    expect(screen.getAllByRole('columnheader').map((h) => h.textContent)).toContain('Per duty day (by duty day)')
  })
  it('no rows ⇒ no note', () => {
    mount(noRows)
    expect(screen.queryByTestId('duty-day-rate-note')).toBeNull()
  })
})
