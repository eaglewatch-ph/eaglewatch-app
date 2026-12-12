// A return the roster import filed (isSystemFiledImportReturn) keeps its status, type and detachment: the server and a DB trigger
// refuse any change, and this is the UI side — the detail page's edit panel must not offer one (D7h). Any other row is unchanged.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }))
vi.mock('@/app/dashboard/admin/deployment/guard-movement/actions', () => ({
  updateMovementReport: vi.fn(),
  updateMovementTypedFields: vi.fn(),
}))
vi.mock('@/app/dashboard/admin/deployment/guard-movement/transition-dispatch', () => ({ dispatchMovementTransition: vi.fn() }))
// Stub typed form: stands for the AO form, which has its own type/detachment fields and Save button.
vi.mock('@/lib/movements/form-registry', () => ({
  MOVEMENT_FORM_REGISTRY: { assignment_order: () => <div>Typed AO form</div>, on_duty_borrowed: () => <div>Typed AO form</div> },
}))

import AdminEditPanel from '../AdminEditPanel'
import { SYSTEM_FILED_IMPORT_RETURN_REFUSAL } from '@/lib/movements/system-filed'

afterEach(cleanup)

const audit = {
  submittedAt: '2026-10-01T00:00:00Z', submittedByName: 'System', submittedByIsAdmin: false,
  reviewedAt: null, reviewedByName: null, reviewedByIsAdmin: false,
  editedAt: null, editedByName: null, editedByIsAdmin: false,
}

function renderPanel(opts: { importReturn?: boolean; type?: string; status?: string } = {}) {
  const movement_type = opts.type ?? 'assignment_order'
  return render(
    <AdminEditPanel userId="u1"
      id="m1"
      importReturn={opts.importReturn}
      initial={{
        movement_type, detachment_id: 'd1', effective_date: '2026-10-01', expected_return: null,
        notes: 'Auto-filed by roster reseed — sheet moved status on_leave → on_duty', reviewer_notes: null,
        review_status: opts.status ?? 'acknowledged', applied_to_status: true,
      }}
      fullRow={{ guard_id: 'g1', movement_type }}
      detachments={[{ id: 'd1', name: 'Det 1' }, { id: 'd2', name: 'Det 2' }]}
      guardMeta={{ full_name: 'G One', guard_code: 'G1', position: 'SG', status: 'on_duty' }}
      supervisorName="System"
      createdAt="2026-10-01T00:00:00Z"
      audit={audit}
    />,
  )
}

describe('AdminEditPanel — a roster-import return', () => {
  for (const type of ['assignment_order', 'on_duty_borrowed']) {
    for (const status of ['acknowledged', 'pending']) {
      it(`offers no status, type or detachment change (${type}, ${status})`, () => {
        renderPanel({ importReturn: true, type, status })
        expect(screen.getByText(SYSTEM_FILED_IMPORT_RETURN_REFUSAL)).toBeInTheDocument()
        // no review-status select (only the current status is shown, as text)
        expect(screen.queryByRole('combobox', { name: /status/i })).toBeNull()
        // the typed AO form (type + detachment + its own Save) is not used; the basic fields are all disabled
        expect(screen.queryByText('Typed AO form')).toBeNull()
        const selects = screen.getAllByRole('combobox') as HTMLSelectElement[]
        expect(selects.length).toBeGreaterThan(0)
        for (const s of selects) expect(s.disabled).toBe(true)
        expect(screen.queryByRole('button', { name: /Save Changes/ })).toBeNull()
      })
    }
  }

  it('still shows the row\'s current status as text', () => {
    renderPanel({ importReturn: true })
    expect(screen.getByText('Status')).toBeInTheDocument()
    expect(screen.getByText('Acknowledged')).toBeInTheDocument()
  })

  it('leaves every other row alone: a pending AO keeps its status select, typed form and Save', () => {
    renderPanel({ importReturn: false, status: 'pending' })
    expect(screen.queryByText(SYSTEM_FILED_IMPORT_RETURN_REFUSAL)).toBeNull()
    expect(screen.getByText('Typed AO form')).toBeInTheDocument()
    const status = screen.getByRole('combobox') as HTMLSelectElement
    expect(status.disabled).toBe(false)
    expect(screen.getByRole('button', { name: /Save Changes/ })).toBeInTheDocument()
  })
})
