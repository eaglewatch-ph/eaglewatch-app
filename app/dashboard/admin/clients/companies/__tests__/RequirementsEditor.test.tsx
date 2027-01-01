import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'
import { toRequirementValues } from '@/lib/client-requirements/resolve'
import { buildUnitFacts, type DetachmentRequirementRow } from '@/lib/client-requirements/suggest'

const save = vi.fn()
const load = vi.fn()
const success = vi.fn()
vi.mock('../requirements/actions', () => ({ saveClientRequirements: (...a: unknown[]) => save(...a) }))
vi.mock('../requirements/load-actions', () => ({ loadRequirementEditor: (...a: unknown[]) => load(...a) }))
vi.mock('sonner', () => ({ toast: { success: (...a: unknown[]) => success(...a) } }))
vi.mock('@/lib/ui/safe-refresh', () => ({
  useSafeRefresh: () => vi.fn(), noteServerReached: () => false, UNSAVED_EDITS_TOAST_TEXT: '',
}))
vi.mock('@/components/managed-combobox/OptionListCombobox', () => ({ default: () => null }))

import RequirementsEditor from '../requirements/RequirementsEditor'

/** The client asks 3 OJT days; `own` are the sites with a value of their own. */
const loaded = (own: DetachmentRequirementRow[] = []) => ({
  ok: true,
  values: toRequirementValues({ ojt_days: 3 }),
  version: 1,
  facts: buildUnitFacts(own, new Map(), (v) => v),
})

async function open() {
  render(<RequirementsEditor clientId="c1" clientName="Acme" uniform={null} onClose={() => {}} />)
  return screen.findByLabelText('OJT days', { selector: 'input' })
}
const field = (label: string) => screen.getByLabelText<HTMLInputElement>(label, { selector: 'input' })
const type = (input: HTMLElement, value: string) => fireEvent.change(input, { target: { value } })
const clickSave = () => fireEvent.click(screen.getByRole('button', { name: 'Save' }))

afterEach(() => { cleanup(); vi.resetAllMocks() })

describe('RequirementsEditor', () => {
  it('does not ask to switch detachments while no site matches (the tick is not shown)', async () => {
    load.mockResolvedValue(loaded())
    save.mockResolvedValue({ ok: true, version: 2, followed: 0 })
    type(await open(), '5')
    expect(screen.queryByRole('checkbox')).toBeNull()
    clickSave()
    await waitFor(() => expect(success).toHaveBeenCalledWith('Saved.'))
    expect(save.mock.calls[0][0]).toMatchObject({ follow: false })
  })

  it('keeps what was typed when Retry re-reads after a save', async () => {
    const site = { id: 'd1', name: 'Demo Site', client_id: 'c1', ...toRequirementValues({ ojt_days: 7 }) }
    load.mockResolvedValueOnce(loaded()).mockResolvedValueOnce({ error: "Couldn't load" }).mockResolvedValueOnce(loaded([site]))
    save.mockResolvedValue({ ok: true, version: 2, followed: 0 })
    type(await open(), '5')
    clickSave()
    const retry = await screen.findByRole('button', { name: 'Retry' })
    type(field('Height (SG)'), 'Tall enough')
    fireEvent.click(retry)
    // The new facts show, so the retry has landed.
    await screen.findByRole('button', { name: 'Use 7 days (1) from in the app' })
    expect(field('Height (SG)').value).toBe('Tall enough')
    expect(field('OJT days').value).toBe('5')
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('Retry after a failed conflict Reload reloads the form, so the next save sends the new version', async () => {
    const theirs = { ...loaded(), version: 2, values: toRequirementValues({ ojt_days: 9 }) }
    load.mockResolvedValue(theirs).mockResolvedValueOnce(loaded()).mockResolvedValueOnce({ error: "Couldn't load" })
    save.mockResolvedValueOnce({ error: 'Changed since you opened them. Reload.', conflict: true })
      .mockResolvedValue({ ok: true, version: 3, followed: 0 })
    type(await open(), '5')
    clickSave()
    fireEvent.click(await screen.findByRole('button', { name: 'Reload' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(field('OJT days').value).toBe('9'))
    expect(screen.queryByRole('alert')).toBeNull()
    type(field('OJT days'), '8')
    clickSave()
    await waitFor(() => expect(success).toHaveBeenCalled())
    expect(save.mock.calls[1][0]).toMatchObject({ expectedVersion: 2 })
  })

  it('sends a half-typed number as typed, never as blank (blank clears the stored value)', async () => {
    load.mockResolvedValue(loaded())
    save.mockResolvedValue({ error: 'OJT days must be a whole number from 0 to 60.' })
    type(await open(), '1e')
    clickSave()
    expect(await screen.findByText('OJT days must be a whole number from 0 to 60.')).toBeInTheDocument()
    expect(save.mock.calls[0][0].values.ojt_days).toBe('1e')
  })
})
