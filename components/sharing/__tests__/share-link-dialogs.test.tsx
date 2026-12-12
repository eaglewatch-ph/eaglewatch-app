import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'
import { stubPing, resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'

const h = vi.hoisted(() => ({
  refresh: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), dismiss: vi.fn() },
  ci: { getActive: vi.fn(), generate: vi.fn(), revoke: vi.fn(), email: vi.fn(), extend: vi.fn() },
  uir: { getActive: vi.fn(), generate: vi.fn(), revoke: vi.fn(), email: vi.fn(), extend: vi.fn() },
  insp: { getActive: vi.fn(), generate: vi.fn(), revoke: vi.fn(), email: vi.fn(), extend: vi.fn() },
}))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: h.refresh, push: vi.fn() }) }))
vi.mock('sonner', () => ({ toast: h.toast }))
vi.mock('@/lib/datetime/today-context', () => ({ useToday: () => '2026-10-06' }))
vi.mock('@/app/dashboard/reports/securityassistant/critical-incident/share-actions', () => ({
  getActiveCiShareLink: h.ci.getActive, generateCiShareLink: h.ci.generate, revokeCiShareLink: h.ci.revoke,
  emailCiShareLink: h.ci.email, extendCiShareLink: h.ci.extend,
}))
vi.mock('@/app/dashboard/reports/securityassistant/uir/share-actions', () => ({
  getActiveUirShareLink: h.uir.getActive, generateUirShareLink: h.uir.generate, revokeUirShareLink: h.uir.revoke,
  emailUirShareLink: h.uir.email, extendUirShareLink: h.uir.extend,
}))
vi.mock('@/app/dashboard/reports/securityassistant/inspection/share-actions', () => ({
  getActiveInspectionShareLink: h.insp.getActive, generateInspectionShareLink: h.insp.generate,
  revokeInspectionShareLink: h.insp.revoke, emailInspectionShareLink: h.insp.email,
  extendInspectionShareLink: h.insp.extend,
}))

import { ACTIVE_LOOKUP_FAILED } from '@/lib/sharing/share-token'
import { CiShareLinkDialog } from '@/app/dashboard/reports/securityassistant/critical-incident/CiShareLinkDialog'
import { UirShareLinkDialog } from '@/app/dashboard/reports/securityassistant/uir/UirShareLinkDialog'
import { InspectionShareLinkDialog } from '@/app/dashboard/reports/securityassistant/inspection/InspectionShareLinkDialog'

const LINK = { token: 't1', url: 'https://ewi/ci/share/t1', expires_at: '2026-10-20T15:59:59.999Z', last_seen_at: null }

const DIALOGS = [
  { name: 'CI', m: h.ci, ui: (open = true, id = 'c1') => <CiShareLinkDialog ciId={id} open={open} onOpenChange={() => {}} /> },
  { name: 'UIR', m: h.uir, ui: (open = true, id = 'u1') => <UirShareLinkDialog uirId={id} canEdit open={open} onOpenChange={() => {}} /> },
  { name: 'Inspection', m: h.insp, ui: (open = true, id = 'i1') => <InspectionShareLinkDialog kind="sp" inspectionId={id} open={open} onOpenChange={() => {}} /> },
]

beforeEach(() => { vi.clearAllMocks(); stubPing() }) // the dialogs refresh through useSafeRefresh: the server answers its probe
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

