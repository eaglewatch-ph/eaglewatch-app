import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const open = vi.fn()
const nav = vi.hoisted(() => ({ params: new URLSearchParams(), writeParams: vi.fn(), isPhone: false }))
vi.mock('next/navigation', () => ({ useSearchParams: () => nav.params }))
vi.mock('@/lib/use-url-params', () => ({ useUrlParams: () => ({ writeParams: nav.writeParams }) }))
vi.mock('@/components/quick-file/use-quick-file', () => ({ useQuickFile: () => ({ open }) }))
vi.mock('@/lib/use-table-view', () => ({ useListView: () => ({ view: nav.isPhone ? 'cards' : 'table', setView: vi.fn(), isPhone: nav.isPhone }) }))
vi.mock('@/lib/use-card-columns', () => ({ useCardColumns: () => [1, vi.fn()] }))
vi.mock('../useTrackerSort', () => ({ useTrackerSort: () => ({ sort: { key: 'name', dir: 'asc' }, onSort: vi.fn() }) }))
vi.mock('@/components/admin/CardColumnsControl', () => ({ default: () => null }))
vi.mock('@/components/ui/ViewToggle', () => ({ default: () => null }))
vi.mock('../MarkReturnedBar', () => ({ default: () => null }))
vi.mock('../BackfillDialog', () => ({ default: () => null }))
// The seam under test is which handlers TrackerTabContent hands each section: TrackerSection renders
// "File movement →" / "File request →" only when onChipClick / onQuickFile are present.
vi.mock('../TrackerSection', () => ({
  default: (p: {
    title: string
    sort?: { key: string; dir: string } | null
    onChipClick?: (g: unknown, t: string) => void
    onQuickFile?: (g: unknown, k: 'movement' | 'request', t?: string) => void
  }) => {
    const guard = { id: 'g1', full_name: 'Guard One', guard_code: 'G-1', guard_position: 'SG', detachment_id: 'd1' }
    return (
      <div data-testid={p.title} data-sort={p.sort ? `${p.sort.key}:${p.sort.dir}` : 'none'}>
        {p.onChipClick && <button onClick={() => p.onChipClick?.(guard, 'leave')}>File movement</button>}
        {p.onQuickFile && <button onClick={() => p.onQuickFile?.(guard, 'request')}>File request</button>}
        {/* The row Actions menu (MovementRowActions) forwards its kind verbatim, incl. 'movement'. */}
        {p.onQuickFile && <button onClick={() => p.onQuickFile?.(guard, 'movement')}>Actions menu movement</button>}
      </div>
    )
  },
}))

import TrackerTabContent from '../TrackerTabContent'

function renderTracker(canEdit: boolean) {
  render(
    <TrackerTabContent
      returningTodayRows={[]} onLeaveRows={[]} overdueRows={[]} noticeSentRows={[]} disciplineRows={[]}
      detachments={[{ id: 'd1', name: 'Alpha' }]} canEdit={canEdit} today="2026-11-13"
    />,
  )
}

afterEach(() => { cleanup(); vi.clearAllMocks(); nav.params = new URLSearchParams(); nav.isPhone = false })

describe('guard movement tracker — movement access (Deployment edit)', () => {
  it('an editor gets File movement and an unlocked File request on the selected group', async () => {
    const user = userEvent.setup()
    renderTracker(true)
    const movementButtons = screen.getAllByRole('button', { name: 'File movement' })
    expect(movementButtons).toHaveLength(1) // one table: the selected group (Needs action by default)
    await user.click(movementButtons[0])
    expect(open.mock.calls[0][0]).toMatchObject({ kind: 'movement', prefillType: 'leave', audience: 'admin' })
    await user.click(screen.getAllByRole('button', { name: 'File request' })[0])
    expect(open.mock.calls[1][0]).toMatchObject({ kind: 'request', lockKind: false })
  })

  it('a Deployment viewer gets no File movement and File request opens locked to requests', async () => {
    const user = userEvent.setup()
    renderTracker(false)
    expect(screen.queryByRole('button', { name: 'File movement' })).toBeNull()
    await user.click(screen.getAllByRole('button', { name: 'File request' })[0])
    expect(open.mock.calls[0][0]).toMatchObject({ kind: 'request', lockKind: true })
  })

  it("the Actions menu movement kind opens nothing for a Deployment viewer, but opens the form for an editor", async () => {
    const user = userEvent.setup()
    renderTracker(false)
    await user.click(screen.getAllByRole('button', { name: 'Actions menu movement' })[0])
    expect(open).not.toHaveBeenCalled()
    cleanup()
    renderTracker(true)
    await user.click(screen.getAllByRole('button', { name: 'Actions menu movement' })[0])
    expect(open.mock.calls[0][0]).toMatchObject({ kind: 'movement', audience: 'admin' })
    expect(open.mock.calls[0][0]).not.toHaveProperty('lockKind')
  })

  it('opens on Needs action, and a chip click writes ?group= shallow (the server never reads it)', async () => {
    const user = userEvent.setup()
    renderTracker(true)
    expect(screen.getByTestId('Needs action: overdue or AWOL unverified')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /On leave/ }))
    const mutate = nav.writeParams.mock.calls[0][0] as (p: URLSearchParams) => void
    const p = new URLSearchParams('missing=1')
    mutate(p)
    expect(p.get('group')).toBe('on-leave')
    expect(p.has('missing')).toBe(false)
    expect(nav.writeParams.mock.calls[0][1]).toEqual({ shallow: true })
  })

  it('keeps ?missing=1 working as an alias for the No record on file group', () => {
    nav.params = new URLSearchParams('missing=1')
    renderTracker(true)
    expect(screen.getByTestId('No record on file')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /No record on file/ })).toHaveAttribute('aria-pressed', 'true')
  })
})

describe('guard movement tracker: phone cards', () => {
  it('a phone picks its own sort; the sort saved on the desktop does not order the cards', async () => {
    // Catches: phone users with no way to sort Out Guards, or a stuck desktop sort silently ordering their cards.
    const user = userEvent.setup()
    const id = 'Needs action: overdue or AWOL unverified'
    renderTracker(true)
    expect(screen.getByTestId(id)).toHaveAttribute('data-sort', 'name:asc') // desktop: the saved sort
    expect(screen.queryByRole('combobox', { name: 'Sort rows' })).toBeNull()
    cleanup()
    nav.isPhone = true
    renderTracker(true)
    expect(screen.getByTestId(id)).toHaveAttribute('data-sort', 'none')
    await user.selectOptions(screen.getByRole('combobox', { name: 'Sort rows' }), 'detachment:desc')
    expect(screen.getByTestId(id)).toHaveAttribute('data-sort', 'detachment:desc')
  })
})
