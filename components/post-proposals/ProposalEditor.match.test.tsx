// components/post-proposals/ProposalEditor.match.test.tsx — Task 6 Part B:
// seeding the admin editor from `?match=idof`. Pattern mirrors clone-ui.test.tsx
// (vi.hoisted actions mock, child components mocked to null where they don't
// matter, `cleanup` afterEach).
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ProposalEditor } from './ProposalEditor'
import { editorActions, type EditorAction } from './editor-state'
import { __resetUrlParamsOptimistic } from '@/lib/use-url-params'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { PING_URL } from '@/lib/ui/safe-refresh'
import { toast } from 'sonner'
import { SIGNED_OUT_BODY, SIGNED_OUT_NOTE } from '@/lib/auth/signed-out'
import { etonPosts, idofLine, livePost } from '@/lib/post-proposals/test-fixtures'
import type { Proposal } from '@/lib/post-proposals/types'

const actions = vi.hoisted(() => ({
  saveProposalDraft: vi.fn(), submitProposal: vi.fn(), withdrawProposal: vi.fn(), reopenFromRejected: vi.fn(),
}))
vi.mock('@/lib/post-proposals/actions', () => actions)

const nav = vi.hoisted(() => ({ searchParams: new URLSearchParams(), refresh: vi.fn() }))
const PATHNAME = '/dashboard/admin/clients/detachments/target/posts'
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: nav.refresh, replace: vi.fn(), push: vi.fn() }),
  useSearchParams: () => nav.searchParams,
  usePathname: () => PATHNAME,
}))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), dismiss: vi.fn() } }))
vi.mock('./ReconciliationCounter', () => ({ ReconciliationCounter: () => null }))
// The rows render nothing; their dispatch is kept so a test can edit a cell.
const grid = vi.hoisted(() => ({ dispatch: null as unknown }))
vi.mock('./ProposalRow', () => ({ ProposalRow: (p: { dispatch: unknown }) => { grid.dispatch = p.dispatch; return null } }))
vi.mock('./ProposalCard', () => ({ ProposalCard: () => null }))
vi.mock('./SeedFromIdofDialog', () => ({ SeedFromIdofDialog: () => null }))
vi.mock('./PasteDialog', () => ({ PasteDialog: () => null }))
vi.mock('./CloneFromDetachmentDialog', () => ({ CloneFromDetachmentDialog: () => null }))
vi.mock('./TemplateMenu', () => ({ TemplateMenu: () => null }))

const BANNER_TEXT = 'Drafted to match the IDOF — review every line before submitting.'
const NO_IDOF_TEXT = 'No permanent IDOF in force for this site — nothing to match against.'
const ALREADY_MATCH_TEXT = 'Posts already match the IDOF — nothing to change.'
const ALREADY_OPEN_TEXT = 'A proposal is already open for this site — review it below instead of drafting a new one.'
const DIRTY_TEXT = 'You have unsaved changes — save or discard them, then use "Draft a proposal to match" again.'
const NO_POSTS_TEXT = 'This site has no posts yet — set up posts before drafting to match the IDOF.'

const dutyWindows = { duty_ds_start: null, duty_ds_end: null, duty_ns_start: null, duty_ns_end: null }
// 76 DS + 58 NS permanent posts, every weekday. Authorized 80 DS / 60 NS
// (deficits of 4 DS and 2 NS, no surplus anywhere) forces draftToMatchIdof
// into 6 brand-new `op:'create'` posts (DS-77..DS-80, NS-59, NS-60) — a
// fixture where a double-seed is directly observable as 12 items instead
// of 6, unlike an in-place `update` whose clientKey collapses in the grid.
const live = etonPosts()
const idofs = [idofLine({ ds: 80, ns: 60 })]
const openProposal = { id: 'draft', status: 'draft', updated_at: 'v1', items: [], idof_entry_id: null } as unknown as Proposal
// One valid change: Submit is off for a request with no items.
const renamed = {
  clientKey: 'row-1', id: 'row-1', op: 'update', post_id: live[0].id, expected_updated_at: 't0', sort_order: 1,
  post_code: live[0].post_code, post_name: 'Renamed Post', shift_filter: 'DS', command_role: null, days_active: live[0].days_active,
  post_type: 'permanent', area_id: live[0].area_id, area_name: live[0].area_name, ds_start: null, ds_end: null, ns_start: null, ns_end: null, note: null,
} as const
const filledDraft = { ...openProposal, items: [renamed] } as unknown as Proposal

