import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

const { save } = vi.hoisted(() => ({ save: vi.fn() }))
vi.mock('../actions', () => ({ saveIncompleteDates: save }))
vi.mock('@/lib/ui/safe-refresh', () => ({ useSafeRefresh: () => async () => {}, UNSAVED_EDITS_TOAST_TEXT: '' }))

import IncompleteList from '../IncompleteList'

afterEach(cleanup)

const person = (id: string, name: string) => ({
  employeeId: id, name, code: null, joinedOn: '2024-03-01', supervisorSince: null, noLogin: false, promotedOn: null,
  sites: [{ detachmentId: 'd1', detachmentName: 'Sample Site', position: 'Supervisor', allowanceMissing: false, periodId: id === 'e1' ? 11 : 12, positionSince: null }],
})

describe('Incomplete info', () => {
  // Caught: a row the database refused was cleared, or a saved row was sent again with the next Save.
  it('keeps what was typed in a refused row and drops it from a saved one', async () => {
    save.mockResolvedValue({ ok: true, results: { 'since:e1': 'Not saved. The date is before they joined Eaglewatch.', 'since:e2': null } })
    render(<IncompleteList people={[person('e1', 'Person One'), person('e2', 'Person Two')]} canEdit />)
    const table = within(screen.getByRole('table'))
    const box = (name: string) => table.getByLabelText(`Supervisor since, ${name}`) as HTMLInputElement

    fireEvent.change(box('Person One'), { target: { value: '2020-01-03' } })
    fireEvent.change(box('Person Two'), { target: { value: '2025-09-01' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save dates' }))

    expect((await table.findByRole('alert')).textContent).toContain('before they joined')
    expect(box('Person One').value).toBe('2020-01-03')
    expect(box('Person Two').value).toBe('')
    expect(save).toHaveBeenCalledWith({
      since: [{ employeeId: 'e1', expected: null, date: '2020-01-03' }, { employeeId: 'e2', expected: null, date: '2025-09-01' }],
      positions: [],
    })
  })

  // Caught: a refused row leaving the list with the refresh, then sent again by the next Save over the date it never showed.
  it('keeps a refused row on screen after the refresh takes its gap away', async () => {
    save.mockResolvedValue({ ok: true, results: { 'since:e1': 'Not saved. This was changed since you opened the page.' } })
    const view = render(<IncompleteList people={[person('e1', 'Person One')]} canEdit />)
    const box = () => within(screen.getByRole('table')).getByLabelText('Supervisor since, Person One') as HTMLInputElement

    fireEvent.change(box(), { target: { value: '2020-01-03' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save dates' }))
    await within(screen.getByRole('table')).findByRole('alert')
    view.rerender(<IncompleteList people={[{ ...person('e1', 'Person One'), supervisorSince: '2021-05-05' }]} canEdit />)

    expect(box().value).toBe('2020-01-03')
  })

  // Caught: a position date another editor saved first hiding the refusal for good, the warning on and no way to clear it.
  it('shows a refused position date beside the one on file until it is discarded', async () => {
    save.mockReset()
    save.mockResolvedValue({ ok: true, results: { 'position:11': 'Not saved. This was changed since you opened the page.' } })
    const view = render(<IncompleteList people={[person('e1', 'Person One')]} canEdit />)
    const table = () => within(screen.getByRole('table'))
    fireEvent.change(table().getByLabelText('In this position since at Sample Site, Person One'), { target: { value: '2024-04-01' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save dates' }))
    await table().findByRole('alert')
    const p = person('e1', 'Person One')
    view.rerender(<IncompleteList people={[{ ...p, supervisorSince: '2021-01-01', sites: [{ ...p.sites[0], positionSince: '2024-05-05' }] }]} canEdit />)

    expect(table().getByRole('alert').textContent).toContain('changed since')
    expect(table().getByText(/You typed/).textContent).toContain('2024')
    expect(table().getByText(/You typed/).textContent).toContain('Apr')
    fireEvent.click(table().getByRole('button', { name: 'Discard my date' }))

    expect(screen.queryByText('Person One')).toBeNull()
    expect(screen.queryByText(/Some dates were not saved/)).toBeNull()
    expect(save).toHaveBeenCalledTimes(1)
  })

  // Caught: the warning staying on for a refusal whose period another editor closed, with nothing left to discard.
  it('drops the warning when the refused period is no longer listed', async () => {
    save.mockReset()
    save.mockResolvedValue({ ok: true, results: { 'position:11': 'Not saved. This was changed since you opened the page.' } })
    const view = render(<IncompleteList people={[person('e1', 'Person One')]} canEdit />)
    const table = () => within(screen.getByRole('table'))
    fireEvent.change(table().getByLabelText('In this position since at Sample Site, Person One'), { target: { value: '2024-04-01' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save dates' }))
    await table().findByRole('alert')
    const p = person('e1', 'Person One')
    view.rerender(<IncompleteList people={[{ ...p, sites: [{ ...p.sites[0], periodId: 99, positionSince: '2024-05-05' }] }]} canEdit />)

    expect(screen.queryByText(/Some dates were not saved/)).toBeNull()
  })

  // Caught: a date retyped while the save ran being dropped by the answer for the earlier one.
  it('locks the date boxes while the save runs', async () => {
    let answer!: (value: unknown) => void
    save.mockReset()
    save.mockReturnValueOnce(new Promise((resolve) => { answer = resolve }))
    render(<IncompleteList people={[person('e1', 'Person One')]} canEdit />)
    const box = (label: string) => within(screen.getByRole('table')).getByLabelText(label) as HTMLInputElement

    fireEvent.change(box('Supervisor since, Person One'), { target: { value: '2020-01-03' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save dates' }))
    await waitFor(() => expect(box('Supervisor since, Person One').disabled).toBe(true))
    expect(box('In this position since at Sample Site, Person One').disabled).toBe(true)

    await act(async () => answer({ ok: true, results: { 'since:e1': null } }))
    expect(box('Supervisor since, Person One').disabled).toBe(false)
  })
})
