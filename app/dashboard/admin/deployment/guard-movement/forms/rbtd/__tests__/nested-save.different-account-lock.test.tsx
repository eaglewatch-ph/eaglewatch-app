// The IAS sheet and the 3rd-day update modal save straight to the server (not through the form's Submit). While another
// account is signed in under a kept quick-file panel (QuickFileToggleContext.submitLocked) they must not write: the action
// would run on that account's cookie.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'

const saveIasRecord = vi.hoisted(() => vi.fn())
const getIasRecord = vi.hoisted(() => vi.fn())
const filingFetch = vi.hoisted(() => ({ fetchFilingCheck: vi.fn(), fetchFilingKinds: vi.fn() }))
const thirdDay = vi.hoisted(() => ({ fetchThirdDayUpdates: vi.fn(), fileThirdDayUpdate: vi.fn(), deleteThirdDayUpdate: vi.fn() }))
vi.mock('../../../actions-ias', () => ({ saveIasRecord, getIasRecord }))
vi.mock('../decision-support-actions', () => thirdDay)
vi.mock('@/components/reports/ai-grammar/filing-fetch', () => ({ ...filingFetch, cachedFilingKindOff: () => false }))
vi.mock('@/lib/offline/use-online-status', () => ({ isOnline: () => true }))
vi.mock('@/components/reports/EagerUploader', () => ({ default: () => null }))
vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({ auth: { getUser: async () => ({ data: { user: { id: 'u2' } } }) } }),
}))

import IasFormSheet from '../IasFormSheet'
import ThirdDayUpdateModal from '../ThirdDayUpdateModal'
import { QuickFileToggleContext } from '../../shared/quick-file-toggle-context'

const GUARD = '33333333-3333-4333-8333-333333333333'
const flush = () => act(async () => { for (let i = 0; i < 8; i++) await Promise.resolve() })
const inQuickFile = (submitLocked: boolean, children: ReactNode) => (
  <QuickFileToggleContext.Provider value={{ node: null, panelProps: { id: 'p' }, submitLocked }}>{children}</QuickFileToggleContext.Provider>
)

beforeEach(() => {
  vi.clearAllMocks()
  filingFetch.fetchFilingKinds.mockResolvedValue(new Set())
  saveIasRecord.mockResolvedValue({ ok: true, id: 'ias-1' })
  getIasRecord.mockResolvedValue(null)
  thirdDay.fetchThirdDayUpdates.mockResolvedValue([{
    id: 'r1', report_date: '2026-10-01', condition_update: 'ok', contacted_by: 'x', filed_during_rbtd_review: false,
    created_at: '2026-10-01T00:00:00Z', submitted_by: 'u2', attachment_url: null,
  }])
  thirdDay.fileThirdDayUpdate.mockResolvedValue({ ok: true })
  thirdDay.deleteThirdDayUpdate.mockResolvedValue({ ok: true })
})
afterEach(cleanup)

describe('IasFormSheet under submitLocked', () => {
  const sheet = (locked: boolean) => render(inQuickFile(locked,
    <IasFormSheet open onOpenChange={vi.fn()} guardId={GUARD} activeLeaveMovementId={null} detachmentId={null} existingIasId={null}
      onSaved={vi.fn()} canEditSectionC={false} />))
  const save = () => screen.getByRole('button', { name: /save ias/i }) as HTMLButtonElement

  it('Save is disabled and never reaches saveIasRecord', async () => {
    sheet(true)
    fireEvent.change(screen.getByPlaceholderText('What'), { target: { value: 'left the post' } })
    fireEvent.click(screen.getByRole('checkbox', { name: /detachment commander/i }))
    expect(save().disabled).toBe(true)
    expect(save().getAttribute('aria-disabled')).toBe('true')
    fireEvent.click(save())
    await flush()
    expect(saveIasRecord).not.toHaveBeenCalled()
  })

  it('unlocked: the same steps save', async () => {
    sheet(false)
    fireEvent.change(screen.getByPlaceholderText('What'), { target: { value: 'left the post' } })
    fireEvent.click(screen.getByRole('checkbox', { name: /detachment commander/i }))
    expect(save().disabled).toBe(false)
    fireEvent.click(save())
    await waitFor(() => expect(saveIasRecord).toHaveBeenCalledTimes(1))
  })
})

