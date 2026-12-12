// adminSubmitMovement / createAOLikeMovement (and the request actions) no longer
// revalidatePath(), so QuickFileModal.handleSubmitted's router.refresh() is the ONLY
// repaint after a quick-file submit. Pin it: exactly one refresh per submit, with the
// surface's own onSubmitted called with the result.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { resetSafeRefresh, stubPing } from '@/__tests__/helpers/safe-refresh'

const refresh = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))

// The panels own the typed forms (heavy, covered elsewhere). Stand in for them with a
// button that reports a successful submit the way the real panels do.
vi.mock('../MovementPanel', () => ({
  default: ({ onSubmitted }: { onSubmitted: (r: { ok: boolean; id?: string }) => void }) => (
    <button onClick={() => onSubmitted({ ok: true, id: 'mv-1' })}>submit-movement</button>
  ),
}))
vi.mock('../RequestPanel', () => ({
  default: ({ onSubmitted }: { onSubmitted: (r: { ok: boolean }) => void }) => (
    <button onClick={() => onSubmitted({ ok: true })}>submit-request</button>
  ),
}))
vi.mock('../Doc201FilingCallout', () => ({ default: () => null }))
vi.mock('@/components/deployment/FileForGuardModal', () => ({
  default: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

import QuickFileModal from '../QuickFileModal'
import type { QuickFileRequestInput } from '../types'

const guard = {
  id: 'g1', full_name: 'Dela Cruz, Juan', guard_code: 'G-1', status: 'on_duty',
  detachment_id: 'd1', position: 'SG',
} as never

function req(over: Partial<QuickFileRequestInput> = {}): QuickFileRequestInput {
  return { kind: 'movement', audience: 'admin', scope: { mode: 'admin' }, guard, ...over }
}

beforeEach(() => { refresh.mockReset(); stubPing() }) // handleSubmitted repaints through useSafeRefresh: probe first, refresh lands a tick later
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

describe('QuickFileModal — repaint after a submit', () => {
  it('movement submit: calls the surface onSubmitted with the result and refreshes exactly once', async () => {
    const onSubmitted = vi.fn()
    render(<QuickFileModal userId="u1" req={req({ onSubmitted })} onClose={vi.fn()} />)
    fireEvent.click(screen.getByText('submit-movement'))
    expect(onSubmitted).toHaveBeenCalledTimes(1)
    expect(onSubmitted).toHaveBeenCalledWith({ ok: true, id: 'mv-1' })
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('request submit: refreshes exactly once', async () => {
    render(<QuickFileModal userId="u1" req={req({ kind: 'request' })} onClose={vi.fn()} />)
    fireEvent.click(screen.getByText('submit-request'))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('a surface with no onSubmitted still refreshes', async () => {
    render(<QuickFileModal userId="u1" req={req()} onClose={vi.fn()} />)
    fireEvent.click(screen.getByText('submit-movement'))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('does not refresh just from opening', () => {
    render(<QuickFileModal userId="u1" req={req()} onClose={vi.fn()} />)
    expect(refresh).not.toHaveBeenCalled()
  })
})
