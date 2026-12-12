// #2609 PR 3a: a refused back-to-duty filing can name the guard's already-open request (admin filers only). The form must show
// an "Open it" link to that record, show none when the refusal carries no id, and never keep an earlier link on a later refusal.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

const { rpc } = vi.hoisted(() => ({ rpc: vi.fn(async (): Promise<{ data: unknown; error: unknown }> => ({ data: null, error: null })) }))
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn(), message: vi.fn() } }))
vi.mock('../rbtd/decision-support-actions', () => ({ fetchSameTypeLeaveCount30d: vi.fn(async () => 0), fetchDutyCountBeforeLeave: vi.fn(async () => 0), fileThirdDayUpdate: vi.fn(), fetchThirdDayUpdates: vi.fn(async () => []), deleteThirdDayUpdate: vi.fn() }))
vi.mock('@/lib/movements/DuplicateMovementWarning', () => ({ default: () => null }))
vi.mock('@/lib/offline/local-session', () => ({ localSessionUser: () => ({ kind: 'user', id: 'u1' }) }))
vi.mock('@/lib/supabase/client', () => {
  const chain: Record<string, unknown> = {}
  for (const m of ['select', 'eq', 'in', 'is', 'order', 'limit', 'gte', 'lte', 'neq', 'not', 'or']) chain[m] = () => chain
  chain.maybeSingle = async () => ({ data: null, error: null })
  chain.then = (resolve: (v: unknown) => unknown) => resolve({ data: [], error: null })
  return { createClient: () => ({ from: () => chain, rpc, auth: { getUser: async () => ({ data: { user: { id: 'u1' } } }) } }) }
})
vi.mock('../shared/ScreeningCriteria', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../shared/ScreeningCriteria')>()),
  useScreeningCriteria: () => ({
    textedSupv: null, textedAt: '', textedPerson: '', calledSupv: null, calledAt: '', calledPerson: '', proofPresented: null,
    textedAttachment: { url: null }, calledAttachment: { url: null }, proofAttachment: { url: null },
    attachmentsPending: false, attachmentsHaveError: false,
  }),
  useThirdDayCount: () => 0,
  default: () => null,
}))

import RequestBackToDutyForm from '../RequestBackToDutyForm'
import { TodayProvider } from '@/lib/datetime/today-context'

const GUARD = { id: 'g1', full_name: 'Test Guard', guard_code: 'G-1', guard_position: 'SG', detachment_id: 'd1' }
type Reply = { ok: boolean; error?: string; openRbtdId?: string }

function renderForm(replies: Reply[]) {
  const onSubmit = vi.fn(async (_fd: FormData) => replies.shift() ?? { ok: true })
  render(
    <TodayProvider today="2026-10-01" nowMs={0}>
      <RequestBackToDutyForm guard={GUARD} detachments={[{ id: 'd1', name: 'D1' }]} audience="admin" onClose={vi.fn()} onSubmit={onSubmit} userId="u1" />
    </TodayProvider>,
  )
  return onSubmit
}
// Submit is off until the leave lookup has answered (R5-B1): wait for it, then click.
const submit = async () => {
  const button = (await screen.findByRole('button', { name: 'Submit RBTD Request' })) as HTMLButtonElement
  await waitFor(() => expect(button.disabled).toBe(false))
  fireEvent.click(button)
}

afterEach(() => { cleanup(); rpc.mockClear() })

