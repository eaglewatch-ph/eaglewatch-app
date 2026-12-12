// The shared shells render the type selector; a kept-after-sign-out panel (QuickFileToggleContext.formSwitchLocked) disables it.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import FormShell from '@/app/dashboard/admin/deployment/guard-movement/forms/shared/FormShell'
import RequestFormShell from '@/components/guard-requests/forms/RequestFormShell'
import { QuickFileToggleContext } from '@/app/dashboard/admin/deployment/guard-movement/forms/shared/quick-file-toggle-context'
import { RequestFormControlsContext } from '@/components/guard-requests/request-form-controls-context'

vi.mock('@/components/admin/queue-page/GuardThumbnail', () => ({ default: () => null }))

const ctx = (formSwitchLocked: boolean) => ({ node: null, panelProps: { id: 'p' }, formSwitchLocked })
afterEach(cleanup)

describe('type selectors under formSwitchLocked', () => {
  it('movement FormShell: disabled + aria-disabled when locked, enabled otherwise', () => {
    const shell = (
      <FormShell movementType="on_sick_leave" guardName="G" tabs={[]} pending={false} onClose={vi.fn()} onSubmit={vi.fn()}
        availableTypes={[{ value: 'on_sick_leave', label: 'Sick' }]} onTypeChange={vi.fn()} />
    )
    const { unmount } = render(<QuickFileToggleContext.Provider value={ctx(false)}>{shell}</QuickFileToggleContext.Provider>)
    expect(screen.getByRole('combobox')).toHaveProperty('disabled', false)
    unmount()
    render(<QuickFileToggleContext.Provider value={ctx(true)}>{shell}</QuickFileToggleContext.Provider>)
    expect(screen.getByRole('combobox')).toHaveProperty('disabled', true)
    expect(screen.getByRole('combobox').getAttribute('aria-disabled')).toBe('true')
  })

  it('RequestFormShell: disabled + aria-disabled when locked, enabled otherwise', () => {
    const controls = { currentType: 'vacation_leave' as const, availableTypes: [{ value: 'vacation_leave' as const, label: 'Vacation' }], onChangeType: vi.fn() }
    const shell = (
      <RequestFormControlsContext.Provider value={controls}>
        <RequestFormShell title="T" step={1} requestType="vacation_leave" guardId="g" guardName="G" guardCode="c" detachmentLabel="d"
          onClose={vi.fn()} onSubmit={vi.fn()} pending={false} error={null}
          >{{ request: null, detachment: null, guard: null, recommend: null }}</RequestFormShell>
      </RequestFormControlsContext.Provider>
    )
    const { unmount } = render(<QuickFileToggleContext.Provider value={ctx(false)}>{shell}</QuickFileToggleContext.Provider>)
    expect(screen.getByRole('combobox')).toHaveProperty('disabled', false)
    unmount()
    render(<QuickFileToggleContext.Provider value={ctx(true)}>{shell}</QuickFileToggleContext.Provider>)
    expect(screen.getByRole('combobox')).toHaveProperty('disabled', true)
    expect(screen.getByRole('combobox').getAttribute('aria-disabled')).toBe('true')
  })
})
