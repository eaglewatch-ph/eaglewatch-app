// app/dashboard/admin/clients/detachments/[id]/idofs/IdofEntryForm.shortcuts.test.tsx
//
// Count-grid shortcuts (per shift: copy Monday to all days / weekdays only),
// the live weekly totals, and how both interact with the preview and dirty flag.
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import IdofEntryForm from './IdofEntryForm'

// The unsaved-changes guard navigates with the app router.
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }))
import { etonPosts } from '@/lib/post-proposals/test-fixtures'
import * as previewModule from './preview'

vi.mock('./preview', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./preview')>()
  return { ...actual, previewIdofChange: vi.fn(actual.previewIdofChange) }
})
vi.mock('@/components/reports/EagerUploader', () => ({ default: () => null }))
vi.mock('@/components/pickers/EmployeePicker', () => ({ default: () => null }))

const TODAY = '2026-09-24'
const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const

afterEach(() => { cleanup(); vi.mocked(previewModule.previewIdofChange).mockClear() })

function renderForm(overrides: Partial<React.ComponentProps<typeof IdofEntryForm>> = {}) {
  const action = vi.fn(async () => ({}))
  const utils = render(
    <IdofEntryForm
      action={action}
      detachmentId="det-1"
      detachmentName="Test Site"
      defaultValues={{ start_date: TODAY }}
      livePosts={etonPosts()}
      ledger={[]}
      todayStr={TODAY}
      previewFailed={false}
      userId="user-1"
      {...overrides}
    />,
  )
  return { ...utils, action, form: utils.container.querySelector('form') as HTMLFormElement }
}

const counts = (container: HTMLElement, shift: 'ds' | 'ns') =>
  DAYS.map((d) => (container.querySelector(`input[name="${d}_${shift}_count"]`) as HTMLInputElement).value)
const input = (day: string, shift: 'day' | 'night') => screen.getByLabelText(`${day} ${shift} shift`) as HTMLInputElement
// The sr-only label's parent carries the visible number.
const weeklyTotal = (title: string) => screen.getByText(`${title} weekly total:`, { exact: false }).parentElement!.textContent
const combined = () => screen.getByText(/^Combined weekly total:/).textContent

