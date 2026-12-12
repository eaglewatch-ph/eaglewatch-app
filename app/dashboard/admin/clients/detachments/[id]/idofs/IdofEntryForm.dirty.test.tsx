// app/dashboard/admin/clients/detachments/[id]/idofs/IdofEntryForm.dirty.test.tsx
//
// Shared edit tracking: the form exposes `data-dirty` (set via markEdited) —
// false on mount (incl. prefilled forms and the uploader's initial callbacks),
// true after any user edit, including the ones that assign `.value` without
// events (Today buttons) or never touch a form event (photo add/remove, picker
// picks).
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import IdofEntryForm from './IdofEntryForm'

// The unsaved-changes guard navigates with the app router.
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }))
import { etonPosts } from '@/lib/post-proposals/test-fixtures'

// Stand-in uploader: reports its initial (empty) state on mount like the real
// one, and has a button that simulates a photo being added.
vi.mock('@/components/reports/EagerUploader', async () => {
  const React = await import('react')
  return {
    default: function FakeUploader(p: {
      onStateChange?: (s: { pending: boolean; hasError: boolean; urls: string[] }) => void
      onItemsChange?: (items: unknown[]) => void
    }) {
      const [items, setItems] = React.useState<unknown[]>([])
      const onState = React.useRef(p.onStateChange)
      const onItems = React.useRef(p.onItemsChange)
      React.useEffect(() => { onState.current?.({ pending: false, hasError: false, urls: [] }) }, [])
      React.useEffect(() => { onItems.current?.(items) }, [items])
      return <button type="button" onClick={() => setItems((i) => [...i, { id: i.length }])}>fake add photo</button>
    },
  }
})
vi.mock('@/components/pickers/EmployeePicker', () => ({
  default: function FakePicker(p: { inputId?: string; onChange?: (e: null) => void }) {
    return <button type="button" aria-label={`fake pick ${p.inputId?.split('-').pop()}`} onClick={() => p.onChange?.(null)}>pick</button>
  },
}))

const TODAY = '2026-09-24'

afterEach(() => cleanup())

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

describe('IdofEntryForm — dirty tracking', () => {
  it('is clean on a fresh mount (the uploader\'s initial callbacks do not count)', () => {
    const { form } = renderForm()
    expect(form).toHaveAttribute('data-dirty', 'false')
  })

  it('is clean on a prefilled form (augmentation / proposal / data-quality prefills)', () => {
    const { form } = renderForm({
      defaultValues: {
        start_date: TODAY, post_assignment: 'Gate 1', mon_ds_count: 2, idof_number: 'ID-9',
        photo_urls: ['https://example.test/a.jpg'], reported_by: 'Someone', reported_date: '2026-09-01',
      },
    })
    expect(form).toHaveAttribute('data-dirty', 'false')
  })

  it('is dirty after a typed edit', async () => {
    const { form } = renderForm()
    await userEvent.type(screen.getByLabelText(/^Post Assignment/), 'G')
    expect(form).toHaveAttribute('data-dirty', 'true')
  })

  it('is dirty after a change event on a select / date', () => {
    const { form } = renderForm()
    fireEvent.change(screen.getByLabelText(/^Request Date/), { target: { value: '2026-09-01' } })
    expect(form).toHaveAttribute('data-dirty', 'true')
  })

  it('is dirty after a Today-only edit (no input event is fired)', async () => {
    const { form } = renderForm()
    await userEvent.click(screen.getByRole('button', { name: 'Set Request Date to today' }))
    expect((screen.getByLabelText(/^Request Date/) as HTMLInputElement).value).toBe(TODAY)
    expect(form).toHaveAttribute('data-dirty', 'true')
  })

  it('is dirty after removing a kept photo', async () => {
    const { form } = renderForm({ defaultValues: { start_date: TODAY, photo_urls: ['https://example.test/a.jpg'] } })
    expect(form).toHaveAttribute('data-dirty', 'false')
    await userEvent.click(screen.getByRole('button', { name: 'Remove photo' }))
    expect(form).toHaveAttribute('data-dirty', 'true')
  })

  it('is dirty after a photo is added through the uploader', async () => {
    const { form } = renderForm()
    expect(form).toHaveAttribute('data-dirty', 'false')
    await userEvent.click(screen.getByRole('button', { name: 'fake add photo' }))
    expect(form).toHaveAttribute('data-dirty', 'true')
  })

  it.each(['reported_by', 'received_by'])('is dirty after a %s picker pick', async (name) => {
    const { form } = renderForm()
    await userEvent.click(screen.getByRole('button', { name: `fake pick ${name}` }))
    expect(form).toHaveAttribute('data-dirty', 'true')
  })
})
