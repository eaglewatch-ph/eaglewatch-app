import { beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useEffect } from 'react'
import RankedSection from './RankedSection'
import type { RankedDetachmentRow } from './queries'

// A pack button that reports busy on click and "aborts its render" when it unmounts, like the real ChasePackButton (abort on unmount).
const h = vi.hoisted(() => ({ aborted: vi.fn() }))
vi.mock('../ChasePackButton', () => ({
  default: function MockPack(p: { label: string; onBusyChange?: (busy: boolean) => void }) {
    useEffect(() => () => h.aborted(p.label), [p.label])
    return (
      <span>
        <button type="button" onClick={() => p.onBusyChange?.(true)}>{p.label}</button>
        {p.label === 'Medical only' && <button type="button" onClick={() => p.onBusyChange?.(false)}>Finish render</button>}
      </span>
    )
  },
}))
vi.mock('@/components/dashboard/ListExportMenu', () => ({ ListExportMenu: () => null }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/dashboard/admin/deployment/expiring-files',
  useSearchParams: () => new URLSearchParams(''),
}))

const ROWS: RankedDetachmentRow[] = [
  { detachmentId: '00000000-0000-4000-8000-000000000001', detachmentName: 'Alpha', expiredDocs: 3, guardsAffected: 2, worstDaysOverdue: 4, perType: { nbi_clearance: 3 } },
]

beforeEach(() => { cleanup(); h.aborted.mockClear(); localStorage.clear(); window.history.replaceState(null, '', '/') })

describe('Downloads menu while a pack renders (R1-F1)', () => {
  it('Escape and the trigger do NOT close the menu (so the render is not aborted) and the trigger keeps its spinner; they work again once it finished', async () => {
    const user = userEvent.setup()
    render(<RankedSection rows={ROWS} selectedId={null} onSelect={vi.fn()} typeIdByKey={{}} />)
    const trigger = screen.getByRole('button', { name: 'Downloads' })
    await user.click(trigger)
    const menu = await screen.findByRole('dialog', { name: 'Download chase packs' })
    await user.click(within(menu).getByRole('button', { name: 'Medical only' }))
    expect(trigger).toHaveAttribute('aria-busy', 'true')

    await user.keyboard('{Escape}')
    expect(screen.getByRole('dialog', { name: 'Download chase packs' })).toBeInTheDocument()
    await user.click(trigger)
    expect(screen.getByRole('dialog', { name: 'Download chase packs' })).toBeInTheDocument()
    expect(h.aborted).not.toHaveBeenCalled()
    expect(trigger).toHaveAttribute('aria-busy', 'true')

    fireEvent.click(screen.getByRole('button', { name: 'Finish render' }))
    expect(trigger).toHaveAttribute('aria-busy', 'false')
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog', { name: 'Download chase packs' })).toBeNull()
  })
})