function renderEditor(overrides: Partial<React.ComponentProps<typeof ProposalEditor>> = {}) {
  return render(
    <ProposalEditor
      live={live} idofs={idofs} areas={[]} dutyWindows={dutyWindows}
      proposal={null} mode="admin" todayStr="2026-09-16"
      detachmentId="target" detachmentName="Target" latestRejected={null}
      {...overrides}
    />,
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  __resetUrlParamsOptimistic()
  stubPing() // submit repaints through the safe refresh: the server answers its probe
  nav.searchParams = new URLSearchParams()
  actions.saveProposalDraft.mockResolvedValue({ ok: true, data: { proposalId: 'draft', updatedAt: 'v2' } })
  window.history.pushState({}, '', PATHNAME)
})
afterEach(() => {
  cleanup()
  resetSafeRefresh()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

async function saveAndReadItems(): Promise<unknown[]> {
  fireEvent.click(screen.getByRole('button', { name: 'Save draft' }))
  await waitFor(() => expect(actions.saveProposalDraft).toHaveBeenCalled())
  const call = actions.saveProposalDraft.mock.calls[0][0] as { items: unknown[] }
  return call.items
}

describe('ProposalEditor — seed from ?match=idof', () => {
  it('seeds draftToMatchIdof items exactly once, even across a rerender with the same props', async () => {
    nav.searchParams = new URLSearchParams('match=idof')
    const { rerender } = renderEditor()

    await screen.findByText(BANNER_TEXT)

    rerender(
      <ProposalEditor
        live={live} idofs={idofs} areas={[]} dutyWindows={dutyWindows}
        proposal={null} mode="admin" todayStr="2026-09-16"
        detachmentId="target" detachmentName="Target" latestRejected={null}
      />,
    )

    const items = await saveAndReadItems()
    expect(items).toHaveLength(6)
    expect(items.every((i: any) => i.op === 'create')).toBe(true)
  })

  it('shows the drafted-to-match banner with the draft summary', async () => {
    nav.searchParams = new URLSearchParams('match=idof')
    renderEditor()
    await screen.findByText(BANNER_TEXT)
    expect(screen.getByText('New DS-77 (DS)')).toBeInTheDocument()
  })

  it('never calls saveProposalDraft or submitProposal on its own while seeding', async () => {
    nav.searchParams = new URLSearchParams('match=idof')
    renderEditor()
    await screen.findByText(BANNER_TEXT)
    expect(actions.saveProposalDraft).not.toHaveBeenCalled()
    expect(actions.submitProposal).not.toHaveBeenCalled()
  })

  it('strips `match` from the URL via a shallow write (the server never reads it)', async () => {
    nav.searchParams = new URLSearchParams('match=idof')
    const replaceSpy = vi.spyOn(window.history, 'replaceState')
    renderEditor()
    await screen.findByText(BANNER_TEXT)
    await waitFor(() => expect(replaceSpy).toHaveBeenCalled())
    const [, , urlArg] = replaceSpy.mock.calls[0]
    const url = new URL(String(urlArg), window.location.origin)
    expect(url.searchParams.has('match')).toBe(false)
  })

  it('does NOT seed when a proposal is already open, but explains why and strips `match` from the URL', async () => {
    nav.searchParams = new URLSearchParams('match=idof')
    const replaceSpy = vi.spyOn(window.history, 'replaceState')
    renderEditor({ proposal: openProposal })
    await screen.findByText(ALREADY_OPEN_TEXT)
    expect(screen.queryByText(BANNER_TEXT)).not.toBeInTheDocument()
    const items = await saveAndReadItems()
    expect(items).toHaveLength(0)
    await waitFor(() => expect(replaceSpy).toHaveBeenCalled())
    const [, , urlArg] = replaceSpy.mock.calls[0]
    const url = new URL(String(urlArg), window.location.origin)
    expect(url.searchParams.has('match')).toBe(false)
  })

  it('keeps the "already open" banner visible even once that proposal is submitted', async () => {
    nav.searchParams = new URLSearchParams('match=idof')
    renderEditor({ proposal: { ...openProposal, status: 'submitted' } })
    await screen.findByText(ALREADY_OPEN_TEXT)
  })

  it('does NOT seed without `match=idof` in the URL', async () => {
    const replaceSpy = vi.spyOn(window.history, 'replaceState')
    renderEditor()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save draft' })).toBeInTheDocument())
    expect(screen.queryByText(BANNER_TEXT)).not.toBeInTheDocument()
    const items = await saveAndReadItems()
    expect(items).toHaveLength(0)
    expect(replaceSpy).not.toHaveBeenCalled()
  })

  it('does NOT seed in supervisor mode even with `match=idof` (the match link is admin-only)', async () => {
    nav.searchParams = new URLSearchParams('match=idof')
    const replaceSpy = vi.spyOn(window.history, 'replaceState')
    renderEditor({ mode: 'supervisor' })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save draft' })).toBeInTheDocument())
    expect(screen.queryByText(BANNER_TEXT)).not.toBeInTheDocument()
    const items = await saveAndReadItems()
    expect(items).toHaveLength(0)
    expect(replaceSpy).not.toHaveBeenCalled()
  })

  it('does NOT dispatch a deactivate-everything draft when no permanent IDOF is in force (empty ledger)', async () => {
    nav.searchParams = new URLSearchParams('match=idof')
    renderEditor({ idofs: [] })
    await screen.findByText(NO_IDOF_TEXT)
    expect(screen.queryByText(BANNER_TEXT)).not.toBeInTheDocument()
    const items = await saveAndReadItems()
    expect(items).toHaveLength(0)
  })

  it('does NOT seed when the only IDOF line on file has already expired', async () => {
    nav.searchParams = new URLSearchParams('match=idof')
    const expired = [idofLine({ ds: 80, ns: 60, start: '2026-01-01', end: '2026-01-31' })]
    renderEditor({ idofs: expired })
    await screen.findByText(NO_IDOF_TEXT)
    expect(screen.queryByText(BANNER_TEXT)).not.toBeInTheDocument()
    const items = await saveAndReadItems()
    expect(items).toHaveLength(0)
  })

  it('shows "nothing to change" and seeds no items when posts already match the IDOF', async () => {
    nav.searchParams = new URLSearchParams('match=idof')
    renderEditor({ idofs: [idofLine({ ds: 76, ns: 58 })] })
    await screen.findByText(BANNER_TEXT)
    expect(screen.getByText(ALREADY_MATCH_TEXT)).toBeInTheDocument()
    const items = await saveAndReadItems()
    expect(items).toHaveLength(0)
  })

  it('hides the match banner once the proposal has been submitted', async () => {
    nav.searchParams = new URLSearchParams('match=idof')
    actions.submitProposal.mockResolvedValue({ ok: true })
    renderEditor()
    await screen.findByText(BANNER_TEXT)

    fireEvent.click(screen.getByRole('button', { name: 'Submit for approval' }))
    await waitFor(() => expect(actions.submitProposal).toHaveBeenCalled())
    await waitFor(() => expect(screen.queryByText(BANNER_TEXT)).not.toBeInTheDocument())
  })

  // Catches a second full render after a successful submit/withdraw: submitProposal / withdrawProposal revalidatePath the posts + queue routes themselves
  // (lib/post-proposals/actions.ts), so a probe + refresh on top renders the page twice per click and, with the server briefly unreachable, shows a
  // connection toast over data that is already fresh (#2744). Mode-agnostic: admin and supervisor both.
  it.each(['admin', 'supervisor'] as const)('%s submit succeeds: no probe, no refresh and no connection toast even when the server is unreachable, Submit is usable again', async (mode) => {
    const ping = stubPing({ reachable: false }) // a refresh would probe and toast; the revalidation is the repaint, so neither may happen
    actions.submitProposal.mockResolvedValue({ ok: true })
    renderEditor({ mode, proposal: filledDraft })
    fireEvent.click(await screen.findByRole('button', { name: 'Submit for approval' }))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Submitted for approval.'))
    await settleProbes()
    expect(actions.submitProposal).toHaveBeenCalledTimes(1)
    expect(ping.pings()).toBe(0)
    expect(nav.refresh).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()
    // Unlocked again: a submitted proposal is read-only for an admin as for a supervisor, and offers Withdraw instead.
    const again = screen.getByRole('button', { name: 'Withdraw' }) as HTMLButtonElement
    await waitFor(() => expect(again.disabled).toBe(false))
  })

  it('withdraw succeeds: no probe, no refresh and no connection toast even when the server is unreachable', async () => {
    const ping = stubPing({ reachable: false })
    actions.withdrawProposal.mockResolvedValue({ ok: true })
    renderEditor({ proposal: { ...openProposal, status: 'submitted' } as unknown as Proposal, mode: 'supervisor' })
    fireEvent.click(await screen.findByRole('button', { name: 'Withdraw' }))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Withdrawn back to draft.'))
    await settleProbes()
    expect(ping.pings()).toBe(0)
    expect(nav.refresh).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()
  })

  // Both of these used to be a silent early `return` — the stale `match=idof`
  // param stayed in the URL and the editor said nothing. Now each explains
  // itself and strips the param, matching every other outcome of this effect.
  it('explains and strips `match` when the editor already has unsaved changes', async () => {
    const replaceSpy = vi.spyOn(window.history, 'replaceState')
    const { rerender } = renderEditor()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save draft' })).toBeInTheDocument())

    // Dirty the editor BEFORE `match=idof` shows up in the URL.
    fireEvent.click(screen.getByRole('button', { name: '+ Add row' }))

    nav.searchParams = new URLSearchParams('match=idof')
    rerender(
      <ProposalEditor
        live={live} idofs={idofs} areas={[]} dutyWindows={dutyWindows}
        proposal={null} mode="admin" todayStr="2026-09-16"
        detachmentId="target" detachmentName="Target" latestRejected={null}
      />,
    )

    await screen.findByText(DIRTY_TEXT)
    expect(screen.queryByText(BANNER_TEXT)).not.toBeInTheDocument()
    await waitFor(() => expect(replaceSpy).toHaveBeenCalled())
    const [, , urlArg] = replaceSpy.mock.calls[replaceSpy.mock.calls.length - 1]
    const url = new URL(String(urlArg), window.location.origin)
    expect(url.searchParams.has('match')).toBe(false)

    // The dirty +Add-row item is real local state — a real draft, not the
    // draftToMatchIdof seed, which never ran.
    const items = await saveAndReadItems()
    expect(items).toHaveLength(1)
    expect((items[0] as { op: string }).op).toBe('create')
  })

  it('seeds a draft for a site whose posts are ALL inactive, reserving their codes rather than reusing them', async () => {
    // Two inactive permanent DS posts on file — draftToMatchIdof's `work`
    // filters to is_active && permanent, so neither is touched, but
    // codeFactory still reserves DS-01/DS-02 from the full post list.
    const inactiveLive = [
      livePost({ post_code: 'DS-01', shift_filter: 'DS', is_active: false }),
      livePost({ post_code: 'DS-02', shift_filter: 'DS', is_active: false }),
    ]
    nav.searchParams = new URLSearchParams('match=idof')
    renderEditor({ live: inactiveLive, idofs: [idofLine({ ds: 2 })] })
    await screen.findByText(BANNER_TEXT)

    const items = await saveAndReadItems()
    expect(items.length).toBeGreaterThan(0)
    expect(items.every((i: any) => i.op === 'create')).toBe(true)
    const codes = items.map((i: any) => i.post_code)
    expect(codes).not.toContain('DS-01')
    expect(codes).not.toContain('DS-02')
    expect(new Set(codes).size).toBe(codes.length)
  })

  it('explains and strips `match` when the site has no posts yet', async () => {
    nav.searchParams = new URLSearchParams('match=idof')
    const replaceSpy = vi.spyOn(window.history, 'replaceState')
    renderEditor({ live: [] })
    await screen.findByText(NO_POSTS_TEXT)
    expect(screen.queryByText(BANNER_TEXT)).not.toBeInTheDocument()
    const items = await saveAndReadItems()
    expect(items).toHaveLength(0)
    await waitFor(() => expect(replaceSpy).toHaveBeenCalled())
    const [, , urlArg] = replaceSpy.mock.calls[0]
    const url = new URL(String(urlArg), window.location.origin)
    expect(url.searchParams.has('match')).toBe(false)
  })
})

describe('ProposalEditor — start from a rejected proposal', () => {
  // Catches: the reopen handler unlocking the old editor as soon as the action answers; rows added in that window are silently wiped when the new draft's id arrives.
  // Also: reopenFromRejected revalidates the posts route itself, so no probe / refresh runs on top of it (#2744).
  it('stays locked after a successful reopen until the returned draft is showing, then unlocks on it, with no probe or refresh', async () => {
    const ping = stubPing({ reachable: false }) // a refresh would probe and toast; none may happen
    actions.reopenFromRejected.mockResolvedValue({ ok: true, data: { proposalId: 'new-draft', changes: [] } })
    const rejected = { id: 'old', status: 'rejected', reject_reason: 'Too many posts', updated_at: 'v0', items: [renamed], idof_entry_id: null } as unknown as Proposal
    const props = {
      live, idofs, areas: [], dutyWindows, mode: 'supervisor' as const, todayStr: '2026-09-16',
      detachmentId: 'target', detachmentName: 'Target', latestRejected: rejected,
    }
    const { rerender } = render(<ProposalEditor {...props} proposal={null} />)
    fireEvent.click(screen.getByRole('button', { name: 'Start from rejected proposal' }))
    await waitFor(() => expect(actions.reopenFromRejected).toHaveBeenCalled())
    await settleProbes()
    expect(ping.pings()).toBe(0)
    expect(nav.refresh).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()

    expect((screen.getByRole('button', { name: '+ Add row' }) as HTMLButtonElement).disabled).toBe(true)

    rerender(<ProposalEditor {...props} proposal={{ ...openProposal, id: 'new-draft' }} />)
    await waitFor(() => expect((screen.getByRole('button', { name: '+ Add row' }) as HTMLButtonElement).disabled).toBe(false))
  })

  // Catches: the reopen handler's post-await unlock clearing the busy flag of a NEWER save/submit when the draft arrived (and unlocked the editor) before the probe settled; the editor is then editable while a write is pending.
  it('keeps a newer save locked when the refresh probe settles after the returned draft already unlocked the editor', async () => {
    let releasePing: () => void = () => {}
    const pingHeld = new Promise<void>((resolve) => { releasePing = resolve })
    vi.stubGlobal('fetch', vi.fn(async (input: unknown) => {
      if (input === PING_URL) { await pingHeld; return { ok: true, status: 204 } as Response }
      throw new TypeError('unexpected fetch')
    }))
    actions.reopenFromRejected.mockResolvedValue({ ok: true, data: { proposalId: 'new-draft', changes: [] } })
    let releaseSave: () => void = () => {}
    actions.saveProposalDraft.mockReturnValue(new Promise((resolve) => {
      releaseSave = () => resolve({ ok: true, data: { proposalId: 'new-draft', updatedAt: 'v3' } })
    }))
    const rejected = { id: 'old', status: 'rejected', reject_reason: 'Too many posts', updated_at: 'v0', items: [renamed], idof_entry_id: null } as unknown as Proposal
    const props = {
      live, idofs, areas: [], dutyWindows, mode: 'supervisor' as const, todayStr: '2026-09-16',
      detachmentId: 'target', detachmentName: 'Target', latestRejected: rejected,
    }
    const { rerender } = render(<ProposalEditor {...props} proposal={null} />)
    fireEvent.click(screen.getByRole('button', { name: 'Start from rejected proposal' }))
    await waitFor(() => expect(actions.reopenFromRejected).toHaveBeenCalled())

    // The draft lands while the probe is still held open: the identity-change effect unlocks the editor.
    rerender(<ProposalEditor {...props} proposal={{ ...openProposal, id: 'new-draft' }} />)
    await waitFor(() => expect((screen.getByRole('button', { name: '+ Add row' }) as HTMLButtonElement).disabled).toBe(false))

    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }))
    await waitFor(() => expect(actions.saveProposalDraft).toHaveBeenCalled())
    expect((screen.getByRole('button', { name: '+ Add row' }) as HTMLButtonElement).disabled).toBe(true)

    // The probe settles now; the reopen handler must not unlock the pending save.
    await act(async () => { releasePing(); await new Promise((r) => setTimeout(r, 0)) })
    expect((screen.getByRole('button', { name: '+ Add row' }) as HTMLButtonElement).disabled).toBe(true)

    await act(async () => { releaseSave() })
  })
})