// The lock can land AFTER Save was pressed: filing.begin() waits on the wording check and then on the writer's decision, so the
// continuation must not save on whatever account is signed in by then.
describe('IasFormSheet: the lock turns on while the wording review is pending', () => {
  const K1 = '11111111-1111-4111-8111-111111111111'
  const READY = { status: 'ready', items: [{ checkId: K1, field: 'incident_what', original: 'left the post', suggested: 'The guard left the post.', categories: ['grammar'], drift: [] }] }
  const ui = (locked: boolean) => inQuickFile(locked,
    <IasFormSheet open onOpenChange={vi.fn()} guardId={GUARD} activeLeaveMovementId={null} detachmentId={null} existingIasId={null}
      onSaved={vi.fn()} canEditSectionC={false} />)
  const save = () => screen.getByRole('button', { name: /save ias/i }) as HTMLButtonElement
  const startSave = async () => {
    fireEvent.change(screen.getByPlaceholderText('What'), { target: { value: 'left the post' } })
    fireEvent.click(screen.getByRole('checkbox', { name: /detachment commander/i }))
    fireEvent.click(save())
    await flush()
  }
  beforeEach(() => {
    filingFetch.fetchFilingKinds.mockResolvedValue(new Set(['ias']))
    filingFetch.fetchFilingCheck.mockResolvedValue(READY)
  })

  it('the review closes, nothing is saved, and Save works again once the lock lifts', async () => {
    const view = render(ui(false))
    await startSave()
    expect(screen.getByRole('button', { name: /use suggestion/i })).toBeTruthy()   // the review is open
    view.rerender(ui(true))
    await flush()
    expect(screen.queryByRole('button', { name: /use suggestion/i })).toBeNull()   // ...and the lock closed it
    expect(saveIasRecord).not.toHaveBeenCalled()
    view.rerender(ui(false))
    await flush()
    expect(save().disabled).toBe(false)   // `saving` was released
    fireEvent.click(save())
    await flush()
    expect(screen.getByRole('button', { name: /use suggestion/i })).toBeTruthy()  // a fresh attempt starts a fresh review
    expect(saveIasRecord).not.toHaveBeenCalled()
  })

  it('the lock turning on while the check is still running also ends the attempt without a save', async () => {
    filingFetch.fetchFilingCheck.mockReturnValue(new Promise(() => {}))   // the check never answers
    const view = render(ui(false))
    await startSave()
    view.rerender(ui(true))
    await flush()
    view.rerender(ui(false))
    await flush()
    expect(save().disabled).toBe(false)
    expect(saveIasRecord).not.toHaveBeenCalled()
  })
})

describe('ThirdDayUpdateModal under submitLocked', () => {
  const modal = (locked: boolean) => render(inQuickFile(locked,
    <ThirdDayUpdateModal open onOpenChange={vi.fn()} parentMovementId="m1" guardId={GUARD} leaveType="sick" canAdd userId="u1" />))
  const fillAndSave = async () => {
    fireEvent.click(screen.getByRole('button', { name: '+ Add 3rd-Day Update Now' }))
    const date = document.querySelector('input[type="date"]') as HTMLInputElement
    fireEvent.change(date, { target: { value: '2026-10-02' } })
    return screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement
  }

  it('locked: Save and Delete are disabled and never reach the actions', async () => {
    modal(true)
    await flush()
    const save = await fillAndSave()
    expect(save.disabled).toBe(true)
    fireEvent.click(save)
    const del = screen.getByTitle('Delete this 3rd-day update (only yours)') as HTMLButtonElement
    expect(del.disabled).toBe(true)
    fireEvent.click(del)
    await flush()
    expect(thirdDay.fileThirdDayUpdate).not.toHaveBeenCalled()
    expect(thirdDay.deleteThirdDayUpdate).not.toHaveBeenCalled()
  })

  it('unlocked: Save and Delete work', async () => {
    modal(false)
    await flush()
    const save = await fillAndSave()
    expect(save.disabled).toBe(false)
    fireEvent.click(save)
    await waitFor(() => expect(thirdDay.fileThirdDayUpdate).toHaveBeenCalledTimes(1))
    fireEvent.click(screen.getByTitle('Delete this 3rd-day update (only yours)'))
    await waitFor(() => expect(thirdDay.deleteThirdDayUpdate).toHaveBeenCalledWith('r1'))
  })
})
