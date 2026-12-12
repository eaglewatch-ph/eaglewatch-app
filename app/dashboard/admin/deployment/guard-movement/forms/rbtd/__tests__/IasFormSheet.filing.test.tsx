import { describe, it, expect, vi, beforeEach } from 'vitest'
import { useState } from 'react'
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react'

const saveIasRecord = vi.hoisted(() => vi.fn())
const getIasRecord = vi.hoisted(() => vi.fn())
const fetchFilingCheck = vi.hoisted(() => vi.fn())
const fetchFilingKinds = vi.hoisted(() => vi.fn())
const isOnline = vi.hoisted(() => vi.fn(() => true))
vi.mock('../../../actions-ias', () => ({ saveIasRecord, getIasRecord }))
vi.mock('@/components/reports/ai-grammar/filing-fetch', () => ({ fetchFilingCheck, fetchFilingKinds, cachedFilingKindOff: () => false }))   // no cached Off: every attempt reads the (mocked) kinds
vi.mock('@/lib/offline/use-online-status', () => ({ isOnline }))

import IasFormSheet from '../IasFormSheet'

const K1 = '11111111-1111-4111-8111-111111111111'
const GUARD = '33333333-3333-4333-8333-333333333333'
const flush = () => act(async () => { for (let i = 0; i < 6; i++) await Promise.resolve() })
const READY = (original: string) => ({ status: 'ready', items: [{ checkId: K1, field: 'incident_what', original, suggested: 'The guard left the post.', categories: ['grammar'], drift: [] }] })

function renderSheet(over: Record<string, unknown> = {}) {
  const props = { open: true, onOpenChange: vi.fn(), guardId: GUARD, activeLeaveMovementId: null, detachmentId: null, existingIasId: null, onSaved: vi.fn(), canEditSectionC: false, ...over }
  render(<IasFormSheet {...props} />)
  return props
}
const type = (placeholder: string, value: string) => fireEvent.change(screen.getByPlaceholderText(placeholder), { target: { value } })
const field = (placeholder: string) => screen.getByPlaceholderText(placeholder) as HTMLInputElement
const ack = () => fireEvent.click(screen.getByRole('checkbox', { name: /detachment commander/i }))
const saveButton = () => screen.getByRole('button', { name: /save ias/i }) as HTMLButtonElement
const save = () => fireEvent.click(saveButton())
const useAndContinue = async () => {
  fireEvent.click(screen.getByRole('button', { name: /use suggestion/i }))
  fireEvent.click(screen.getByRole('button', { name: /^continue$/i }))
  await flush()
}

beforeEach(() => {
  vi.clearAllMocks()
  isOnline.mockReturnValue(true)
  fetchFilingKinds.mockResolvedValue(new Set(['ias']))
  saveIasRecord.mockResolvedValue({ ok: true, id: 'ias-1' })
  getIasRecord.mockResolvedValue(null)
})

