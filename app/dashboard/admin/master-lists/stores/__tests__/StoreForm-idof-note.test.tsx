// The store edit form tells the editor which source decides the store's guard counts (CLAUDE.md invariant #3): the IDOF when
// the store carries any IDOF requirement, else the saved static counts. New-store callers pass nothing: no note.
import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }), usePathname: () => '/x' }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }))
vi.mock('../../store-types/StoreTypeCombobox', () => ({ default: () => null }))
vi.mock('@/components/master-lists/WeeklyScheduleGrid', () => ({ default: () => null }))

import StoreForm from '../StoreForm'

const renderForm = (props: Partial<React.ComponentProps<typeof StoreForm>>) =>
  render(
    <StoreForm
      action={async () => ({})} clients={[]} storeTypes={[]} batches={[]}
      defaultValues={{ ds_count: 1, ns_count: 1 }} {...props}
    />,
  )

describe('StoreForm IDOF note', () => {
  it('covered store: shows the IDOF counts, says the saved counts are unused, and flags a difference', () => {
    renderForm({ idofToday: { ds: 0, ns: 1, covers: true } })
    expect(screen.getByText(/IDOF today: 0 DS \/ 1 NS\. These saved counts are not used for this store; its permanent IDOF is the source\./)).toBeTruthy()
    expect(screen.getByText('Saved counts differ from the IDOF.')).toBeTruthy()
  })
  it('covered store whose saved counts match: no difference line', () => {
    renderForm({ idofToday: { ds: 1, ns: 1, covers: true } })
    expect(screen.queryByText('Saved counts differ from the IDOF.')).toBeNull()
  })
  it('store with no permanent IDOF: says the saved counts are used', () => {
    renderForm({ idofToday: { ds: 0, ns: 0, covers: false } })
    expect(screen.getByText("No permanent IDOF: these saved counts (plus any live temporary augmentation or reduction) are used as the store's guard counts.")).toBeTruthy()
    expect(screen.queryByText('Saved counts differ from the IDOF.')).toBeNull()
  })
  it('no idofToday (new store): no note', () => {
    renderForm({})
    expect(screen.queryByTestId('idof-count-note')).toBeNull()
  })
})