// Catches: after a rejected FIRST save (the write landed, the response was lost) the editor unlocks, the user adds a row, and the recovery refresh then delivers the
// created draft: the identity-change effect loaded the server's items over that row and silently discarded it. The row must survive, and the new id must NOT be
// adopted (a later save with it would overwrite a draft the user never saw; the server refuses a first save over an existing proposal instead).
describe('ProposalEditor — a late refresh after a rejected first save', () => {
  it('keeps the row added after the rejection when the created draft arrives, tells the user, and does not adopt its id', async () => {
    actions.saveProposalDraft.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    const props = {
      live, idofs, areas: [], dutyWindows, mode: 'supervisor' as const, todayStr: '2026-09-16',
      detachmentId: 'target', detachmentName: 'Target', latestRejected: null,
    }
    const { rerender } = render(<ProposalEditor {...props} proposal={null} />)
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }))
    expect(await screen.findByText(/Save failed/)).toBeInTheDocument()
    await waitFor(() => expect((screen.getByRole('button', { name: '+ Add row' }) as HTMLButtonElement).disabled).toBe(false))
    const postCount = () => Number(screen.getByText(/^\d+ posts?$/).textContent?.match(/\d+/)?.[0])
    const before = postCount()
    fireEvent.click(screen.getByRole('button', { name: '+ Add row' }))
    expect(postCount()).toBe(before + 1)

    rerender(<ProposalEditor {...props} proposal={{ ...openProposal, id: 'created' }} />)
    expect(postCount()).toBe(before + 1)
    expect(await screen.findByText(/saved while you were editing/i)).toBeInTheDocument()

    // The next save still goes out as a first save (null id), so the server's "a proposal already exists" guard decides, not an adopted id.
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }))
    await waitFor(() => expect(actions.saveProposalDraft).toHaveBeenCalledTimes(2))
    expect(actions.saveProposalDraft.mock.calls[1][0]).toMatchObject({ proposalId: null })
  })
})

