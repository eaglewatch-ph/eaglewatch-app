import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import Scorecards from '../Scorecards'
import type { SupervisorScorecard } from '@/lib/post-inspections/compliance'

// Over-filing must not read like "823/224 checks": the card shows credited/required and the surplus as a muted note.

afterEach(cleanup)

const card = (over: Partial<SupervisorScorecard>): SupervisorScorecard => ({
  employeeId: 'e1', name: 'Juan Cruz', filed: 10, required: 10, credited: 10, pct: 100, areaDays: 1, zeroDays: 0, ...over,
})

describe('Scorecards checks label', () => {
  it('shows credited/required and a separate +N extra note for over-filing', () => {
    render(<Scorecards cards={[card({ filed: 823, required: 224, credited: 224 })]} targetPct={85} supervisorFilter={null} />)
    expect(screen.getByText(/224\/224 checks/)).toBeTruthy()
    expect(screen.queryByText(/823\/224/)).toBeNull()
    const extra = screen.getByText('+599 extra')
    expect(extra.getAttribute('title')).toMatch(/do not raise the score/)
  })
  it('shows no extra note when nothing was over-filed', () => {
    render(<Scorecards cards={[card({ filed: 6, required: 10, credited: 6, pct: 60 })]} targetPct={85} supervisorFilter={null} />)
    expect(screen.getByText(/6\/10 checks/)).toBeTruthy()
    expect(screen.queryByText(/extra/)).toBeNull()
  })
})
