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

  // Caught: a date retyped while the save ran being dropped by the answer for the earlier one.
  it('keeps a date retyped while the save runs, against the one just saved', async () => {
    let answer!: (value: unknown) => void
    save.mockReset()
    save.mockReturnValueOnce(new Promise((resolve) => { answer = resolve })).mockResolvedValue({ ok: true, results: {} })
    render(<IncompleteList people={[person('e1', 'Person One')]} canEdit />)
    const box = () => within(screen.getByRole('table')).getByLabelText('Supervisor since, Person One') as HTMLInputElement

    fireEvent.change(box(), { target: { value: '2020-01-03' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save dates' }))
    fireEvent.change(box(), { target: { value: '2020-02-04' } })
    await act(async () => answer({ ok: true, results: { 'since:e1': null } }))

    expect(box().value).toBe('2020-02-04')
    fireEvent.click(await screen.findByRole('button', { name: 'Save dates' }))
    await waitFor(() => expect(save).toHaveBeenLastCalledWith({ since: [{ employeeId: 'e1', expected: '2020-01-03', date: '2020-02-04' }], positions: [] }))
  })
})
