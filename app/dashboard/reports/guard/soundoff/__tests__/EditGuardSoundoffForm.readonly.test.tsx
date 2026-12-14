import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, cleanup, fireEvent } from '@testing-library/react'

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

describe('EditGuardSoundoffForm own End window (#3342)', () => {
  const withPrescribed = { ...base, detachments: [{ id: 'det-1', name: 'Store One', prescribed_ds: 8, prescribed_ns: 8 }] }

  // Catches: a locked End still offering Save, or the SA line going missing (the guard would not know what to do).
  it('a locked End is view-only with the fixed SA sentence and no Save', () => {
    const { container } = render(<EditGuardSoundoffForm {...withPrescribed} readOnly lockNote="This End of Duty is locked. Ask your SA to correct it." />)
    expect(screen.getByText('This End of Duty is locked. Ask your SA to correct it.')).toBeInTheDocument()
    expect(container.querySelector('button[type="submit"]')).toBeNull()
    expect(container.querySelector('fieldset')).toBeDisabled()
  })

  // Catches: a guard raising the hours inside the window with no extension question (the original hole), or the window not being shown.
  it('an open window shows the until-time, and hours past the prescribed ask for a required reason', () => {
    const { container } = render(<EditGuardSoundoffForm {...withPrescribed} windowEndsAt="2026-10-01T00:30:00.000Z" />)
    expect(screen.getByText(/You can change this until/)).toBeInTheDocument()
    expect(container.querySelector('textarea[name="extension_reason"]')).toBeNull()
    fireEvent.change(container.querySelector('input[name="hours_rendered"]') as HTMLInputElement, { target: { value: '12' } })
    const reason = container.querySelector('textarea[name="extension_reason"]') as HTMLTextAreaElement
    expect(reason).not.toBeNull()
    expect(reason.required).toBe(true)
    fireEvent.change(container.querySelector('input[name="hours_rendered"]') as HTMLInputElement, { target: { value: '6' } })
    expect(container.querySelector('textarea[name="undertime_reason"]')).not.toBeNull()
  })

  // R1-S1. Catches: a guard writing an extension explanation at 10 h, then changing to 6 h, and the required undertime question arriving already
  // filled with that explanation (it satisfies `required` without the guard writing anything), and the drafts being lost when switching back.
  it('keeps the extension and undertime explanations apart when the hours change direction', () => {
    const { container } = render(<EditGuardSoundoffForm {...withPrescribed} windowEndsAt="2026-10-01T00:30:00.000Z" />)
    const hours = container.querySelector('input[name="hours_rendered"]') as HTMLInputElement
    fireEvent.change(hours, { target: { value: '10' } })
    fireEvent.change(container.querySelector('textarea[name="extension_reason"]') as HTMLTextAreaElement, { target: { value: 'Relief was late' } })
    fireEvent.change(hours, { target: { value: '6' } })
    expect((container.querySelector('textarea[name="undertime_reason"]') as HTMLTextAreaElement).value).toBe('')
    fireEvent.change(hours, { target: { value: '10' } })
    expect((container.querySelector('textarea[name="extension_reason"]') as HTMLTextAreaElement).value).toBe('Relief was late')
  })
})

describe('EditGuardSoundoffForm admin correction reason (#3342)', () => {
  // Catches: an admin changing an End with nowhere to say why (the database refuses a material End change with no reason, and a made-up code is a false audit entry).
  it('admin mode shows the reason select only once an End change is made', () => {
    const { container } = render(<EditGuardSoundoffForm {...base} canEditType />)
    expect(container.querySelector('select[name="edit_reason_code"]')).toBeNull()
    fireEvent.change(container.querySelector('input[name="hours_rendered"]') as HTMLInputElement, { target: { value: '9' } })
    const select = container.querySelector('select[name="edit_reason_code"]') as HTMLSelectElement
    expect(select).not.toBeNull()
    expect(select.required).toBe(true)
    expect(container.querySelector('textarea[name="edit_reason_detail"]')).not.toBeNull()
    fireEvent.change(container.querySelector('input[name="hours_rendered"]') as HTMLInputElement, { target: { value: '8' } })
    expect(container.querySelector('select[name="edit_reason_code"]')).toBeNull()
  })
  it('a Start edit in admin mode (no End involved) asks for no reason', () => {
    const { container } = render(<EditGuardSoundoffForm {...base} initialType="start" initialHours={null} canEditType />)
    fireEvent.click(container.querySelector('input[name="shift"][value="NS"]') as HTMLInputElement)
    expect(container.querySelector('select[name="edit_reason_code"]')).toBeNull()
  })
})