// Catches (#2898, #2908): a save whose write committed but whose response was lost. The recovery refresh delivers a draft equal to what was sent; the editor ignored it
// (existing draft: the retry sent the stale version and hit the conflict error) or called it a conflict (first save: "copy your work and reload" with no further edits).
// The version may be adopted ONLY when the incoming items equal the attempted payload; anything else keeps the old fail-closed behaviour.
describe('ProposalEditor — a committed save whose response was lost', () => {
  const props = {
    live, idofs, areas: [], dutyWindows, mode: 'supervisor' as const, todayStr: '2026-09-16',
    detachmentId: 'target', detachmentName: 'Target', latestRejected: null, currentUserId: 'u1',
  }
  const postCount = () => Number(screen.getByText(/^\d+ posts?$/).textContent?.match(/\d+/)?.[0])
  // The items as the server hands them back: own ids, times with seconds.
  const asServer = (items: any[], n = 'srv') => items.map((it, i) => ({
    ...it, id: `${n}-${i}`, clientKey: `${n}-${i}`,
    ds_start: it.ds_start && `${it.ds_start}:00`, ds_end: it.ds_end && `${it.ds_end}:00`,
    ns_start: it.ns_start && `${it.ns_start}:00`, ns_end: it.ns_end && `${it.ns_end}:00`,
  }))
  const sentItems = (call: number) => (actions.saveProposalDraft.mock.calls[call][0] as { items: any[] }).items
  const addRow = () => fireEvent.click(screen.getByRole('button', { name: '+ Add row' }))
  async function rejectedSave() {
    actions.saveProposalDraft.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }))
    expect(await screen.findByText(/Save failed/)).toBeInTheDocument()
    await waitFor(() => expect((screen.getByRole('button', { name: '+ Add row' }) as HTMLButtonElement).disabled).toBe(false))
  }
  async function retry() {
    const n = actions.saveProposalDraft.mock.calls.length
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }))
    await waitFor(() => expect(actions.saveProposalDraft).toHaveBeenCalledTimes(n + 1))
    return actions.saveProposalDraft.mock.calls[n][0] as { proposalId: string | null; expectedUpdatedAt: string | null; items: any[] }
  }

  it('existing draft: the committed draft arrives as same-id props and the retry sends its new version', async () => {
    const { rerender } = render(<ProposalEditor {...props} proposal={openProposal} />)
    addRow()
    await rejectedSave()
    rerender(<ProposalEditor {...props} proposal={{ ...openProposal, updated_at: 'v2', items: asServer(sentItems(0)) } as Proposal} />)
    expect(screen.queryByText(/saved while you were editing/i)).toBeNull()
    expect((await retry())).toMatchObject({ proposalId: 'draft', expectedUpdatedAt: 'v2' })
  })

  it('existing draft: an edit made after the rejection is kept, still unsaved, and goes out on the adopted version', async () => {
    const { rerender } = render(<ProposalEditor {...props} proposal={openProposal} />)
    addRow()
    await rejectedSave()
    const before = postCount()
    addRow()
    rerender(<ProposalEditor {...props} proposal={{ ...openProposal, updated_at: 'v2', items: asServer(sentItems(0)) } as Proposal} />)
    expect(postCount()).toBe(before + 1)
    const sent = await retry()
    expect(sent.expectedUpdatedAt).toBe('v2')
    expect(sent.items).toHaveLength(2)
  })

  it('existing draft: a refreshed draft that differs from the attempted save is not adopted (stale version kept)', async () => {
    const { rerender } = render(<ProposalEditor {...props} proposal={openProposal} />)
    addRow()
    await rejectedSave()
    const someoneElses = asServer(sentItems(0)).map(it => ({ ...it, post_code: 'THEIRS-1' }))
    rerender(<ProposalEditor {...props} proposal={{ ...openProposal, updated_at: 'v2', items: someoneElses } as Proposal} />)
    expect((await retry())).toMatchObject({ proposalId: 'draft', expectedUpdatedAt: 'v1' })
  })

  it('existing draft: a later successful save clears the attempt, so a matching draft arriving afterwards is not adopted', async () => {
    const { rerender } = render(<ProposalEditor {...props} proposal={openProposal} />)
    addRow()
    await rejectedSave()
    actions.saveProposalDraft.mockResolvedValueOnce({ ok: true, data: { proposalId: 'draft', updatedAt: 'v3' } })
    expect((await retry()).expectedUpdatedAt).toBe('v1')
    addRow()
    rerender(<ProposalEditor {...props} proposal={{ ...openProposal, updated_at: 'v2', items: asServer(sentItems(0)) } as Proposal} />)
    expect((await retry())).toMatchObject({ expectedUpdatedAt: 'v3' })
  })

  it('first save: the created draft equals the attempt and nothing was edited since, so no copy-and-reload note and its id is adopted', async () => {
    const { rerender } = render(<ProposalEditor {...props} proposal={null} />)
    addRow()
    await rejectedSave()
    rerender(<ProposalEditor {...props} proposal={{ ...openProposal, id: 'created', proposed_by: 'u1', updated_at: 'v7', items: asServer(sentItems(0)) } as Proposal} />)
    expect(screen.queryByText(/saved while you were editing/i)).toBeNull()
    expect((await retry())).toMatchObject({ proposalId: 'created', expectedUpdatedAt: 'v7' })
  })

  it('first save: a row added after the rejection survives the adoption and is saved on the adopted version', async () => {
    const { rerender } = render(<ProposalEditor {...props} proposal={null} />)
    addRow()
    await rejectedSave()
    const before = postCount()
    addRow()
    rerender(<ProposalEditor {...props} proposal={{ ...openProposal, id: 'created', proposed_by: 'u1', updated_at: 'v7', items: asServer(sentItems(0)) } as Proposal} />)
    expect(screen.queryByText(/saved while you were editing/i)).toBeNull()
    expect(postCount()).toBe(before + 1)
    const sent = await retry()
    expect(sent).toMatchObject({ proposalId: 'created', expectedUpdatedAt: 'v7' })
    expect(sent.items).toHaveLength(2)
  })

  it('first save: a created draft that differs from the attempt (another user\'s) is not adopted and the note shows', async () => {
    const { rerender } = render(<ProposalEditor {...props} proposal={null} />)
    addRow()
    await rejectedSave()
    const theirs = asServer(sentItems(0)).map(it => ({ ...it, post_code: 'THEIRS-1' }))
    rerender(<ProposalEditor {...props} proposal={{ ...openProposal, id: 'created', proposed_by: 'u1', updated_at: 'v7', items: theirs } as Proposal} />)
    expect(await screen.findByText(/saved while you were editing/i)).toBeInTheDocument()
    expect((await retry())).toMatchObject({ proposalId: null, expectedUpdatedAt: null })
  })

  it('first save: an identical draft proposed by another user is not adopted (the next save stays a first save)', async () => {
    const { rerender } = render(<ProposalEditor {...props} proposal={null} />)
    addRow()
    await rejectedSave()
    rerender(<ProposalEditor {...props} proposal={{ ...openProposal, id: 'theirs', proposed_by: 'u2', updated_at: 'v7', items: asServer(sentItems(0)) } as Proposal} />)
    expect(await screen.findByText(/saved while you were editing/i)).toBeInTheDocument()
    expect((await retry())).toMatchObject({ proposalId: null, expectedUpdatedAt: null })
  })

  it('first save: no signed-in user id means no adoption', async () => {
    const { rerender } = render(<ProposalEditor {...props} currentUserId={undefined} proposal={null} />)
    addRow()
    await rejectedSave()
    rerender(<ProposalEditor {...props} currentUserId={undefined} proposal={{ ...openProposal, id: 'created', proposed_by: 'u1', updated_at: 'v7', items: asServer(sentItems(0)) } as Proposal} />)
    expect(await screen.findByText(/saved while you were editing/i)).toBeInTheDocument()
  })

  it('adopting the committed save clears the stale "Save failed" retry note', async () => {
    const { rerender } = render(<ProposalEditor {...props} proposal={openProposal} />)
    addRow()
    await rejectedSave()
    expect(screen.getByText(/Save failed/)).toBeInTheDocument()
    rerender(<ProposalEditor {...props} proposal={{ ...openProposal, updated_at: 'v2', items: asServer(sentItems(0)) } as Proposal} />)
    await waitFor(() => expect(screen.queryByText(/Save failed/)).toBeNull())
  })

  // The probe fails offline, so no refresh runs and the user retries first: the retry gets a conflict (or is lost again), and the earlier attempt must survive it.
  it('first save: a retry answered with a conflict before the refresh arrives does not erase the earlier attempt', async () => {
    const { rerender } = render(<ProposalEditor {...props} proposal={null} />)
    addRow()
    await rejectedSave()
    actions.saveProposalDraft.mockResolvedValueOnce({ ok: false, error: 'A proposal already exists for this site.' })
    await retry()
    await screen.findByText(/already exists/)
    rerender(<ProposalEditor {...props} proposal={{ ...openProposal, id: 'created', proposed_by: 'u1', updated_at: 'v7', items: asServer(sentItems(0)) } as Proposal} />)
    await waitFor(() => expect(screen.queryByText(/already exists/)).toBeNull())
    expect(screen.queryByText(/saved while you were editing/i)).toBeNull()
    expect((await retry())).toMatchObject({ proposalId: 'created', expectedUpdatedAt: 'v7' })
  })

  it('first save: a second lost retry that added a row does not overwrite the first attempt, which the refresh then matches', async () => {
    const { rerender } = render(<ProposalEditor {...props} proposal={null} />)
    addRow()
    await rejectedSave()
    addRow()
    await rejectedSave()
    rerender(<ProposalEditor {...props} proposal={{ ...openProposal, id: 'created', proposed_by: 'u1', updated_at: 'v7', items: asServer(sentItems(0)) } as Proposal} />)
    expect(screen.queryByText(/saved while you were editing/i)).toBeNull()
    expect((await retry())).toMatchObject({ proposalId: 'created', expectedUpdatedAt: 'v7' })
  })

  // Catches: a retry answered with a conflict while the earlier recovery probe had failed (toast up, refresh owed): nothing refreshed, so the committed draft never arrived.
  it('save: a returned conflict runs the recovery refresh the earlier rejected save owed', async () => {
    const ping = stubPing({ reachable: false })
    render(<ProposalEditor {...props} proposal={null} />)
    addRow()
    await rejectedSave()
    ping.setReachable(true)
    expect(nav.refresh).not.toHaveBeenCalled()
    actions.saveProposalDraft.mockResolvedValueOnce({ ok: false, error: 'A proposal already exists for this site.' })
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }))
    await waitFor(() => expect(nav.refresh).toHaveBeenCalledTimes(1))
    expect(await screen.findByText(/already exists/)).toBeInTheDocument()
  })

  it('submit: a returned conflict from its save step runs the recovery refresh the earlier rejected save owed', async () => {
    const ping = stubPing({ reachable: false })
    nav.searchParams = new URLSearchParams('match=idof')
    renderEditor()
    await screen.findByText(BANNER_TEXT)
    actions.saveProposalDraft.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    fireEvent.click(screen.getByRole('button', { name: 'Submit for approval' }))
    expect(await screen.findByText(/Submit failed/)).toBeInTheDocument()
    await waitFor(() => expect((screen.getByRole('button', { name: 'Submit for approval' }) as HTMLButtonElement).disabled).toBe(false))
    ping.setReachable(true)
    expect(nav.refresh).not.toHaveBeenCalled()
    actions.saveProposalDraft.mockResolvedValueOnce({ ok: false, error: 'A proposal already exists for this site.' })
    fireEvent.click(screen.getByRole('button', { name: 'Submit for approval' }))
    await waitFor(() => expect(nav.refresh).toHaveBeenCalledTimes(1))
    expect(await screen.findByText(/already exists/)).toBeInTheDocument()
  })

  // Catches: the action lost its database answer (it returns an error although the write may have committed): the attempt was dropped, so the refreshed draft was
  // never recognised as the user's own and the copy-and-reload note showed.
  it('first save: an unconfirmed error keeps the attempt, so the refreshed draft is adopted; a definite error does not', async () => {
    const { rerender } = render(<ProposalEditor {...props} proposal={null} />)
    addRow()
    actions.saveProposalDraft.mockResolvedValueOnce({ ok: false, unconfirmed: true, error: 'Could not confirm the save. Reload to check the latest draft before trying again.' })
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }))
    await screen.findByText(/Could not confirm the save/)
    rerender(<ProposalEditor {...props} proposal={{ ...openProposal, id: 'created', proposed_by: 'u1', updated_at: 'v7', items: asServer(sentItems(0)) } as Proposal} />)
    await waitFor(() => expect(screen.queryByText(/Could not confirm the save/)).toBeNull())
    expect(screen.queryByText(/saved while you were editing/i)).toBeNull()
    expect((await retry())).toMatchObject({ proposalId: 'created', expectedUpdatedAt: 'v7' })
  })

  it('first save: a definite error drops the attempt, so a matching draft arriving later is not adopted', async () => {
    const { rerender } = render(<ProposalEditor {...props} proposal={null} />)
    addRow()
    actions.saveProposalDraft.mockResolvedValueOnce({ ok: false, error: 'A proposal already exists for this site.' })
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }))
    await screen.findByText(/already exists/)
    rerender(<ProposalEditor {...props} proposal={{ ...openProposal, id: 'created', proposed_by: 'u1', updated_at: 'v7', items: asServer(sentItems(0)) } as Proposal} />)
    expect(await screen.findByText(/saved while you were editing/i)).toBeInTheDocument()
  })

  // Catches: the recovery refresh delivers the committed draft while the user's unchanged retry is still in flight; the retry's conflict then arrives and put the
  // reload warning back on an editor that had already synchronised.
  it('first save: a retry conflict that returns after the refresh already adopted the draft shows no error', async () => {
    const { rerender } = render(<ProposalEditor {...props} proposal={null} />)
    addRow()
    await rejectedSave()
    let answer: (v: unknown) => void = () => {}
    actions.saveProposalDraft.mockReturnValueOnce(new Promise(r => { answer = r }))
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }))
    await waitFor(() => expect(actions.saveProposalDraft).toHaveBeenCalledTimes(2))
    rerender(<ProposalEditor {...props} proposal={{ ...openProposal, id: 'created', proposed_by: 'u1', updated_at: 'v7', items: asServer(sentItems(0)) } as Proposal} />)
    await waitFor(() => expect(screen.queryByText(/Save failed/)).toBeNull())
    await act(async () => { answer({ ok: false, error: 'A proposal already exists for this site.' }) })
    await waitFor(() => expect((screen.getByRole('button', { name: '+ Add row' }) as HTMLButtonElement).disabled).toBe(false))
    expect(screen.queryByText(/already exists/)).toBeNull()
  })

  it('submit: the save step loses its response, the created draft matches, and the next submit goes out on the adopted id and version', async () => {
    nav.searchParams = new URLSearchParams('match=idof')
    const { rerender } = renderEditor()
    await screen.findByText(BANNER_TEXT)
    actions.saveProposalDraft.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    fireEvent.click(screen.getByRole('button', { name: 'Submit for approval' }))
    expect(await screen.findByText(/Submit failed/)).toBeInTheDocument()
    await waitFor(() => expect((screen.getByRole('button', { name: 'Submit for approval' }) as HTMLButtonElement).disabled).toBe(false))
    rerender(
      <ProposalEditor
        live={live} idofs={idofs} areas={[]} dutyWindows={dutyWindows}
        proposal={{ ...openProposal, id: 'created', proposed_by: 'u1', updated_at: 'v7', items: asServer(sentItems(0)) } as Proposal} mode="admin" todayStr="2026-09-16"
        detachmentId="target" detachmentName="Target" latestRejected={null} currentUserId="u1"
      />,
    )
    expect(screen.queryByText(/saved while you were editing/i)).toBeNull()
    actions.submitProposal.mockResolvedValue({ ok: true, data: {} })
    fireEvent.click(screen.getByRole('button', { name: 'Submit for approval' }))
    await waitFor(() => expect(actions.saveProposalDraft).toHaveBeenCalledTimes(2))
    expect(actions.saveProposalDraft.mock.calls[1][0]).toMatchObject({ proposalId: 'created', expectedUpdatedAt: 'v7' })
  })

  // Catches (R3-B1): an unconfirmed save returns before the action revalidates, and no earlier refresh is owed, so nothing asked for fresh props: the editor kept the
  // old id/version and the next Save hit a false conflict.
  it('save: an unconfirmed result runs the recovery refresh itself', async () => {
    render(<ProposalEditor {...props} proposal={openProposal} />)
    addRow()
    actions.saveProposalDraft.mockResolvedValueOnce({ ok: false, unconfirmed: true, error: 'Could not confirm the save. Reload to check the latest draft before trying again.' })
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }))
    await screen.findByText(/Could not confirm the save/)
    await waitFor(() => expect(nav.refresh).toHaveBeenCalledTimes(1))
  })

  it('submit: an unconfirmed result from its save step runs the recovery refresh itself', async () => {
    nav.searchParams = new URLSearchParams('match=idof')
    renderEditor()
    await screen.findByText(BANNER_TEXT)
    actions.saveProposalDraft.mockResolvedValueOnce({ ok: false, unconfirmed: true, error: 'Could not confirm the save. Reload to check the latest draft before trying again.' })
    fireEvent.click(screen.getByRole('button', { name: 'Submit for approval' }))
    await screen.findByText(/Could not confirm the save/)
    await waitFor(() => expect(nav.refresh).toHaveBeenCalledTimes(1))
  })

  // Catches (R3-B2): the refresh reconciled save A while the user's retry B (one more row) was in flight; B's conflict was then swallowed with everything else, so the
  // new row stayed unsaved and nothing said so.
  it('first save: a changed retry whose conflict returns after the refresh adopted the earlier attempt still shows its error', async () => {
    const { rerender } = render(<ProposalEditor {...props} proposal={null} />)
    addRow()
    await rejectedSave()
    addRow()
    let answer: (v: unknown) => void = () => {}
    actions.saveProposalDraft.mockReturnValueOnce(new Promise(r => { answer = r }))
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }))
    await waitFor(() => expect(actions.saveProposalDraft).toHaveBeenCalledTimes(2))
    rerender(<ProposalEditor {...props} proposal={{ ...openProposal, id: 'created', proposed_by: 'u1', updated_at: 'v7', items: asServer(sentItems(0)) } as Proposal} />)
    await act(async () => { answer({ ok: false, error: 'A proposal already exists for this site.' }) })
    expect(await screen.findByText(/already exists/)).toBeInTheDocument()
  })

  // Catches (R3-B2, R4-B2): the same swallow on Submit: the unchanged retry returned silently, leaving the pill on Draft with no message. It must not submit by id alone
  // either (another editor may have changed the draft since): it says the draft is saved, not submitted.
  it('submit: an unchanged retry whose save conflict returns after the refresh adopted the draft says it is saved but not submitted, and does not submit', async () => {
    nav.searchParams = new URLSearchParams('match=idof')
    const adminProps = {
      live, idofs, areas: [], dutyWindows, mode: 'admin' as const, todayStr: '2026-09-16',
      detachmentId: 'target', detachmentName: 'Target', latestRejected: null, currentUserId: 'u1',
    }
    const { rerender } = render(<ProposalEditor {...adminProps} proposal={null} />)
    await screen.findByText(BANNER_TEXT)
    actions.saveProposalDraft.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    fireEvent.click(screen.getByRole('button', { name: 'Submit for approval' }))
    expect(await screen.findByText(/Submit failed/)).toBeInTheDocument()
    await waitFor(() => expect((screen.getByRole('button', { name: 'Submit for approval' }) as HTMLButtonElement).disabled).toBe(false))
    let answer: (v: unknown) => void = () => {}
    actions.saveProposalDraft.mockReturnValueOnce(new Promise(r => { answer = r }))
    actions.submitProposal.mockResolvedValue({ ok: true, data: {} })
    fireEvent.click(screen.getByRole('button', { name: 'Submit for approval' }))
    await waitFor(() => expect(actions.saveProposalDraft).toHaveBeenCalledTimes(2))
    rerender(<ProposalEditor {...adminProps} proposal={{ ...openProposal, id: 'created', proposed_by: 'u1', updated_at: 'v7', items: asServer(sentItems(0)) } as Proposal} />)
    await act(async () => { answer({ ok: false, error: 'A proposal already exists for this site.' }) })
    expect(await screen.findByText(/has not been submitted yet/)).toBeInTheDocument()
    expect(actions.submitProposal).not.toHaveBeenCalled()
  })

  // Catches (R4-B1): the recovery refresh resolves before the refreshed props arrive, so the submit's save error was shown first and the reconcile effect then cleared it,
  // leaving a saved draft that is still a Draft with no message.
  it('submit: props that reconcile the save arriving after its error was shown replace it with the saved-but-not-submitted note', async () => {
    nav.searchParams = new URLSearchParams('match=idof')
    const adminProps = {
      live, idofs, areas: [], dutyWindows, mode: 'admin' as const, todayStr: '2026-09-16',
      detachmentId: 'target', detachmentName: 'Target', latestRejected: null, currentUserId: 'u1',
    }
    const { rerender } = render(<ProposalEditor {...adminProps} proposal={null} />)
    await screen.findByText(BANNER_TEXT)
    actions.saveProposalDraft.mockResolvedValueOnce({ ok: false, unconfirmed: true, error: 'Could not confirm the save. Reload to check the latest draft before trying again.' })
    fireEvent.click(screen.getByRole('button', { name: 'Submit for approval' }))
    await screen.findByText(/Could not confirm the save/)
    rerender(<ProposalEditor {...adminProps} proposal={{ ...openProposal, id: 'created', proposed_by: 'u1', updated_at: 'v7', items: asServer(sentItems(0)) } as Proposal} />)
    expect(await screen.findByText(/has not been submitted yet/)).toBeInTheDocument()
    expect(screen.queryByText(/Could not confirm the save/)).toBeNull()
    expect(actions.submitProposal).not.toHaveBeenCalled()
  })

  // Catches (R5-B1): a Submit whose save step REJECTED showed "not submitted", but only a returned error remembered it, so the reconcile effect cleared the note when the
  // committed draft arrived and the user was left with a saved Draft and no sign that Submit never ran.
  it('submit: the save step rejects, then props that reconcile it arrive: the note says saved but not submitted', async () => {
    nav.searchParams = new URLSearchParams('match=idof')
    const adminProps = {
      live, idofs, areas: [], dutyWindows, mode: 'admin' as const, todayStr: '2026-09-16',
      detachmentId: 'target', detachmentName: 'Target', latestRejected: null, currentUserId: 'u1',
    }
    const { rerender } = render(<ProposalEditor {...adminProps} proposal={null} />)
    await screen.findByText(BANNER_TEXT)
    actions.saveProposalDraft.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    fireEvent.click(screen.getByRole('button', { name: 'Submit for approval' }))
    expect(await screen.findByText(/Submit failed/)).toBeInTheDocument()
    rerender(<ProposalEditor {...adminProps} proposal={{ ...openProposal, id: 'created', proposed_by: 'u1', updated_at: 'v7', items: asServer(sentItems(0)) } as Proposal} />)
    expect(screen.getByText(/Press Submit for approval again/)).toBeInTheDocument()
    expect(actions.submitProposal).not.toHaveBeenCalled()
  })

  // Catches (R5-B2): save A lost, retry B (more rows, same version) also lost. Once A is reconciled B's version precondition rules it out, yet it stayed matchable, so
  // another editor's later draft equal to B was adopted over unsaved edits and the next save overwrote it with no conflict.
  it('existing draft: after an earlier attempt is reconciled, a newer attempt on the same version no longer matches a foreign draft equal to it', async () => {
    const { rerender } = render(<ProposalEditor {...props} proposal={openProposal} />)
    addRow()
    await rejectedSave()
    addRow()
    await rejectedSave()
    rerender(<ProposalEditor {...props} proposal={{ ...openProposal, updated_at: 'v2', items: asServer(sentItems(0)) } as Proposal} />)
    rerender(<ProposalEditor {...props} proposal={{ ...openProposal, updated_at: 'v3', items: asServer(sentItems(1)) } as Proposal} />)
    expect((await retry())).toMatchObject({ proposalId: 'draft', expectedUpdatedAt: 'v2' })
  })

  // Catches (R4-B3): save A lost, retry B (more rows, same original version) committed. Once B is reconciled A can never have committed, yet it stayed eligible, so another
  // editor's later draft that happens to equal A was adopted over unsaved edits and the next save overwrote it with no conflict.
  it('existing draft: after a later attempt is reconciled, an older attempt no longer matches a foreign draft equal to it', async () => {
    const { rerender } = render(<ProposalEditor {...props} proposal={openProposal} />)
    addRow()
    actions.saveProposalDraft.mockResolvedValueOnce({ ok: false, unconfirmed: true, error: 'Could not confirm the save. Reload to check the latest draft before trying again.' })
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }))
    await screen.findByText(/Could not confirm the save/)
    await waitFor(() => expect((screen.getByRole('button', { name: '+ Add row' }) as HTMLButtonElement).disabled).toBe(false))
    addRow()
    await rejectedSave()
    rerender(<ProposalEditor {...props} proposal={{ ...openProposal, updated_at: 'v2', items: asServer(sentItems(1)) } as Proposal} />)
    addRow()
    rerender(<ProposalEditor {...props} proposal={{ ...openProposal, updated_at: 'v3', items: asServer(sentItems(0)) } as Proposal} />)
    expect((await retry())).toMatchObject({ proposalId: 'draft', expectedUpdatedAt: 'v2' })
  })
})

