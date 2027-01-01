// The `<fieldset disabled={!canEdit}>` write gate disables every native form
// control under it. These tests pin the read-only affordances that must stay
// live inside such a region, and the write popovers that must not open there.
// Each renders the component inside `<fieldset disabled>`, exactly as the
// gated pages do.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { render, screen, fireEvent, act } from '@testing-library/react'

// GuardSlotCell re-reads through the router after a rejected write.
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }))
const loadWorklist = vi.fn()
vi.mock('@/app/dashboard/admin/master-lists/_shared/slot-linking-actions', () => ({
  loadWorklist: () => loadWorklist(),
  linkSlot: vi.fn(), linkSlotsBulk: vi.fn(), linkTempOut: vi.fn(), revalidateManpowerPaths: vi.fn(),
}))
vi.mock('@/app/dashboard/admin/master-lists/_shared/slot-actions', () => ({
  saveSlot: vi.fn(), clearSlot: vi.fn(), moveSlot: vi.fn(), getSlotHistory: vi.fn(), getRecentStarters: vi.fn(async () => []),
}))
vi.mock('@/app/dashboard/admin/master-lists/stores/duty-actions', () => ({ saveDutyShift: vi.fn() }))
vi.mock('@/app/dashboard/admin/clients/detachments/[id]/idofs/actions', () => ({ matchIdofHours: vi.fn() }))

import { ungatedButtonProps, isInDisabledFieldset } from '@/lib/ui/fieldset-gate'
import CollapsibleSection from '@/app/dashboard/supervisors-portal/roster/CollapsibleSection'
import PhotoLightbox from '@/components/PhotoLightbox'
import UnlinkedSlotsSection from '@/app/dashboard/admin/master-lists/stores/UnlinkedSlotsSection'
import GuardSlotCell from '@/app/dashboard/admin/master-lists/_shared/GuardSlotCell'
import { UndoRedoProvider } from '@/app/dashboard/admin/master-lists/_shared/UndoRedoProvider'
import { DutyDsCell } from '@/app/dashboard/admin/master-lists/stores/DutyCells'

function Locked({ locked = true, children }: { locked?: boolean; children: React.ReactNode }) {
  return <fieldset disabled={locked}>{children}</fieldset>
}

beforeEach(() => {
  loadWorklist.mockReset()
  try { localStorage.clear() } catch { /* jsdom */ }
})

describe('ungatedButtonProps / isInDisabledFieldset', () => {
  it('a span with ungatedButtonProps stays operable inside a disabled fieldset', () => {
    const onPress = vi.fn()
    render(<Locked><span {...ungatedButtonProps(onPress)}>View</span></Locked>)
    const b = screen.getByRole('button', { name: 'View' })
    expect(b).not.toBeDisabled()
    fireEvent.click(b)
    fireEvent.keyDown(b, { key: 'Enter' })
    fireEvent.keyDown(b, { key: ' ' })
    expect(onPress).toHaveBeenCalledTimes(3)
  })

  it('ignores keys bubbling up from a nested control', () => {
    const onPress = vi.fn()
    render(<span {...ungatedButtonProps(onPress)}>Header <input aria-label="inner" /></span>)
    fireEvent.keyDown(screen.getByLabelText('inner'), { key: 'Enter' })
    expect(onPress).not.toHaveBeenCalled()
  })

  it('isInDisabledFieldset reads the nearest gate', () => {
    render(
      <>
        <Locked><p>in</p></Locked>
        <Locked locked={false}><p>open</p></Locked>
        <p>out</p>
      </>,
    )
    expect(isInDisabledFieldset(screen.getByText('in'))).toBe(true)
    expect(isInDisabledFieldset(screen.getByText('open'))).toBe(false)
    expect(isInDisabledFieldset(screen.getByText('out'))).toBe(false)
  })
})

describe('CollapsibleSection (Supervisor profile: Screening / Compliance / Training)', () => {
  it('the header toggles inside a disabled fieldset; the body stays gated', () => {
    render(
      <Locked>
        <CollapsibleSection id="t.sec" title="Screening"><input aria-label="field" /></CollapsibleSection>
      </Locked>,
    )
    const header = screen.getByRole('button', { name: /screening/i })
    expect(header).not.toBeDisabled()
    expect(header).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByLabelText('field')).toBeDisabled()
    fireEvent.click(header)
    expect(header).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByLabelText('field')).toBeNull()
    fireEvent.keyDown(header, { key: 'Enter' })
    expect(header).toHaveAttribute('aria-expanded', 'true')
  })
})