describe('IasFormSheet — filing step', () => {
  // MUTATION: send `context: {}` instead of `{ existingId: existingIasId }` from handleSave -> red.
  it('a NEW record checks every non-empty field of the sheet, in the who/what order', async () => {
    fetchFilingCheck.mockResolvedValue({ status: 'ready', items: [] })
    renderSheet()
    type('Who', 'guard Reyes'); type('What', 'iniwan ang post'); ack(); save(); await flush()
    const sent = fetchFilingCheck.mock.calls[0][0]
    expect(sent).toMatchObject({ kind: 'ias', surface: 'ias-save', context: { existingId: null } })
    expect(sent.segments.map((s: { field: string }) => s.field)).toEqual(['incident_who', 'incident_what'])
  })

  // MUTATION: make IAS_SHEET_FILING_FIELDS keep `deviation` (lib/ai-grammar/filing-normalise.ts: drop the `.filter`) -> red.
  // The sheet has no deviation INPUT, but a record loaded from the database still carries a deviation in the draft,
  // so a mutated field list really would send it (a new record could never prove this: nothing can fill it).
  it('never sends a deviation: the sheet has no deviation input, even when the loaded record carries one', async () => {
    getIasRecord.mockResolvedValue({ id: 'ias-9', guard_id: GUARD, deviation: 'Abandonment of post without notice', incident_who: 'guard Reyes', incident_what: 'iniwan ang post', incident_where: 'lobby', commander_signed_at: '2026-10-01T00:00:00Z' })
    fetchFilingCheck.mockResolvedValue({ status: 'ready', items: [] })
    renderSheet({ existingIasId: 'ias-9' })
    await waitFor(() => expect(field('Who').value).toBe('guard Reyes'))
    type('Where', 'main gate')
    save(); await flush()
    const fields = fetchFilingCheck.mock.calls[0][0].segments.map((s: { field: string }) => s.field)
    expect(fields).toEqual(['incident_where'])
    expect(fields).not.toContain('deviation')
  })

  // MUTATION: drop `...applied` from the save payload -> red (the typed text is saved).
  it('Use ⇒ saveIasRecord gets the suggestion in the draft AND the grammar parameter; the sheet closes', async () => {
    fetchFilingCheck.mockResolvedValue(READY('iniwan ang post'))
    const props = renderSheet()
    type('What', 'iniwan ang post'); ack(); save(); await flush()
    await useAndContinue()
    const [draft, existingId, grammar] = saveIasRecord.mock.calls[0]
    expect(draft.incident_what).toBe('The guard left the post.')
    expect(draft).not.toHaveProperty('token')           // grammar metadata is a SEPARATE trailing parameter, never in the draft
    expect(draft).not.toHaveProperty('decisions')
    expect(existingId).toBeNull()
    expect(grammar).toEqual({ token: expect.any(String), decisions: [{ checkId: K1, finalText: 'The guard left the post.' }] })
    expect(props.onSaved).toHaveBeenCalledWith('ias-1')
    expect(props.onOpenChange).toHaveBeenCalledWith(false)
  })

  // MUTATION: always pass a third argument (`saveIasRecord(payload, existingIasId, undefined)`) -> red.
  it('an auto-skip saves with the ORIGINAL two arguments — no grammar parameter', async () => {
    isOnline.mockReturnValue(false)
    renderSheet()
    type('What', 'iniwan ang post'); ack(); save(); await flush()
    expect(fetchFilingCheck).not.toHaveBeenCalled()
    expect(saveIasRecord.mock.calls[0]).toHaveLength(2)
  })

  // MUTATION: drop `disabled={saveDisabled}` from the Save button -> red.
  it('the commander-acknowledge gate comes first: Save stays disabled, so no check is spent and nothing is saved', async () => {
    fetchFilingCheck.mockResolvedValue(READY('iniwan ang post'))
    renderSheet()
    type('What', 'iniwan ang post')
    expect(saveButton().disabled).toBe(true)
    save(); await flush()
    expect(fetchFilingKinds).toHaveBeenCalled()          // only the free mount warm-up
    expect(fetchFilingCheck).not.toHaveBeenCalled()
    expect(saveIasRecord).not.toHaveBeenCalled()
  })

  // MUTATION: drop the `baseline: loaded[field]` spread from the segment entries -> red (every filled field goes out).
  it('editing an existing record checks ONLY the narrative that changed since it was loaded', async () => {
    getIasRecord.mockResolvedValue({ id: 'ias-9', guard_id: GUARD, incident_who: 'guard Reyes', incident_what: 'iniwan ang post', incident_where: 'lobby', commander_signed_at: '2026-10-01T00:00:00Z' })
    fetchFilingCheck.mockResolvedValue({ status: 'ready', items: [] })
    renderSheet({ existingIasId: 'ias-9' })
    await waitFor(() => expect(field('Who').value).toBe('guard Reyes'))
    type('Where', 'main gate')
    save(); await flush()
    const sent = fetchFilingCheck.mock.calls[0][0]
    expect(sent.context).toEqual({ existingId: 'ias-9' })
    expect(sent.segments).toEqual([{ field: 'incident_where', text: 'main gate' }])
  })

  // MUTATION: drop BOTH cancel paths (the `filing.cancel()` in the Sheet's onOpenChange and the `!open` effect) → the attempt never
  // settles, so the reopened sheet is stuck on "Saving…" (the step itself vanishes either way: the sheet content unmounts).
  it('closing the sheet during the step cancels it: nothing is saved, the step is gone, and the reopened sheet can save again', async () => {
    fetchFilingCheck.mockResolvedValue(READY('iniwan ang post'))
    function Parent() {
      const [open, setOpen] = useState(true)
      return <>
        <button type="button" onClick={() => setOpen(true)}>reopen</button>
        <IasFormSheet open={open} onOpenChange={setOpen} guardId={GUARD} activeLeaveMovementId={null} detachmentId={null} existingIasId={null} onSaved={vi.fn()} canEditSectionC={false} />
      </>
    }
    render(<Parent />)
    type('What', 'iniwan ang post'); ack(); save(); await flush()
    expect(screen.getByRole('region', { name: /review your wording/i })).toBeTruthy()
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })   // Radix closes the sheet → onOpenChange(false) → filing.cancel()
    await flush()
    expect(screen.queryByRole('region', { name: /review your wording/i })).toBeNull()
    expect(saveIasRecord).not.toHaveBeenCalled()
    fireEvent.click(screen.getByText('reopen')); await flush()
    expect(saveButton().disabled).toBe(false)                                // the cancelled attempt released the saving state
  })

  // MUTATION: delete the `useEffect(() => { if (!open) cancelFiling() }, …)` in IasFormSheet -> red.
  it('a sheet closed by its PARENT (not by X / Escape) also cancels the step', async () => {
    fetchFilingCheck.mockResolvedValue(READY('iniwan ang post'))
    const props = { guardId: GUARD, activeLeaveMovementId: null, detachmentId: null, existingIasId: null, onSaved: vi.fn(), canEditSectionC: false, onOpenChange: vi.fn() }
    const { rerender } = render(<IasFormSheet {...props} open />)
    type('What', 'iniwan ang post'); ack(); save(); await flush()
    expect(screen.getByRole('region', { name: /review your wording/i })).toBeTruthy()
    rerender(<IasFormSheet {...props} open={false} />)
    await flush()
    rerender(<IasFormSheet {...props} open />)
    await flush()
    expect(screen.queryByRole('region', { name: /review your wording/i })).toBeNull()
    expect(saveIasRecord).not.toHaveBeenCalled()
  })

  // MUTATION: drop `filing.reset()` after a successful save -> red (the second save reuses the first token).
  it('after a successful save the next Save gets a NEW token (the sheet stays mounted)', async () => {
    fetchFilingCheck.mockResolvedValue(READY('iniwan ang post'))
    renderSheet()
    type('What', 'iniwan ang post'); ack(); save(); await flush()
    await useAndContinue()
    const t1 = fetchFilingCheck.mock.calls[0][0].filingToken
    type('What', 'iniwan ulit ang post'); save(); await flush()
    expect(fetchFilingCheck.mock.calls[1][0].filingToken).not.toBe(t1)
  })

  // MUTATION: drop the `if (grammar) setDraft(…applied)` after a successful save -> red.
  it('the sheet shows the applied text after a save, and a second Save never overwrites it with the stale typed text', async () => {
    fetchFilingCheck.mockResolvedValueOnce(READY('iniwan ang post'))
    renderSheet()
    type('What', 'iniwan ang post'); ack(); save(); await flush()
    await useAndContinue()
    expect(saveIasRecord).toHaveBeenCalledTimes(1)
    expect(field('What').value).toBe('The guard left the post.')            // local state shows the applied wording
    fetchFilingCheck.mockResolvedValue({ status: 'ready', items: [] })
    save(); await flush()                                                    // second Save, nothing typed in between
    expect(saveIasRecord).toHaveBeenCalledTimes(2)
    expect(saveIasRecord.mock.calls[1][0].incident_what).toBe('The guard left the post.')
  })

  // MUTATION: drop `setSaving(false)` from the `cancelled` branch of handleSave -> red (Save stays disabled).
  it('Back returns to the sheet with the typed text; nothing is saved and Save is usable again', async () => {
    fetchFilingCheck.mockResolvedValue(READY('iniwan ang post'))
    renderSheet()
    type('What', 'iniwan ang post'); ack(); save(); await flush()
    fireEvent.click(screen.getByRole('button', { name: /back to my report/i })); await flush()
    expect(saveIasRecord).not.toHaveBeenCalled()
    expect(field('What').value).toBe('iniwan ang post')
    expect(saveButton().disabled).toBe(false)
  })

  // MUTATION: drop `disabled={saving}` from the sheet's <fieldset> → the inputs stay editable while the kinds read is pending.
  it('every input is locked from Save through the kinds read and the save (text typed then would be dropped)', async () => {
    let answer!: (v: Set<string>) => void
    renderSheet()
    await flush()                                                           // the mount warm-up read has answered
    fetchFilingKinds.mockReturnValueOnce(new Promise<Set<string>>((r) => { answer = r }))
    type('What', 'iniwan ang post'); ack()
    expect(field('What')).not.toBeDisabled()
    save(); await flush()
    for (const p of ['Who', 'What', 'Where', 'Why', 'Offense']) expect(field(p)).toBeDisabled()
    expect(screen.getByRole('checkbox', { name: /detachment commander/i })).toBeDisabled()
    expect(saveIasRecord).not.toHaveBeenCalled()
    await act(async () => { answer(new Set()) })                            // Off: the plain save goes out
    await flush()
    expect(saveIasRecord).toHaveBeenCalledTimes(1)
    expect(saveIasRecord.mock.calls[0][0].incident_what).toBe('iniwan ang post')
  })
})