// Catches: a reopen that succeeds while the editor has unsaved rows. The draft that arrives is not loaded (the rows are kept), and that early return never cleared the
// reopen's busy flag, so every control stayed locked until a reload.
describe('ProposalEditor — a reopen that succeeds over unsaved rows', () => {
  it('keeps the rows, shows the note and leaves the editor usable', async () => {
    actions.reopenFromRejected.mockResolvedValue({ ok: true, data: { proposalId: 'new-draft', changes: [] } })
    const rejected = { id: 'old', status: 'rejected', reject_reason: 'Too many posts', updated_at: 'v0', items: [renamed], idof_entry_id: null } as unknown as Proposal
    const props = {
      live, idofs, areas: [], dutyWindows, mode: 'supervisor' as const, todayStr: '2026-09-16',
      detachmentId: 'target', detachmentName: 'Target', latestRejected: rejected,
    }
    const { rerender } = render(<ProposalEditor {...props} proposal={null} />)
    const postCount = () => Number(screen.getByText(/^\d+ posts?$/).textContent?.match(/\d+/)?.[0])
    const before = postCount()
    fireEvent.click(screen.getByRole('button', { name: '+ Add row' }))
    fireEvent.click(screen.getByRole('button', { name: 'Start from rejected proposal' }))
    await waitFor(() => expect(actions.reopenFromRejected).toHaveBeenCalled())
    await act(async () => { await new Promise((r) => setTimeout(r, 0)) })
    expect((screen.getByRole('button', { name: '+ Add row' }) as HTMLButtonElement).disabled).toBe(true) // still waiting for the draft

    rerender(<ProposalEditor {...props} proposal={{ ...openProposal, id: 'new-draft' }} />)
    expect(await screen.findByText(/saved while you were editing/i)).toBeInTheDocument()
    expect(postCount()).toBe(before + 1)
    await waitFor(() => expect((screen.getByRole('button', { name: '+ Add row' }) as HTMLButtonElement).disabled).toBe(false))
  })
})