describe('PhotoLightbox (DAR evidence photos)', () => {
  it('opens inside a disabled fieldset, and its Close button is live', () => {
    render(
      <Locked>
        <PhotoLightbox src="/p.jpg" alt="evidence">{/* eslint-disable-next-line @next/next/no-img-element */}<img src="/t.jpg" alt="thumb" /></PhotoLightbox>
      </Locked>,
    )
    const trigger = screen.getByRole('button', { name: /view full photo/i })
    expect(trigger).not.toBeDisabled()
    fireEvent.click(trigger)
    const close = screen.getByRole('button', { name: /close/i })
    expect(close).not.toBeDisabled()
    fireEvent.click(close)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('opens from the keyboard', () => {
    render(<PhotoLightbox src="/p.jpg">thumb</PhotoLightbox>)
    fireEvent.keyDown(screen.getByRole('button', { name: /view full photo/i }), { key: 'Enter' })
    expect(screen.getByRole('dialog')).toBeInTheDocument()
  })
})

describe('UnlinkedSlotsSection (Master Lists > Stores)', () => {
  it('read-only: Review opens the worklist, the Link/Clear controls are disabled', async () => {
    loadWorklist.mockResolvedValue({ ok: true, rows: [{
      kind: 'slot', rowId: 'd1:1', detachmentId: 'd1', slotNumber: 1, tempOutId: null,
      storeName: 'McDo A', clientName: 'McDonalds', typedName: 'Juan', typedPhone: null,
      tier: 'none', candidates: [],
    }] })
    render(<UnlinkedSlotsSection initialCount={1} autoExpand={false} guardOptions={[]} readOnly />)
    const toggle = screen.getByRole('button', { name: /typed guard name/i })
    expect(toggle).not.toBeDisabled()
    await act(async () => { fireEvent.click(toggle) })
    expect(loadWorklist).toHaveBeenCalled()
    expect(await screen.findByText('McDo A', { exact: false })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /clear/i })).toBeDisabled()
  })
})

describe('write popovers opened by a clickable cell', () => {
  const slot = (
    <GuardSlotCell detachmentId="d1" slotNumber={1} guardName="Juan" guardPhone={null}
      employeeId={null} isReliever={false} guardOptions={[]} mode="tile" canEdit canMoveToReliever />
  )

  it('GuardSlotCell: does not open its editor inside a disabled fieldset', () => {
    render(<UndoRedoProvider><Locked>{slot}</Locked></UndoRedoProvider>)
    expect(screen.getByRole('button', { name: /Slot 1.*Juan/ })).toBeDisabled()
    fireEvent.click(screen.getByText('Juan'))
    expect(screen.queryByRole('button', { name: /save/i })).toBeNull()
  })

  it('GuardSlotCell: editors still open it, and Escape closes it', () => {
    render(<UndoRedoProvider><Locked locked={false}>{slot}</Locked></UndoRedoProvider>)
    fireEvent.click(screen.getByText('Juan'))
    expect(screen.getByRole('button', { name: /save/i })).toBeInTheDocument()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('button', { name: /save/i })).toBeNull()
  })

  const duty = (
    <table><tbody><tr>
      <DutyDsCell detachmentId="d1" shift="ds" start="06:00" end="18:00" derivedLabel="—" canEdit />
    </tr></tbody></table>
  )

  it('DutyDsCell: does not open its editor inside a disabled fieldset', () => {
    render(<Locked>{duty}</Locked>)
    expect(screen.getByRole('button', { name: /Day shift.*6AM - 6PM/ })).toBeDisabled()
    fireEvent.click(screen.getByText("6AM - 6PM"))
    expect(screen.queryByText('Day shift')).toBeNull()
  })

  it('DutyDsCell: editors still open it, and Escape closes it', () => {
    render(<Locked locked={false}>{duty}</Locked>)
    fireEvent.click(screen.getByText("6AM - 6PM"))
    expect(screen.getByText('Day shift')).toBeInTheDocument()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByText('Day shift')).toBeNull()
  })
})

describe('gated pages keep read affordances out of the fieldset', () => {
  const src = (rel: string) => readFileSync(resolve(__dirname, '../../..', rel), 'utf8')

  it('Master Lists > Stores passes the gate INTO UnlinkedSlotsSection', () => {
    const page = src('app/dashboard/admin/master-lists/stores/page.tsx')
    const m = page.match(/<UnlinkedSlotsSection\b[^>]*\/>/)
    expect(m?.[0]).toMatch(/readOnly=\{!canEdit\}/)
    const before = page.slice(0, m!.index)
    const depth = (before.match(/<fieldset\b/g) ?? []).length - (before.match(/<\/fieldset>/g) ?? []).length
    expect(depth).toBe(0)
  })

  it.each([
    'app/dashboard/reports/securityassistant/mcdonalds/manpower/page.tsx',
    'app/dashboard/reports/securityassistant/planet-sports/manpower/page.tsx',
  ])('%s: "+ Add Branch" shows only to Clients editors', (rel) => {
    const page = src(rel)
    const i = page.indexOf('+ Add Branch')
    expect(i).toBeGreaterThan(-1)
    expect(page.slice(Math.max(0, i - 600), i)).toMatch(/\{canEditSection\(adminAccess, 'clients'\) && clientId && \(/)
  })
})