describe.each(DIALOGS)('$name share dialog', ({ m, ui }) => {
  it('loading: status region says Checking…, no mutation buttons', async () => {
    m.getActive.mockReturnValue(new Promise(() => {}))
    render(ui())
    expect(screen.getByRole('status')).toHaveTextContent('Checking for an existing link…')
    expect(screen.queryByRole('button', { name: /create share link/i })).toBeNull()
    expect(screen.queryByRole('button', { name: /regenerate/i })).toBeNull()
  })

  it('error: message + Retry (labelled); Retry reloads, focus stays inside on the status region', async () => {
    m.getActive.mockResolvedValueOnce({ ok: false, error: ACTIVE_LOOKUP_FAILED })
      .mockResolvedValueOnce({ ok: true, data: LINK })
    render(ui())
    const retry = await screen.findByRole('button', { name: 'Retry checking for an existing link' })
    expect(screen.getByRole('status')).toHaveTextContent(ACTIVE_LOOKUP_FAILED)
    expect(screen.queryByRole('button', { name: /create share link/i })).toBeNull()
    // Retry reads as part of the red error line, not a primary-coloured link.
    expect(retry.className).toContain('text-red-700')
    expect(retry.className).not.toContain('text-primary')
    const region = screen.getByRole('status')
    fireEvent.click(retry)
    expect(document.activeElement).toBe(region)
    await screen.findByRole('button', { name: /copy link/i })
    // Focus must SURVIVE the lookup settling: the region stays mounted AND
    // rendered (never display:none — Fable B2), so focus does not fall to <body>.
    expect(document.activeElement).toBe(region)
    expect(region.className).not.toMatch(/(^|\s)(hidden|empty:hidden)(\s|$)/)
    expect(m.getActive).toHaveBeenCalledTimes(2)
  })

  it('the status region stays mounted across loading → present (same node)', async () => {
    const d = { resolve: (_: unknown) => {} }
    m.getActive.mockReturnValue(new Promise((r) => { d.resolve = r }))
    render(ui())
    const region = screen.getByRole('status')
    d.resolve({ ok: true, data: LINK })
    await screen.findByRole('button', { name: /copy link/i })
    expect(screen.getByRole('status')).toBe(region)
    expect(region).toBeEmptyDOMElement()
  })

  it('Create minted → success toast', async () => {
    m.getActive.mockResolvedValue({ ok: true, data: null })
    m.generate.mockResolvedValue({ ok: true, data: { ...LINK, minted: true } })
    render(ui())
    fireEvent.click(await screen.findByRole('button', { name: /create share link/i }))
    await waitFor(() => expect(h.toast.success).toHaveBeenCalledWith('Share link created'))
    // Options are the LAST arg: Inspection's action is (kind, id, opts).
    expect(m.generate.mock.calls[0].at(-1)).toMatchObject({ replacing: null })
  })

  it('Create reused (someone else made one) → info toast, shows it', async () => {
    m.getActive.mockResolvedValue({ ok: true, data: null })
    m.generate.mockResolvedValue({ ok: true, data: { ...LINK, minted: false } })
    render(ui())
    fireEvent.click(await screen.findByRole('button', { name: /create share link/i }))
    await waitFor(() => expect(h.toast.info).toHaveBeenCalledWith('A link already exists — showing it.'))
    expect(await screen.findByDisplayValue(LINK.url)).toBeTruthy()
  })

  it('Regenerate minted → success; passes the current token as `replacing`', async () => {
    m.getActive.mockResolvedValue({ ok: true, data: LINK })
    m.generate.mockResolvedValue({ ok: true, data: { ...LINK, token: 't2', url: 'https://ewi/x/t2', minted: true } })
    render(ui())
    fireEvent.click(await screen.findByRole('button', { name: /regenerate/i }))
    await waitFor(() => expect(h.toast.success).toHaveBeenCalledWith('Share link created'))
    expect(m.generate.mock.calls[0].at(-1)).toMatchObject({ replacing: 't1' })
  })

  it('Regenerate lost the race → info toast', async () => {
    m.getActive.mockResolvedValue({ ok: true, data: LINK })
    m.generate.mockResolvedValue({ ok: true, data: { ...LINK, token: 't9', minted: false } })
    render(ui())
    fireEvent.click(await screen.findByRole('button', { name: /regenerate/i }))
    await waitFor(() => expect(h.toast.info).toHaveBeenCalledWith('Someone else just regenerated this link — showing the current one.'))
  })

  it('Extend, same token → setLink + success, new expiry shown, no page refresh', async () => {
    m.getActive.mockResolvedValue({ ok: true, data: LINK })
    m.extend.mockResolvedValue({ ok: true, data: { token: 't1', expires_at: '2026-11-01T15:59:59.999Z' } })
    render(ui())
    fireEvent.change(await screen.findByLabelText(/extend expiry/i), { target: { value: '2026-11-01' } })
    fireEvent.click(screen.getByRole('button', { name: /^extend$/i }))
    await waitFor(() => expect(h.toast.success).toHaveBeenCalledWith('Expiry extended'))
    // 2026-11-01T15:59:59.999Z = 2026-11-01 23:59:59 PHT → en-PH medium "Nov 1, 2026" (was "Oct 20, 2026").
    expect(await screen.findByText(/Expires Nov 1, 2026/)).toBeTruthy()
    expect(h.refresh).not.toHaveBeenCalled()
    expect(m.getActive).toHaveBeenCalledTimes(1)
  })

  it('Extend, token rotated meanwhile → re-lookup + info toast, NO router.refresh (#7)', async () => {
    m.getActive.mockResolvedValueOnce({ ok: true, data: LINK })
      .mockResolvedValueOnce({ ok: true, data: { ...LINK, token: 't2', url: 'https://ewi/x/t2' } })
    m.extend.mockResolvedValue({ ok: true, data: { token: 't2', expires_at: '2026-11-01T15:59:59.999Z' } })
    render(ui())
    fireEvent.change(await screen.findByLabelText(/extend expiry/i), { target: { value: '2026-11-01' } })
    fireEvent.click(screen.getByRole('button', { name: /^extend$/i }))
    await waitFor(() => expect(h.toast.info).toHaveBeenCalledWith('This link was changed by someone else — showing the current one.'))
    expect(await screen.findByDisplayValue('https://ewi/x/t2')).toBeTruthy()
    expect(m.getActive).toHaveBeenCalledTimes(2)
    expect(h.refresh).not.toHaveBeenCalled()
  })

  it('buttons are disabled while a mutation is pending', async () => {
    m.getActive.mockResolvedValue({ ok: true, data: LINK })
    m.generate.mockReturnValue(new Promise(() => {}))
    render(ui())
    fireEvent.click(await screen.findByRole('button', { name: /regenerate/i }))
    await waitFor(() => expect(screen.getByRole('button', { name: /revoke/i })).toBeDisabled())
    expect(screen.getByRole('button', { name: /regenerate/i })).toBeDisabled()
  })

  it('report changes WHILE open: the form fields reset (reset effect keyed on the resource)', async () => {
    // Guards the reset effect's dependency: keyed on [open] alone, a typed email would survive an id change.
    m.getActive.mockResolvedValue({ ok: true, data: LINK })
    const { rerender } = render(ui(true, 'r1'))
    fireEvent.change(await screen.findByLabelText(/email this link/i), { target: { value: 'a@b.ph' } })
    rerender(ui(true, 'r2'))
    await screen.findByRole('button', { name: /copy link/i })
    expect((screen.getByLabelText(/email this link/i) as HTMLInputElement).value).toBe('')
  })

  it('report changes WHILE open: the create-form fields (days, custom date) reset too', async () => {
    m.getActive.mockResolvedValue({ ok: true, data: null })
    const { rerender } = render(ui(true, 'r1'))
    await screen.findByRole('button', { name: /create share link/i })
    const days = () => screen.getByRole('combobox') as HTMLSelectElement
    const defaultDays = days().value
    const other = Array.from(days().options).map((o) => o.value).find((v) => v !== defaultDays)!
    fireEvent.change(days(), { target: { value: other } })
    expect(days().value).toBe(other)
    fireEvent.click(screen.getByLabelText('Custom date'))
    fireEvent.change(screen.getByLabelText(/expires on/i), { target: { value: '2026-12-01' } })
    rerender(ui(true, 'r2'))
    await screen.findByRole('button', { name: /create share link/i })
    expect(days().value).toBe(defaultDays)
    fireEvent.click(screen.getByLabelText('Custom date'))
    expect((screen.getByLabelText(/expires on/i) as HTMLInputElement).value).toBe('')
  })

  it('reopen on another resource: never shows the old link (no stale frame — hook test pins the frame)', async () => {
    m.getActive.mockResolvedValueOnce({ ok: true, data: LINK }).mockReturnValueOnce(new Promise(() => {}))
    const { rerender } = render(ui(true, 'r1'))
    await screen.findByDisplayValue(LINK.url)
    rerender(ui(false, 'r1'))
    rerender(ui(true, 'r2'))
    expect(screen.getByRole('status')).toHaveTextContent('Checking for an existing link…')
    expect(screen.queryByDisplayValue(LINK.url)).toBeNull()
  })

  it('error toast on a failed mutation', async () => {
    m.getActive.mockResolvedValue({ ok: true, data: LINK })
    m.revoke.mockResolvedValue({ ok: false, error: 'nope' })
    render(ui())
    fireEvent.click(await screen.findByRole('button', { name: /revoke/i }))
    await waitFor(() => expect(h.toast.error).toHaveBeenCalledWith('nope'))
  })
})

describe('UIR read-only (canEdit=false)', () => {
  it('hides Regenerate, Revoke, Extend and Email; Copy stays', async () => {
    h.uir.getActive.mockResolvedValue({ ok: true, data: LINK })
    render(<UirShareLinkDialog uirId="u1" canEdit={false} open onOpenChange={() => {}} />)
    await screen.findByRole('button', { name: /copy link/i })
    for (const n of [/regenerate/i, /revoke/i, /^extend$/i, /^send$/i]) expect(screen.queryByRole('button', { name: n })).toBeNull()
  })
})
