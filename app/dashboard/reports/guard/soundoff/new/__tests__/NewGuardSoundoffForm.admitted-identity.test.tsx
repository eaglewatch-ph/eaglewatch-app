import 'fake-indexeddb/auto'
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react'
import { _resetOfflineDBForTests, idbClear, openOfflineDB } from '@/lib/offline/idb'
import { putCachedIdentity, type CachedIdentity } from '@/lib/offline/identity'
import type { LocalSession } from '@/lib/offline/local-session'

// The form reads the cached identity for its offline prescribed-hours map. On a shared phone
// that record can belong to the previous user: it must be applied only when the cookie, read
// now, names the user stamped on it. The real identity module and IndexedDB run here; only the
// cookie read is controlled.
const session = vi.hoisted(() => ({ current: { kind: 'user', id: 'A' } as LocalSession }))
vi.mock('@/lib/offline/local-session', () => ({ localSessionUser: () => session.current }))
vi.mock('@/lib/offline/use-online-status', () => ({ isOnline: () => false, useOnlineStatus: () => false }))

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('../../actions', () => ({ deleteGuardSoundoff: vi.fn() }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('@/lib/offline/submit-with-offline-fallback', () => ({
  submitWithOfflineFallback: async (opts: { online: () => Promise<void> }) => { await opts.online(); return { queued: false } },
}))
vi.mock('@/lib/use-is-super-admin', () => ({ useIsSuperAdmin: () => true }))
vi.mock('@/lib/monitoring/use-submit-telemetry', () => ({
  useSubmitTelemetry: () => () => ({ set: vi.fn(), flush: vi.fn() }),
}))
vi.mock('@/lib/forms/use-controlled-draft', () => ({
  useControlledDraft: () => ({ restored: null, restoredAt: null, clear: vi.fn() }),
}))
vi.mock('@/components/reports/LocationCapture', () => ({ default: () => null }))
vi.mock('@/components/reports/EagerUploader', () => ({ default: () => null }))
vi.mock('@/components/reports/DetachmentPicker', () => ({
  default: ({ name, selectedId }: { name: string; selectedId: string }) => (
    <input aria-label="Detachment" name={name} value={selectedId} readOnly />
  ),
}))

import NewGuardSoundoffForm from '../NewGuardSoundoffForm'

const identityFor = (userId: string): CachedIdentity => ({
  userId, employeeId: 'e1', employeeType: 'guard', fullName: 'Synthetic Guard', guardCode: null,
  detachmentId: 'd1', detachmentName: 'Synthetic Site', shift: 'DS', roles: ['guard'],
  prescribedHours: { d1: { prescribed_ds: 8, prescribed_ns: 8 } }, assignedDetachments: null, seededAt: 1,
})

const ui = () => (
  <NewGuardSoundoffForm
    action={vi.fn()}
    openStartTime={null}
    staleStartLabel={null}
    detachments={[]}
    defaultDetachmentId="d1"
    userId="A"
    nowMs={Date.parse('2026-10-06T04:00:00Z')}
  />
)

async function fileTwelveHours() {
  const { container } = render(ui())
  // let the identity read settle before the guard types
  await act(async () => { await new Promise((r) => setTimeout(r, 60)) })
  fireEvent.click(screen.getByLabelText('End of Duty'))
  fireEvent.click(screen.getByLabelText(/Day Shift/))
  fireEvent.change(container.querySelector<HTMLInputElement>('input[name="hours_rendered"]')!, { target: { value: '12' } })
  await act(async () => { await new Promise((r) => setTimeout(r, 60)) })
}

beforeEach(async () => {
  _resetOfflineDBForTests()
  await openOfflineDB()
  await idbClear('meta')
  session.current = { kind: 'user', id: 'A' }
})
afterEach(() => cleanup())

describe('NewGuardSoundoffForm cached identity admission', () => {
  it('applies the cached prescribed hours when the cookie names the stamped user (control)', async () => {
    await putCachedIdentity(identityFor('A'))
    await fileTwelveHours()
    expect(screen.getByText(/Exceeds prescribed 8 hrs/)).toBeTruthy()
  })

  it("with A's identity cached and cookie B the cached prescribed hours are not applied", async () => {
    await putCachedIdentity(identityFor('A'))
    session.current = { kind: 'user', id: 'B' }
    await fileTwelveHours()
    expect(screen.queryByText(/Exceeds prescribed/)).toBeNull()
  })

  it('an unknown cookie applies nothing either', async () => {
    await putCachedIdentity(identityFor('A'))
    session.current = { kind: 'unknown' }
    await fileTwelveHours()
    expect(screen.queryByText(/Exceeds prescribed/)).toBeNull()
  })
})
