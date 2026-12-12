/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'
import type { AnomalyResult } from '@/lib/dashboard/anomalies/types'

const getAnomalies = vi.fn()
vi.mock('@/lib/dashboard/anomalies/load', () => ({ getAnomalies: (...a: unknown[]) => getAnomalies(...a) }))
vi.mock('@/components/dashboard/CardShell', () => ({
  CardShell: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))
const canEditDisciplineMock = vi.fn(() => true)
vi.mock('@/lib/admin-rbac/access', () => ({
  getAdminAccess: async () => ({}),
  canEditDiscipline: () => canEditDisciplineMock(),
}))
vi.mock('../StalledNudgeButton', () => ({ StalledNudgeButton: () => <button type="button">Nudge all</button> }))

import { AnomaliesCard } from '../AnomaliesCard'

const base: AnomalyResult = {
  key: 'sa-idle-pct', label: 'SA idle time', classification: 'manhour',
  count: 0, severity: 'ok', items: [], drillHref: '/x',
}

async function renderWith(r: AnomalyResult) {
  getAnomalies.mockResolvedValue({ results: [r], asOfMs: 0 })
  render(await AnomaliesCard())
}
afterEach(() => { cleanup(); vi.clearAllMocks() })

describe('AnomaliesCard — partial rows (FU-8a)', () => {
  it('partial with offenders shows the count AND says partial (accessible name + visible chip)', async () => {
    await renderWith({ ...base, count: 2, severity: 'warn', partial: true, subtitle: "partial — couldn't check: Ben Cruz", subtitleTone: 'danger' })
    expect(screen.getByRole('link', { name: /SA idle time: 2 warn \(partial/ })).toBeTruthy()
    expect(screen.getByText('partial')).toBeTruthy()
    expect(screen.getByText('partial').className).toContain('text-amber-700')   // amber like the nav "?", not low-emphasis gray
    expect(screen.getByText(/couldn't check: Ben Cruz/)).toBeTruthy()
  })
  it('partial with 0 offenders is NOT a green clear', async () => {
    await renderWith({ ...base, partial: true, subtitle: "partial — couldn't check: Ben Cruz" })
    expect(screen.getByRole('link', { name: /SA idle time: partial/ })).toBeTruthy()
    expect(screen.queryByText('✓')).toBeNull()
  })
  it('SA incomplete duties with only unverifiable approvals (count 0, partial) shows the note and no clear badge / accessible "clear"', async () => {
    await renderWith({ ...base, key: 'sa-incomplete-duties', label: 'SA incomplete duties', partial: true, subtitle: "1 approved payroll couldn't be day-checked", subtitleTone: 'info' })
    expect(screen.getByRole('link', { name: /SA incomplete duties: partial/ })).toBeTruthy()
    expect(screen.queryByRole('link', { name: /SA incomplete duties: clear/ })).toBeNull()
    expect(screen.queryByText('✓')).toBeNull()
    expect(screen.getByText(/1 approved payroll couldn't be day-checked/)).toBeTruthy()
  })
  it('a plain 0 stays a clear', async () => {
    await renderWith(base)
    expect(screen.getByRole('link', { name: 'SA idle time: clear' })).toBeTruthy()
    expect(screen.getByText('✓')).toBeTruthy()
  })
})

describe('AnomaliesCard — stalled-discipline nudge needs Discipline edit', () => {
  const stalled: AnomalyResult = { ...base, key: 'stalled-discipline', label: 'Stalled IAS', classification: 'discipline', count: 3, severity: 'warn' }
  it('an editor sees the Nudge all button', async () => {
    canEditDisciplineMock.mockReturnValue(true)
    await renderWith(stalled)
    expect(screen.getByRole('button', { name: 'Nudge all' })).toBeTruthy()
  })
  it('a view-only admin does not (the action would refuse them)', async () => {
    canEditDisciplineMock.mockReturnValue(false)
    await renderWith(stalled)
    expect(screen.queryByRole('button', { name: 'Nudge all' })).toBeNull()
  })
})
