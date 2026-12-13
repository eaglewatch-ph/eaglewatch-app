import React from 'react'
import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'

const state = vi.hoisted(() => ({ movementThrows: false, dutyThrows: false }))

vi.mock('@/components/ui/load-failed-alert', () => ({ LoadFailedAlert: ({ what }: { what: string }) => <div role="alert">Couldn&apos;t load {what}</div> }))
vi.mock('../movement-history/queries', () => ({
  listMovementHistoryYears: async () => { if (state.movementThrows) throw new Error('read down'); return [] },
  listMovementHistoryEvents: async () => { if (state.movementThrows) throw new Error('read down'); return [] },
}))
vi.mock('../duty-history/queries', () => ({
  loadDutyHistory: async () => { if (state.dutyThrows) throw new Error('read down'); return { perDay: [], detByDay: {}, availableYears: [2026] } },
}))
vi.mock('../movement-history/IasPdfButton', () => ({ default: () => null }))

import MovementHistoryTab from '../movement-history/MovementHistoryTab'
import DutyHistoryTab from '../duty-history/DutyHistoryTab'

afterEach(() => { cleanup(); state.movementThrows = false; state.dutyThrows = false; vi.restoreAllMocks() })

// Failure caught: a history tab is an async server component with no error boundary below the admin error page, so a read that threw
// replaced the WHOLE employee profile with that page. The tab must catch it and show an alert in its own place.
describe('history tabs on a failed read', () => {
  it('movement history: a thrown read renders the alert instead of throwing', async () => {
    state.movementThrows = true
    vi.spyOn(console, 'error').mockImplementation(() => {})
    render(await MovementHistoryTab({ guardId: 'g1', selectedYear: 2026, hrefForYear: (y) => `?y=${y}` }))
    expect(screen.getByText("Couldn't load the movement history")).toBeTruthy()
    expect(screen.queryByText('No movement history yet for this employee.')).toBeNull()
  })
  it('duty history: a thrown read renders the alert instead of throwing', async () => {
    state.dutyThrows = true
    vi.spyOn(console, 'error').mockImplementation(() => {})
    render(await DutyHistoryTab({ guardId: 'g1', selectedYear: 2026, selectedPage: 1, hrefForYear: (y) => `?y=${y}`, hrefForPage: (p) => `?p=${p}` }))
    expect(screen.getByText("Couldn't load the duty history")).toBeTruthy()
    expect(screen.queryByText('No DTR entries yet for this employee.')).toBeNull()
  })
  it('allow: good empty reads still say there is nothing yet, with no alert', async () => {
    render(await MovementHistoryTab({ guardId: 'g1', selectedYear: 2026, hrefForYear: (y) => `?y=${y}` }))
    expect(screen.getByText('No movement history yet for this employee.')).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
    cleanup()
    render(await DutyHistoryTab({ guardId: 'g1', selectedYear: 2026, selectedPage: 1, hrefForYear: (y) => `?y=${y}`, hrefForPage: (p) => `?p=${p}` }))
    expect(screen.getByText('No DTR entries yet for this employee.')).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
  })
})