// Catches: the reopened draft reaching the page BEFORE the reopen action's own answer while rows are unsaved. The draft is not adopted and no reopen is pending yet, so
// the answer found nothing to release and the editor stayed locked.
describe('ProposalEditor — the reopened draft arrives before the reopen answers, over unsaved rows', () => {
  it('unlocks when the answer lands', async () => {
    let answer: () => void = () => {}
    actions.reopenFromRejected.mockReturnValue(new Promise((resolve) => { answer = () => resolve({ ok: true, data: { proposalId: 'new-draft', changes: [] } }) }))
    const rejected = { id: 'old', status: 'rejected', reject_reason: 'Too many posts', updated_at: 'v0', items: [renamed], idof_entry_id: null } as unknown as Proposal
    const props = {
      live, idofs, areas: [], dutyWindows, mode: 'supervisor' as const, todayStr: '2026-09-16',
      detachmentId: 'target', detachmentName: 'Target', latestRejected: rejected,
    }
    const { rerender } = render(<ProposalEditor {...props} proposal={null} />)
    fireEvent.click(screen.getByRole('button', { name: '+ Add row' }))
    fireEvent.click(screen.getByRole('button', { name: 'Start from rejected proposal' }))
    await waitFor(() => expect(actions.reopenFromRejected).toHaveBeenCalled())
    rerender(<ProposalEditor {...props} proposal={{ ...openProposal, id: 'new-draft' }} />)
    expect(await screen.findByText(/saved while you were editing/i)).toBeInTheDocument()
    expect((screen.getByRole('button', { name: '+ Add row' }) as HTMLButtonElement).disabled).toBe(true) // the action has not answered yet

    await act(async () => { answer() })
    await waitFor(() => expect((screen.getByRole('button', { name: '+ Add row' }) as HTMLButtonElement).disabled).toBe(false))
  })
})