describe('IdofEntryForm — count-grid shortcuts', () => {
  it('"Copy Monday to all days" copies Monday into Tue-Sun for that shift only', async () => {
    const { container } = renderForm({ defaultValues: { start_date: TODAY, mon_ds_count: 3, tue_ds_count: 1, sun_ns_count: 7 } })
    await userEvent.click(screen.getByRole('button', { name: 'Copy Monday to all days (Day Shift)' }))
    expect(counts(container, 'ds')).toEqual(['3', '3', '3', '3', '3', '3', '3'])
    // The night shift row is untouched.
    expect(counts(container, 'ns')).toEqual(['0', '0', '0', '0', '0', '0', '7'])
  })

  it('"Weekdays only" copies Monday to Tue-Fri and zeroes Sat/Sun', async () => {
    const { container } = renderForm({ defaultValues: { start_date: TODAY, mon_ns_count: 2, sat_ns_count: 5, sun_ns_count: 5, sat_ds_count: 4 } })
    await userEvent.click(screen.getByRole('button', { name: 'Weekdays only (Night Shift)' }))
    expect(counts(container, 'ns')).toEqual(['2', '2', '2', '2', '2', '0', '0'])
    expect(counts(container, 'ds')).toEqual(['0', '0', '0', '0', '0', '4', '0'])
  })

  it('treats a blank Monday as 0', async () => {
    const { container } = renderForm({ defaultValues: { start_date: TODAY, tue_ds_count: 6 } })
    fireEvent.change(input('Mon', 'day'), { target: { value: '' } })
    await userEvent.click(screen.getByRole('button', { name: 'Copy Monday to all days (Day Shift)' }))
    expect(counts(container, 'ds')).toEqual(['0', '0', '0', '0', '0', '0', '0'])
  })

  it('are type="button" and never submit the form', async () => {
    const { action } = renderForm({ defaultValues: { start_date: TODAY, mon_ds_count: 1 } })
    for (const name of ['Copy Monday to all days (Day Shift)', 'Weekdays only (Day Shift)', 'Copy Monday to all days (Night Shift)', 'Weekdays only (Night Shift)']) {
      const btn = screen.getByRole('button', { name })
      expect(btn).toHaveAttribute('type', 'button')
      await userEvent.click(btn)
    }
    expect(action).not.toHaveBeenCalled()
  })

  it('marks the form dirty even though no input event fired', async () => {
    const { form } = renderForm({ defaultValues: { start_date: TODAY, mon_ds_count: 2 } })
    expect(form).toHaveAttribute('data-dirty', 'false')
    await userEvent.click(screen.getByRole('button', { name: 'Weekdays only (Day Shift)' }))
    expect(form).toHaveAttribute('data-dirty', 'true')
  })

  it('recomputes the preview draft with the new counts', async () => {
    renderForm({ defaultValues: { start_date: TODAY, mon_ds_count: 4 } })
    await screen.findByRole('status')
    vi.mocked(previewModule.previewIdofChange).mockClear()
    await userEvent.click(screen.getByRole('button', { name: 'Weekdays only (Day Shift)' }))
    const calls = vi.mocked(previewModule.previewIdofChange).mock.calls
    expect(calls.length).toBeGreaterThan(0)
    const draft = calls[calls.length - 1][0].draft as unknown as Record<string, number>
    expect([draft.mon_ds_count, draft.fri_ds_count, draft.sat_ds_count, draft.sun_ds_count]).toEqual([4, 4, 0, 0])
  })

  it('are disabled on a read-only (report-owned) row', () => {
    renderForm({ editingId: 'row-1', defaultValues: { start_date: TODAY, augmentation_report_id: 'rep-1' } })
    for (const name of ['Copy Monday to all days (Day Shift)', 'Weekdays only (Day Shift)', 'Copy Monday to all days (Night Shift)', 'Weekdays only (Night Shift)']) {
      expect(screen.getByRole('button', { name })).toBeDisabled()
    }
  })
})

describe('IdofEntryForm — weekly totals', () => {
  it('shows per-shift and combined totals from the saved counts on mount', () => {
    renderForm({ defaultValues: { start_date: TODAY, mon_ds_count: 2, tue_ds_count: 3, mon_ns_count: 1 } })
    expect(weeklyTotal('Day Shift')).toContain('5')
    expect(weeklyTotal('Night Shift')).toContain('1')
    expect(combined()).toBe('Combined weekly total: 6 (Day 5 + Night 1)')
  })

  it('updates live as counts are typed', async () => {
    renderForm()
    expect(combined()).toBe('Combined weekly total: 0 (Day 0 + Night 0)')
    fireEvent.change(input('Wed', 'day'), { target: { value: '4' } })
    fireEvent.change(input('Sat', 'night'), { target: { value: '2' } })
    expect(weeklyTotal('Day Shift')).toMatch(/4$/)
    expect(weeklyTotal('Night Shift')).toMatch(/2$/)
    expect(combined()).toBe('Combined weekly total: 6 (Day 4 + Night 2)')
  })

  it('follows the shortcuts', async () => {
    renderForm({ defaultValues: { start_date: TODAY, mon_ds_count: 3 } })
    await userEvent.click(screen.getByRole('button', { name: 'Copy Monday to all days (Day Shift)' }))
    expect(weeklyTotal('Day Shift')).toMatch(/21$/)
    await userEvent.click(screen.getByRole('button', { name: 'Weekdays only (Day Shift)' }))
    expect(weeklyTotal('Day Shift')).toMatch(/15$/)
    expect(combined()).toBe('Combined weekly total: 15 (Day 15 + Night 0)')
  })

  it('shows the saved totals on a read-only row', () => {
    renderForm({ editingId: 'row-1', defaultValues: { start_date: TODAY, mon_ds_count: 2, augmentation_report_id: 'rep-1' } })
    expect(within(document.body).getByText(/^Combined weekly total:/).textContent).toBe('Combined weekly total: 2 (Day 2 + Night 0)')
  })
})