describe('RequestBackToDutyForm — refusal naming an open request', () => {
  // Catches the form dropping the id (no way to reach the open request), showing a link with no id, or keeping a stale one.
  it('shows "Open it" for a refusal with an id, no link without, and clears the link on a later refusal without an id', async () => {
    const onSubmit = renderForm([
      { ok: false, error: 'A back-to-duty request for Test Guard is already open.', openRbtdId: 'r-7' },
      { ok: false, error: 'Could not check for an open back-to-duty request. Nothing was filed; try again.' },
    ])
    await submit()
    const link = await screen.findByRole('link', { name: 'Open it' })
    expect(link.getAttribute('href')).toBe('/dashboard/admin/deployment/guard-movement/r-7')
    expect(screen.getByText(/already open/)).toBeTruthy()

    // wait for the button to leave "Saving…" after the first refusal (under TZ=UTC it is still saving here: #2935)
    fireEvent.click(await screen.findByRole("button", { name: "Submit RBTD Request" }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(2))
    await screen.findByText(/Could not check for an open back-to-duty request/)
    expect(screen.queryByRole('link', { name: 'Open it' })).toBeNull()
  })

  it('a refusal with no id never shows the link', async () => {
    renderForm([{ ok: false, error: 'Deployment already has an open back-to-duty request for this guard.' }])
    await submit()
    await screen.findByText(/Deployment already has an open/)
    expect(screen.queryByRole('link', { name: 'Open it' })).toBeNull()
  })
})

describe('RequestBackToDutyForm: the active-leave lookup', () => {
  // Catches a failed lookup read as "no leave" (R3-B3): the filer saw an empty form with no hint that the leave could not be loaded, so the compliance answers
  // the leave carries were silently missing. The lookup is the one DEFINER function the server judges the leave by.
  it('a failed lookup says so, in fixed text, and asks for the leave of this guard only', async () => {
    rpc.mockResolvedValueOnce({ data: null, error: { code: '42501', message: 'secret database text' } })
    renderForm([])
    await screen.findByText(/Couldn't load this guard's leave/)
    expect(screen.queryByText(/secret database text/)).toBeNull()
    expect(rpc).toHaveBeenCalledWith('gm_rbtd_active_leave', { p_guard: 'g1' })
  })

  it('a lookup that finds no leave shows no error', async () => {
    renderForm([])
    await waitFor(() => expect(rpc).toHaveBeenCalled())
    expect(screen.queryByText(/Couldn't load this guard's leave/)).toBeNull()
  })

  // Catches R4-B2: after a failed lookup the screening answers sit at their false defaults; Submit cleared the warning and sent them as the guard's answers.
  it('a failed lookup blocks Submit and the warning stays', async () => {
    rpc.mockResolvedValueOnce({ data: null, error: { code: '57014', message: 'timeout' } })
    const onSubmit = renderForm([])
    await screen.findByText(/Couldn't load this guard's leave/)
    const button = screen.getByRole('button', { name: 'Submit RBTD Request' }) as HTMLButtonElement
    expect(button.disabled).toBe(true)
    fireEvent.click(button)
    expect(onSubmit).not.toHaveBeenCalled()
    expect(screen.getByText(/Couldn't load this guard's leave/)).toBeTruthy()
  })

  it('a successful lookup with no leave allows Submit', async () => {
    const onSubmit = renderForm([{ ok: true }])
    await waitFor(() => expect(rpc).toHaveBeenCalled())
    await submit()
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
  })

  // Catches R5-B1: Submit enabled while the lookup is still pending sent the three screening answers at their false defaults, and the server counted each as a violation.
  it('Submit is blocked while the lookup is still pending, and opens once it answers', async () => {
    let answer: (v: { data: unknown; error: unknown }) => void = () => {}
    rpc.mockReturnValueOnce(new Promise((resolve) => { answer = resolve }))
    const onSubmit = renderForm([{ ok: true }])
    await waitFor(() => expect(rpc).toHaveBeenCalled())
    const button = screen.getByRole('button', { name: 'Submit RBTD Request' }) as HTMLButtonElement
    expect(button.disabled).toBe(true)
    fireEvent.click(button)
    expect(onSubmit).not.toHaveBeenCalled()
    answer({ data: null, error: null })
    await waitFor(() => expect(button.disabled).toBe(false))
  })

  // Catches R5-B2: the lookup hands a supervisor who cannot read the leave row only the three yes/no answers (no names, times or attachments); the form must
  // pre-fill them, or it files texted / called / proof at false and the server counts three violations for a leave that recorded yes.
  it('pre-fills the three answers when only the booleans arrive', async () => {
    rpc.mockResolvedValueOnce({
      data: { id: 'l1', movement_type: 'on_sick_leave', effective_date: '2026-09-20', expected_return: '2026-09-22', detachment_id: 'd0',
              scr_texted_supv: true, scr_called_supv: true, scr_proof_presented: true },
      error: null,
    })
    const onSubmit = renderForm([{ ok: true }])
    await submit()
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    const fd = onSubmit.mock.calls[0][0]
    expect([fd.get('rbtd_texted_supv'), fd.get('rbtd_called_supv'), fd.get('rbtd_proof_presented_bool')]).toEqual(['true', 'true', 'true'])
  })
})