// Catches: a server-action call that REJECTS (dropped connection, deploy) escaping the handler, so the page falls to the error screen with the busy flag stuck;
// the user must instead see the fixed retry note, get the button back, and have the page re-read (the write may have landed). h34, #2837.
describe('ProposalEditor — a rejected server-action call', () => {
  const submitted = { ...openProposal, status: 'submitted' } as unknown as Proposal
  const rejected = { id: 'old', status: 'rejected', reject_reason: 'Too many posts', updated_at: 'v0', items: [renamed], idof_entry_id: null } as unknown as Proposal
  const cases = [
    { name: 'save draft', button: 'Save draft', text: 'Save failed — check your connection and try again. It may already be saved.', arrange: () => actions.saveProposalDraft.mockRejectedValue(new TypeError('Failed to fetch')), props: {} },
    { name: 'submit (the save step rejects)', button: 'Submit for approval', text: 'Submit failed — check your connection and try again. Your draft may already be saved, but it has not been submitted yet.', arrange: () => actions.saveProposalDraft.mockRejectedValue(new TypeError('Failed to fetch')), props: { proposal: filledDraft } },
    { name: 'submit (the submit step rejects)', button: 'Submit for approval', text: 'Submit failed — check your connection and try again. It may already be submitted.', arrange: () => actions.submitProposal.mockRejectedValue(new TypeError('Failed to fetch')), props: { proposal: filledDraft } },
    { name: 'withdraw', button: 'Withdraw', text: 'Withdraw failed — check your connection and try again. It may already be withdrawn.', arrange: () => actions.withdrawProposal.mockRejectedValue(new TypeError('Failed to fetch')), props: { proposal: submitted, mode: 'supervisor' as const } },
    { name: 'reopen', button: 'Start from rejected proposal', text: 'Reopen failed — check your connection and try again. It may already be reopened.', arrange: () => actions.reopenFromRejected.mockRejectedValue(new TypeError('Failed to fetch')), props: { latestRejected: rejected, mode: 'supervisor' as const } },
  ]
  it.each(cases)('$name: shows the fixed retry note, unlocks the button and re-reads the page', async ({ button, text, arrange, props }) => {
    arrange()
    renderEditor(props)
    const btn = await screen.findByRole('button', { name: button }) as HTMLButtonElement
    fireEvent.click(btn)
    expect(await screen.findByText(text)).toBeInTheDocument()
    await waitFor(() => expect((screen.getByRole('button', { name: button }) as HTMLButtonElement).disabled).toBe(false))
    await waitFor(() => expect(nav.refresh).toHaveBeenCalledTimes(1))
  })

  // Catches: the rejection note telling a signed-out user to "check your connection", and the recovery refresh bouncing a session-less page to /login.
  it('a signed-out rejection reads as the signed-out note and does not refresh', async () => {
    actions.submitProposal.mockRejectedValue(new Error(SIGNED_OUT_BODY))
    renderEditor({ proposal: filledDraft })
    fireEvent.click(await screen.findByRole('button', { name: 'Submit for approval' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Submit for approval' })).not.toBeDisabled())
    expect(screen.getByText(SIGNED_OUT_NOTE)).toBeInTheDocument()
    await settleProbes()
    expect(nav.refresh).not.toHaveBeenCalled()
  })
})

// Catches: the request is approved or rejected, the refresh turns `proposal` into null, and the editor kept the dead id and status: the pill stayed on "Awaiting
// approval" and the next Save failed with "changed since you loaded it".
describe('ProposalEditor — the request is decided while the editor is open', () => {
  const submitted = { ...openProposal, status: 'submitted', items: [renamed] } as unknown as Proposal
  // A submitted request's grid is read-only, so the tests that edit or save on a held request hold a draft (another admin can apply that).
  const held = { ...submitted, status: 'draft' } as unknown as Proposal
  const props = {
    live, idofs, areas: [], dutyWindows, mode: 'admin' as const, todayStr: '2026-09-16',
    detachmentId: 'target', detachmentName: 'Target', latestRejected: null,
  }

  it('with nothing unsaved: shows the no-request state and the next Save starts a new draft', async () => {
    const { rerender } = render(<ProposalEditor {...props} proposal={submitted} />)
    expect(screen.getByText('Awaiting approval')).toBeInTheDocument()

    rerender(<ProposalEditor {...props} proposal={null} />)
    await waitFor(() => expect(screen.queryByText('Awaiting approval')).toBeNull())
    expect(screen.getByText('New draft')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }))
    await waitFor(() => expect(actions.saveProposalDraft).toHaveBeenCalled())
    expect(actions.saveProposalDraft.mock.calls[0][0]).toMatchObject({ proposalId: null, expectedUpdatedAt: null, items: [] })
  })

  it('with unsaved edits: keeps the unsaved rows with a note, drops what was approved, and saves them as a new draft', async () => {
    const { rerender } = render(<ProposalEditor {...props} proposal={held} />)
    fireEvent.click(screen.getByRole('button', { name: '+ Add row' }))

    rerender(<ProposalEditor {...props} proposal={null} />)
    expect(await screen.findByText(/approved or rejected while you were editing/i)).toBeInTheDocument()
    expect(screen.getByText('New draft')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }))
    await waitFor(() => expect(actions.saveProposalDraft).toHaveBeenCalled())
    const sent = actions.saveProposalDraft.mock.calls[0][0]
    expect(sent).toMatchObject({ proposalId: null, expectedUpdatedAt: null })
    expect(sent.items.map((i: { op: string }) => i.op)).toEqual(['create'])
  })

  // Catches: a failed re-read being taken for a decision, which drops the open request's id and rows, so the next Save is refused and the edits are lost.
  it('a failed re-read keeps the pill, id and rows, and the next good "none" closes the request', async () => {
    actions.saveProposalDraft.mockResolvedValueOnce({ ok: false, error: 'Not saved.' })
    const { rerender } = render(<ProposalEditor {...props} proposal={held} />)

    rerender(<ProposalEditor {...props} proposal={null} requestReadFailed />)
    expect(screen.getByText(/could not be re-read/i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Try again' })).toBeEnabled()
    expect(screen.getByText('Draft')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }))
    await screen.findByText('Not saved.')
    expect(actions.saveProposalDraft.mock.calls[0][0]).toMatchObject({ proposalId: 'draft', items: [renamed] })

    rerender(<ProposalEditor {...props} proposal={null} requestReadFailed={false} />)
    await waitFor(() => expect(screen.getByText('New draft')).toBeInTheDocument())
    expect(screen.queryByText(/could not be re-read/i)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }))
    await waitFor(() => expect(actions.saveProposalDraft).toHaveBeenCalledTimes(2))
    expect(actions.saveProposalDraft.mock.calls[1][0]).toMatchObject({ proposalId: null, items: [] })
  })

  // Catches: a row edited on top of an older revision taking the approved post's new version, so approving it undoes another tab's change.
  it('a kept edit made before a newer revision of the request arrived keeps its old version', async () => {
    const { rerender } = render(<ProposalEditor {...props} proposal={submitted} />)
    await act(async () => (grid.dispatch as (a: EditorAction) => void)(editorActions.editRow(live[1].id, { post_name: 'My name' })))

    const otherTab = { ...renamed, clientKey: 'row-2', id: 'row-2', post_id: live[1].id, post_code: live[1].post_code, post_name: live[1].post_name, shift_filter: 'NS' as const, sort_order: 2 }
    rerender(<ProposalEditor {...props} proposal={{ ...submitted, updated_at: 'v2', items: [renamed, otherTab] } as unknown as Proposal} />)
    const written = { command_role: null, ds_start: null, ds_end: null, ns_start: null, ns_end: null, updated_at: 't1' }
    const approved = [{ ...live[0], ...written, post_name: 'Renamed Post' }, { ...live[1], ...written, shift_filter: 'NS' as const }, ...live.slice(2)]
    rerender(<ProposalEditor {...props} live={approved} proposal={null} />)

    expect(await saveAndReadItems()).toEqual([expect.objectContaining({ post_name: 'My name', expected_updated_at: 't0' })])
  })

  // Catches: a save answering after the request was closed putting the dead id back, so the next Save fails again.
  it('a save that answers after the request was closed does not bring its id back', async () => {
    let answer: (v: unknown) => void = () => {}
    actions.saveProposalDraft.mockReturnValueOnce(new Promise(r => { answer = r }))
    const { rerender } = render(<ProposalEditor {...props} proposal={held} />)
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }))
    await waitFor(() => expect(actions.saveProposalDraft).toHaveBeenCalledTimes(1))

    rerender(<ProposalEditor {...props} proposal={null} />)
    await act(async () => { answer({ ok: true, data: { proposalId: 'draft', updatedAt: 'v2' } }) })
    expect(screen.getByText('New draft')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }))
    await waitFor(() => expect(actions.saveProposalDraft).toHaveBeenCalledTimes(2))
    expect(actions.saveProposalDraft.mock.calls[1][0]).toMatchObject({ proposalId: null, expectedUpdatedAt: null })
  })
})

// Catches: an empty request being sent from the editor, and "Start from it?" offered for a rejected request with nothing in it.
describe('ProposalEditor — a request with no post changes', () => {
  it('keeps Submit off with a visible reason, and shows an empty rejection\'s reason without the offer to start from it', () => {
    renderEditor({ latestRejected: { ...openProposal, status: 'rejected', reject_reason: 'Add the posts first' } as unknown as Proposal })
    expect((screen.getByRole('button', { name: 'Submit for approval' }) as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: 'Submit' }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getAllByText('Add or change a post to submit.')).toHaveLength(2)
    expect((screen.getByRole('button', { name: 'Save draft' }) as HTMLButtonElement).disabled).toBe(false)
    expect(screen.getByText(/Add the posts first/)).toBeInTheDocument()
    expect(screen.queryByText(/Start from it/)).toBeNull()
    expect(screen.queryByRole('button', { name: 'Start from rejected proposal' })).toBeNull()
  })
})
