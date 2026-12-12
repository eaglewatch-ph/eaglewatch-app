// A signed-out supervisor's Beyond 12 report must be neither saved nor queued, and the form must not behave as if it were filed
// (#2034: every thrown NEXT_REDIRECT used to count as "filed"). The action throws a signed-out Error (lib/auth/signed-out.ts); the
// middleware answers a session-less action POST with a text/plain 401, and Next never navigates. This runs the REAL
// submitWithOfflineFallback (only the two actions are mocked) so the whole path, form to wrapper, is covered: the message shows,
// the typed text is still in the field, and the router is untouched. The real-browser half is e2e/offline/signed-out-keeps-form.spec.ts.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

const mocks = vi.hoisted(() => ({ fileBeyond12: vi.fn(), updateBeyond12: vi.fn(), push: vi.fn() }))
vi.mock('@/lib/beyond-12/actions', () => ({
  fileBeyond12: mocks.fileBeyond12, updateBeyond12: mocks.updateBeyond12, searchBeyond12Guards: vi.fn().mockResolvedValue([]),
}))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push, refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('@/lib/offline/use-online-status', () => ({ isOnline: () => true, useOnlineStatus: () => true }))
vi.mock('@/lib/monitoring/use-submit-telemetry', () => ({
  useSubmitTelemetry: () => () => ({ set: vi.fn(), flush: vi.fn() }),
}))

import Beyond12Form from '../Beyond12Form'
import { SIGNED_OUT_MESSAGE } from '@/lib/offline/offline-save-error'
import { SIGNED_OUT_BODY, SIGNED_OUT_DIGEST } from '@/lib/auth/signed-out'

const redirectTo = (url: string) => Object.assign(new Error('NEXT_REDIRECT'), { digest: `NEXT_REDIRECT;replace;${url};307;` })

const GUARD = '22222222-2222-4222-8222-222222222222'
function renderForm() {
  return render(
    <Beyond12Form mode="new" detachmentId="11111111-1111-4111-8111-111111111111" detachmentName="Synthetic Site" userId="u1"
      rosterGuards={[{ id: GUARD, full_name: 'Synthetic Mendoza', guard_code: 'G-001' }]} defaultReportedBy="Synthetic Supervisor" todayPht="2026-11-14" />,
  )
}
// an Initial needs the guard and the date before it is sent or queued (R1-B4)
const pickGuard = () => fireEvent.change(document.getElementById('guard_id') as HTMLSelectElement, { target: { value: GUARD } })
const reason = () => screen.getByLabelText('Reason') as HTMLTextAreaElement

afterEach(() => { cleanup(); vi.clearAllMocks(); localStorage.clear() })

describe('Beyond12Form - signed out', () => {
  // The three shapes a signed-out answer takes at the client: the action's own thrown Error (production: message redacted, digest
  // kept), the middleware's text/plain 401 (the reducer throws Error(body)), and a legacy redirect to /login.
  it.each([
    ['the action throws (digest only, message redacted)', () => Object.assign(new Error('An error occurred in the Server Components render.'), { digest: SIGNED_OUT_DIGEST })],
    ['the middleware answers 401 text/plain', () => new Error(SIGNED_OUT_BODY)],
    ['a legacy redirect to /login', () => redirectTo('/login')],
  ])('%s: shows the signed-out message, keeps the typed report, and does not navigate as if filed', async (_name, makeError) => {
    mocks.fileBeyond12.mockRejectedValue(makeError())
    renderForm()
    pickGuard()
    fireEvent.change(reason(), { target: { value: 'Relief did not arrive' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save as Initial' }))
    expect(await screen.findByText(SIGNED_OUT_MESSAGE)).toBeInTheDocument()
    expect(mocks.push).not.toHaveBeenCalled()
    expect(screen.queryByText(/Saved on this phone/)).toBeNull()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save as Initial' })).toBeEnabled())
    expect(reason().value).toBe('Relief did not arrive')
  })

  it('a redirect to the report (a real save) still navigates', async () => {
    mocks.fileBeyond12.mockRejectedValue(redirectTo('/dashboard/reports/beyond-12-hours/b-1?sent=1'))
    renderForm()
    pickGuard()
    fireEvent.click(screen.getByRole('button', { name: 'Save as Initial' }))
    await waitFor(() => expect(mocks.push).toHaveBeenCalledWith('/dashboard/reports/beyond-12-hours/b-1?sent=1'))
    expect(screen.queryByText(SIGNED_OUT_MESSAGE)).toBeNull()
  })
})
