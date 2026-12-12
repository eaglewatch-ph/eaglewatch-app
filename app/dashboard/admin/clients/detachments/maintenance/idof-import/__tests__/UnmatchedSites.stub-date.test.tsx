import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'

vi.mock('@/components/pickers/DetachmentPicker', () => ({ default: () => null }))
vi.mock('@/components/managed-combobox/OptionListCombobox', () => ({ default: () => null }))
vi.mock('../actions', () => ({ createTerminatedSiteStub: vi.fn(), resolveIdofSite: vi.fn() }))

import UnmatchedSites from '../UnmatchedSites'
import { TodayProvider } from '@/lib/datetime/today-context'
import * as actions from '../actions'

function renderSites(latestSheetDate: string | null | undefined) {
  const item = { site: 'Old Site', lines: [5], itemCount: 1, candidates: [], latestSheetDate } as never
  render(
    <TodayProvider today="2026-10-07" nowMs={Date.parse('2026-10-07T04:00:00Z')}>
      <UnmatchedSites runId="run-1" items={[item]} cityOptions={[]} cityPerms={{ canAdd: false, canManage: false }} cityDegraded={false} onReplanned={vi.fn()} />
    </TodayProvider>,
  )
  fireEvent.click(screen.getByRole('button', { name: /Create as terminated historical site/ }))
}

describe('UnmatchedSites stub form', () => {
  it('starts empty, shows the sheet hint, fills on "Use this", gates the create button', () => {
    renderSites('2024-02-29')
    const input = screen.getByLabelText('Stub site termination date') as HTMLInputElement
    const create = screen.getByRole('button', { name: /^Create “Old Site” \(terminated\)$/ }) as HTMLButtonElement
    expect(input.value).toBe('')
    expect(input.max).toBe('2026-10-07')
    expect(create.disabled).toBe(true)
    expect(screen.getByText(/Latest IDOF line on the sheet: 2024-02-29/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Use this' }))
    expect(input.value).toBe('2024-02-29')
    expect(create.disabled).toBe(false)
    fireEvent.click(create)
    expect(actions.createTerminatedSiteStub).toHaveBeenCalledWith(expect.objectContaining({ site: 'Old Site', endDate: '2024-02-29' }))
  })
  it('a plan without latestSheetDate (older payload) renders no hint and still requires a date', () => {
    renderSites(undefined)
    expect(screen.queryByText(/Latest IDOF line/)).toBeNull()
    expect(screen.queryByRole('button', { name: 'Use this' })).toBeNull()
    expect((screen.getByRole('button', { name: /^Create “Old Site” \(terminated\)$/ }) as HTMLButtonElement).disabled).toBe(true)
  })
  it('M7: a sheet date AFTER today hides "Use this" and says why; today itself is still usable', () => {
    renderSites('2026-10-08')
    expect(screen.getByText(/Latest IDOF line on the sheet: 2026-10-08/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Use this' })).toBeNull()
    expect(screen.getByText("The sheet's latest line is after today — type the real last day served.")).toBeTruthy()
    expect((screen.getByLabelText('Stub site termination date') as HTMLInputElement).value).toBe('')
  })
  it('M7: a sheet date equal to today keeps "Use this"', () => {
    renderSites('2026-10-07')
    expect(screen.getByRole('button', { name: 'Use this' })).toBeTruthy()
    expect(screen.queryByText(/after today/)).toBeNull()
  })
  it('M7: the create action\'s refusal shows inline under the stub form (not at the top of the list) and clears on the next attempt', async () => {
    vi.mocked(actions.createTerminatedSiteStub).mockResolvedValueOnce({ error: "The termination date can't be after today." })
    renderSites('2024-02-29')
    fireEvent.change(screen.getByLabelText('Stub site termination date'), { target: { value: '2026-10-09' } })
    fireEvent.click(screen.getByRole('button', { name: /^Create “Old Site” \(terminated\)$/ }))
    const msg = await screen.findByText("The termination date can't be after today.")
    expect(msg.getAttribute('role')).toBe('alert')
    // inside the stub form's own box (the dashed container), alongside the Create button
    expect(msg.parentElement?.className).toContain('border-dashed')
    expect(screen.getAllByText("The termination date can't be after today.")).toHaveLength(1)
    // closing the stub form drops the stale error
    fireEvent.click(screen.getByRole('button', { name: /Create as terminated historical site/ }))
    await waitFor(() => expect(screen.queryByText("The termination date can't be after today.")).toBeNull())
  })
})
