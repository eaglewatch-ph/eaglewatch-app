// app/dashboard/admin/clients/detachments/[id]/idofs/IdofEntryForm.layout.test.tsx
//
// Desktop layout: the preview and the paper-trail checklist live in ONE sticky
// right column at lg+ and stack in the original order below lg. jsdom has no
// layout engine, so this pins the structure (a single instance of each, the
// classes that place them) rather than pixels; the browser check covers those.
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { dialog } from '@/__tests__/helpers/confirm-dialog'
import { afterEach, describe, expect, it, vi } from 'vitest'
import IdofEntryForm from './IdofEntryForm'
import { etonPosts } from '@/lib/post-proposals/test-fixtures'

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }))
vi.mock('./actions', () => ({ findIdofNumberMatches: vi.fn(async () => ({ foreign: [], foreignTotal: 0, local: [], localTotal: 0 })) }))
vi.mock('@/components/reports/EagerUploader', () => ({ default: () => null }))
vi.mock('@/components/pickers/EmployeePicker', () => ({ default: () => null }))

const TODAY = '2026-09-24'
afterEach(cleanup)

function renderForm(overrides: Partial<React.ComponentProps<typeof IdofEntryForm>> = {}) {
  const utils = render(
    <IdofEntryForm
      action={vi.fn(async () => ({}))}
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
  return { ...utils, form: utils.container.querySelector('form') as HTMLFormElement }
}
const checklists = () => screen.queryAllByRole('region', { name: 'Paper trail checklist' })
// The right-hand column is the form child that holds the checklist.
const sideColumn = (form: HTMLFormElement) => checklists()[0].parentElement as HTMLElement

describe('IdofEntryForm — desktop layout', () => {
  it('lays the form out as a two-column grid at lg and up, and a single stack below', () => {
    const { form } = renderForm()
    const cls = form.className
    expect(cls).toContain('flex flex-col')
    expect(cls).toContain('lg:grid')
    expect(cls).toContain('lg:grid-cols-[minmax(0,48rem)_minmax(16rem,24rem)]')
    expect(cls).toContain('lg:items-start')
  })

  it('renders exactly one checklist and one preview, both in one sticky right column', () => {
    const { form } = renderForm({ previewFailed: true })
    expect(checklists()).toHaveLength(1)
    expect(screen.getAllByText(/Couldn.t load the posts comparison/)).toHaveLength(1)
    const side = sideColumn(form)
    expect(side.parentElement).toBe(form)
    expect(within(side).getByText(/Couldn.t load the posts comparison/)).toBeInTheDocument()
    expect(side).toContainElement(checklists()[0])
    for (const c of ['contents', 'lg:block', 'lg:col-start-2', 'lg:sticky', 'lg:top-4', 'lg:max-h-[calc(100dvh-2rem)]', 'lg:overflow-y-auto']) {
      expect(side.className.split(/\s+/)).toContain(c)
    }
  })

  it('keeps the paused note in the same single right column', () => {
    const { form } = renderForm({
      editingId: 'row-1',
      defaultValues: { start_date: '2026-09-01', post_type: 'permanent', end_date: '2023-12-31', synthetic_end_date: true },
    })
    const note = screen.getByText(/Preview paused/)
    expect(screen.getAllByText(/Preview paused/)).toHaveLength(1)
    expect(sideColumn(form)).toContainElement(note)
  })

  it('has no duplicated ids anywhere in the form', () => {
    const { container } = renderForm()
    const ids = Array.from(container.querySelectorAll('[id]')).map((el) => el.id)
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('stacks below lg as: details+counts, preview, remarks/paper trail/photos, checklist, Save', () => {
    const { form } = renderForm({ previewFailed: true })
    const kids = Array.from(form.children) as HTMLElement[]
    const order = (el: HTMLElement) => Number(/(?:^|\s)order-(\d)(?:\s|$)/.exec(el.className)?.[1] ?? 0)
    const side = sideColumn(form)
    const preview = side.children[0] as HTMLElement
    const checklist = checklists()[0]
    const details = kids.find((k) => k.tagName === 'FIELDSET' && k.querySelector('[name="post_assignment"]'))!
    const remarks = kids.find((k) => k.tagName === 'FIELDSET' && k.querySelector('[name="remarks"]'))!
    const actions = kids.find((k) => k.tagName === 'FIELDSET' && k.querySelector('button[type="submit"]'))!
    const visual = [details, preview, remarks, checklist, actions].map(order)
    expect(visual).toEqual([1, 2, 3, 4, 5])
    // Every placed section resets to DOM order at lg.
    for (const el of [details, preview, remarks, checklist, actions]) expect(el.className).toContain('lg:order-none')
    // Left-column sections are pinned to column 1.
    for (const el of [details, remarks, actions]) expect(el.className).toContain('lg:col-start-1')
  })

  it('keeps Save and the unsaved-changes dialog outside the right column and outside the form', async () => {
    const { container, form } = renderForm()
    const side = sideColumn(form)
    expect(side).not.toContainElement(screen.getByRole('button', { name: 'Save' }))
    fireEvent.input(container.querySelector('input[name="idof_number"]')!, { target: { value: 'A-1' } })
    fireEvent.click(screen.getByRole('link', { name: 'Cancel' }))
    const open = await dialog()
    expect(form).not.toContainElement(open)
  })

  it('renders no right column for a read-only report-owned row', () => {
    const { form } = renderForm({ defaultValues: { start_date: TODAY, augmentation_report_id: 'r-1' } })
    expect(checklists()).toHaveLength(0)
    expect(form.querySelector('.lg\\:sticky')).toBeNull()
  })
})
