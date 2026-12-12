import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, act, cleanup, waitFor } from '@testing-library/react'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { stubPing, settleProbes, resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'

const editIasIncident = vi.hoisted(() => vi.fn())
const fetchFilingCheck = vi.hoisted(() => vi.fn())
const fetchFilingKinds = vi.hoisted(() => vi.fn())
const isOnline = vi.hoisted(() => vi.fn(() => true))
const refresh = vi.hoisted(() => vi.fn())
vi.mock('@/lib/ias/correction-actions', () => ({ editIasIncident }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }))
vi.mock('@/components/reports/ai-grammar/filing-fetch', () => ({ fetchFilingCheck, fetchFilingKinds, cachedFilingKindOff: () => false }))   // no cached Off: every attempt reads the (mocked) kinds
vi.mock('@/lib/offline/use-online-status', () => ({ isOnline }))
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)

import { EditIasForm, type EditableIas } from '../EditIasForm'

const K1 = '11111111-1111-4111-8111-111111111111'
const IAS: EditableIas = { id: '44444444-4444-4444-8444-444444444444', blotter_case_no: 'B-1', deviation: 'AWOL', incident_who: 'guard Reyes', incident_what: 'iniwan ang post', incident_where: 'lobby', incident_when: '2026-10-01T02:00:00Z', incident_why: null, time_observed: null }
const flush = () => act(async () => { for (let i = 0; i < 6; i++) await Promise.resolve() })
const fill = (label: RegExp, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } })
const saveChanges = () => fireEvent.click(screen.getByRole('button', { name: /save changes/i }))

let ping: ReturnType<typeof stubPing>
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })
beforeEach(() => {
  vi.clearAllMocks()
  ping = stubPing()
  isOnline.mockReturnValue(true)
  fetchFilingKinds.mockResolvedValue(new Set(['ias']))
  editIasIncident.mockResolvedValue({ ok: true })
})

