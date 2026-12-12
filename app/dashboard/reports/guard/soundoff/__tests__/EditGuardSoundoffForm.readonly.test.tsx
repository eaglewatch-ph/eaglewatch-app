import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'

vi.mock('../actions', () => ({ updateGuardSoundoff: vi.fn() }))

import EditGuardSoundoffForm from '../[id]/edit/EditGuardSoundoffForm'

const base = {
  id: 'so-1',
  initialType: 'end',
  initialShift: 'DS',
  initialHours: 8,
  initialDetachmentId: 'det-1',
  submittedAt: '2026-10-01T00:00:00.000Z',
  updatedAt: null,
  guardName: 'Juan Dela Cruz',
  detachments: [{ id: 'det-1', name: 'Store One' }],
  auditHistory: [
    {
      id: 'a1',
      auditedAt: '2026-10-02T01:00:00.000Z',
      priorType: 'start',
      priorShift: 'NS',
      priorHours: null,
      reasonCode: 'incorrect_soundoff_data',
      reasonDetail: null,
      editorName: 'Maria SA',
    },
  ],
}

afterEach(() => cleanup())

describe('EditGuardSoundoffForm view-only mode (supervisor following the DMC "View" link)', () => {
  it('disables every control, shows no Save button, keeps the edit history', () => {
    const { container } = render(<EditGuardSoundoffForm {...base} canEditType readOnly />)

    expect(screen.queryByRole('button', { name: /save changes/i })).toBeNull()
    expect(container.querySelector('button[type="submit"]')).toBeNull()
    expect(screen.getByText(/View only/)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Back' })).toBeInTheDocument()

    // Every native control sits inside the disabled fieldset, so the browser (and
    // jsdom's :disabled) treats each one as disabled.
    const controls = Array.from(container.querySelectorAll('input:not([type="hidden"]), select, textarea, button'))
    expect(controls.length).toBeGreaterThan(0)
    for (const el of controls) expect(el.matches(':disabled')).toBe(true)
    expect(container.querySelector('fieldset')).toBeDisabled()

    expect(screen.getByText('Edit history')).toBeInTheDocument()
    expect(screen.getByText('by Maria SA')).toBeInTheDocument()
  })

  it('stays fully editable with a Save button when readOnly is not set', () => {
    const { container } = render(<EditGuardSoundoffForm {...base} canEditType />)

    expect(screen.getByRole('button', { name: 'Save changes' })).toBeEnabled()
    expect(screen.queryByText(/View only/)).toBeNull()
    expect(screen.getByRole('link', { name: 'Cancel' })).toBeInTheDocument()
    expect(container.querySelector('fieldset')).not.toBeDisabled()
    const hours = container.querySelector('input[name="hours_rendered"]') as HTMLInputElement
    expect(hours.matches(':disabled')).toBe(false)
  })

  // R1-B8: a server refresh that hands the still-mounted form newer values must not move the stale-value baseline it submits: the
  // draft still holds the loaded hours, so a baseline that follows the props would let it write them back over another editor's save.
  it('keeps submitting the values it LOADED when it re-renders with newer props', () => {
    const { container, rerender } = render(<EditGuardSoundoffForm {...base} canEditType />)
    rerender(<EditGuardSoundoffForm {...base} canEditType initialHours={10} initialShift="NS" initialType="start" initialDetachmentId="det-2" />)
    const val = (n: string) => (container.querySelector(`input[name="${n}"]`) as HTMLInputElement).value
    expect(val('expected_hours')).toBe('8')
    expect(val('expected_shift')).toBe('DS')
    expect(val('expected_type')).toBe('end')
    expect(val('expected_detachment_id')).toBe('det-1')
  })
})