describe('EditIasForm — filing step', () => {
  // MUTATION: delete the `if (!reason.trim())` guard in submit() -> red (the check and the save both run).
  it('the reason is checked first: no reason ⇒ no check, no save', async () => {
    render(<EditIasForm ias={IAS} onClose={vi.fn()} />)
    fill(/^what/i, 'iniwan ang post ng walang paalam')   // changed narrative, so a check WOULD be due
    saveChanges(); await flush()
    expect(fetchFilingCheck).not.toHaveBeenCalled()
    expect(editIasIncident).not.toHaveBeenCalled()
    expect(screen.getByRole('alert').textContent).toBe('A reason is required.')
  })

  // MUTATION: drop `baseline: ias[field…]` from the segment entries in EditIasForm -> red (all five fields go out).
  it('sends only the narrative that changed (dates and unchanged text are never sent)', async () => {
    fetchFilingCheck.mockResolvedValue({ status: 'ready', items: [] })
    render(<EditIasForm ias={IAS} onClose={vi.fn()} />)
    fill(/^what/i, 'iniwan ang post ng walang paalam'); fill(/reason for edit/i, 'typo')
    saveChanges(); await flush()
    const sent = fetchFilingCheck.mock.calls[0][0]
    expect(sent).toMatchObject({ kind: 'ias', surface: 'ias-edit', context: { iasId: IAS.id } })
    expect(sent.segments).toEqual([{ field: 'incident_what', text: 'iniwan ang post ng walang paalam' }])
  })

  // MUTATION: drop `...finalTextByKey(grammar)` from finalFields -> red (the typed text is saved).
  it('Use ⇒ editIasIncident gets the suggestion in `fields` and the grammar parameter; the dialog closes', async () => {
    fetchFilingCheck.mockResolvedValue({ status: 'ready', items: [{ checkId: K1, field: 'incident_what', original: 'iniwan ang post ng walang paalam', suggested: 'He left the post without notice.', categories: ['taglish_translation'], drift: [] }] })
    const onClose = vi.fn()
    render(<EditIasForm ias={IAS} onClose={onClose} />)
    fill(/^what/i, 'iniwan ang post ng walang paalam'); fill(/reason for edit/i, 'typo')
    saveChanges(); await flush()
    fireEvent.click(screen.getByRole('button', { name: /use suggestion/i }))
    fireEvent.click(screen.getByRole('button', { name: /^continue$/i })); await flush()
    const [input, grammar] = editIasIncident.mock.calls[0]
    expect(input.fields.incident_what).toBe('He left the post without notice.')
    expect(input.fields.incident_who).toBe('guard Reyes')      // untouched fields still ride along
    expect(input.reason).toBe('typo')
    expect(input).not.toHaveProperty('token')
    expect(grammar).toEqual({ token: expect.any(String), decisions: [{ checkId: K1, finalText: 'He left the post without notice.' }] })
    expect(onClose).toHaveBeenCalled()
  })

  // MUTATION: drop `setSubmitting(false)` from the `cancelled` branch -> red (Save stays disabled).
  it('Back returns to the fields with the typed text; nothing is saved', async () => {
    fetchFilingCheck.mockResolvedValue({ status: 'ready', items: [{ checkId: K1, field: 'incident_what', original: 'iniwan ang post ng walang paalam', suggested: 'He left.', categories: ['clarity'], drift: [] }] })
    render(<EditIasForm ias={IAS} onClose={vi.fn()} />)
    fill(/^what/i, 'iniwan ang post ng walang paalam'); fill(/reason for edit/i, 'typo')
    saveChanges(); await flush()
    fireEvent.click(screen.getByRole('button', { name: /back to my report/i })); await flush()
    expect(editIasIncident).not.toHaveBeenCalled()
    expect((screen.getByLabelText(/^what/i) as HTMLTextAreaElement).value).toBe('iniwan ang post ng walang paalam')
    expect((screen.getByRole('button', { name: /save changes/i }) as HTMLButtonElement).disabled).toBe(false)
  })

  // MUTATION: always pass a second argument (`editIasIncident(input, undefined)`) -> red.
  it('an auto-skip saves with the original single argument', async () => {
    isOnline.mockReturnValue(false)
    render(<EditIasForm ias={IAS} onClose={vi.fn()} />)
    fill(/^what/i, 'iniwan ang post ng walang paalam'); fill(/reason for edit/i, 'typo')
    saveChanges(); await flush()
    expect(editIasIncident.mock.calls[0]).toHaveLength(1)
  })

  // MUTATION: send `vals.incident_what` instead of `vals.incident_what || null` -> red ('' instead of null).
  it('a blanked field still goes out as null (value || null), and is never checked', async () => {
    fetchFilingCheck.mockResolvedValue({ status: 'ready', items: [] })
    render(<EditIasForm ias={IAS} onClose={vi.fn()} />)
    fill(/^what/i, ''); fill(/reason for edit/i, 'typo')
    saveChanges(); await flush()
    expect(fetchFilingCheck).not.toHaveBeenCalled()
    expect(editIasIncident.mock.calls[0][0].fields.incident_what).toBeNull()
  })

  // MUTATION: drop `disabled={submitting}` from the EditIasForm textareas → the narrative stays editable while the kinds read is pending.
  it('every input is locked from Save through the kinds read and the save (text typed then would be dropped)', async () => {
    let answer!: (v: Set<string>) => void
    render(<EditIasForm ias={IAS} onClose={vi.fn()} />)
    await flush()                                                           // the mount warm-up read has answered
    fetchFilingKinds.mockReturnValueOnce(new Promise<Set<string>>((r) => { answer = r }))
    fill(/^what/i, 'iniwan ang post ng walang paalam'); fill(/reason for edit/i, 'typo')
    saveChanges(); await flush()
    for (const l of [/^deviation/i, /^who/i, /^what/i, /^where/i, /^why/i, /reason for edit/i]) expect(screen.getByLabelText(l)).toBeDisabled()
    expect(editIasIncident).not.toHaveBeenCalled()
    await act(async () => { answer(new Set()) })
    await flush()
    expect(editIasIncident).toHaveBeenCalledTimes(1)
  })

  const REJECTED = 'Save failed — check your connection and try again. It may already be saved.'
  const rejectSave = async () => {
    editIasIncident.mockRejectedValueOnce(new Error('Failed to find Server Action "abc123"'))
    const onClose = vi.fn()
    render(<EditIasForm ias={IAS} onClose={onClose} />)
    await flush()
    fill(/^what/i, 'iniwan ang post ng walang paalam'); fill(/reason for edit/i, 'typo')
    saveChanges(); await flush()
    return onClose
  }

  it('a rejected save shows the fixed sentence (never the error text), keeps the dialog open and repaints once the probe passes', async () => {
    fetchFilingCheck.mockResolvedValue({ status: 'ready', items: [] })
    const onClose = await rejectSave()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(screen.getByRole('alert').textContent).toBe(REJECTED)
    expect(onClose).not.toHaveBeenCalled()
    expect((screen.getByLabelText(/^what/i) as HTMLTextAreaElement).value).toBe('iniwan ang post ng walang paalam')
    await waitFor(() => expect((screen.getByRole('button', { name: /save changes/i }) as HTMLButtonElement).disabled).toBe(false))
  })

  it('a rejected save with the server unreachable: fixed sentence stays, connection toast shown, NO refresh, form unlocks with the text kept', async () => {
    fetchFilingCheck.mockResolvedValue({ status: 'ready', items: [] })
    ping.setReachable(false)
    const onClose = await rejectSave()
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('your changes are still here'), expect.anything())
    expect(screen.getByRole('alert').textContent).toBe(REJECTED)
    expect(onClose).not.toHaveBeenCalled()
    expect((screen.getByLabelText(/^what/i) as HTMLTextAreaElement).value).toBe('iniwan ang post ng walang paalam')
    await waitFor(() => expect((screen.getByRole('button', { name: /save changes/i }) as HTMLButtonElement).disabled).toBe(false))
  })
})
