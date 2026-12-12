// app/dashboard/admin/clients/detachments/[id]/idofs/IdofEntryForm.preview.test.tsx
//
// Task 10 Step 4: the live before-save preview wired into IdofEntryForm.
// EagerUploader / EmployeePicker are mocked out — this test is about the
// preview wiring (draft recompute on input, IdofMatchPreview rendering),
// not the photo uploader or employee search.
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import IdofEntryForm from './IdofEntryForm'

// The unsaved-changes guard navigates with the app router.
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }))
import { etonPosts } from '@/lib/post-proposals/test-fixtures'
import * as previewModule from './preview'

// Spy (real implementation kept) so tests can read the draft the form hands over.
vi.mock('./preview', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./preview')>()
  return { ...actual, previewIdofChange: vi.fn(actual.previewIdofChange) }
})

vi.mock('@/components/reports/EagerUploader', () => ({ default: () => null }))
vi.mock('@/components/pickers/EmployeePicker', () => ({ default: () => null }))

const TODAY = '2026-09-24'
vi.mock('@/lib/datetime/pht', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  todayPHT: () => TODAY,
}))

afterEach(() => { cleanup(); vi.mocked(previewModule.previewIdofChange).mockClear() })

const action = vi.fn(async () => ({}))

function renderForm(overrides: Partial<React.ComponentProps<typeof IdofEntryForm>> = {}) {
  return render(
    <IdofEntryForm
      action={action}
      detachmentId="det-1"
      detachmentName="Test Site"
      // start_date defaults filled in — the empty-start-date state has its
      // own dedicated test below with defaultValues explicitly omitting it.
      defaultValues={{ start_date: TODAY }}
      livePosts={etonPosts()}
      ledger={[]}
      todayStr={TODAY}
      previewFailed={false}
      userId="user-1"
      {...overrides}
    />,
  )
}

describe('IdofEntryForm — live posts-vs-IDOF preview', () => {
  it('updates the preview text as the admin types into a count input', async () => {
    const { container } = renderForm()
    const status = await screen.findByRole('status')
    const before = status.textContent

    const monDs = container.querySelector('input[name="mon_ds_count"]') as HTMLInputElement
    expect(monDs).toBeTruthy()
    await userEvent.clear(monDs)
    await userEvent.type(monDs, '76')

    await waitFor(() => {
      expect(screen.getByRole('status').textContent).not.toEqual(before)
    })
  })

  it('shows the muted "temporary lines" note when post_type is temporary', async () => {
    renderForm()
    const select = document.querySelector('select[name="post_type"]') as HTMLSelectElement
    await userEvent.selectOptions(select, 'temporary')

    await waitFor(() => {
      expect(screen.getByText(/Temporary lines don.t change the posts comparison\./)).toBeInTheDocument()
    })
  })

  it('keeps Save enabled even when the preview reports a mismatch', async () => {
    const { container } = renderForm()
    const monDs = container.querySelector('input[name="mon_ds_count"]') as HTMLInputElement
    await userEvent.clear(monDs)
    await userEvent.type(monDs, '1')

    await waitFor(() => {
      expect(screen.getByRole('status').textContent).toMatch(/Day/)
    })
    const saveButton = screen.getByRole('button', { name: 'Save' })
    expect(saveButton).not.toBeDisabled()
  })

  it('shows the muted "pick a start date" note when start_date is empty', async () => {
    renderForm({ defaultValues: {} })

    await waitFor(() => {
      expect(screen.getByRole('status').textContent).toMatch(/Pick a start date to preview the posts comparison\./)
    })
  })

  it('shows the muted "couldn\'t load" note when the page read failed', async () => {
    renderForm({ previewFailed: true })

    await waitFor(() => {
      expect(screen.getByRole('status').textContent).toMatch(/Couldn.t load the posts comparison/)
    })
  })

  it('renders no preview status region at all for a report-owned row', async () => {
    renderForm({
      defaultValues: { start_date: TODAY, post_type: 'permanent', augmentation_report_id: 'report-1' },
    })

    // Give the mount-effect a tick to fire (it's gated on !isReportOwned and
    // must never run at all here) before asserting nothing appeared.
    await new Promise((r) => setTimeout(r, 0))
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
  })

  describe('end_date in the preview draft', () => {
    const lastDraft = () => {
      const calls = vi.mocked(previewModule.previewIdofChange).mock.calls
      return calls[calls.length - 1][0].draft as { end_date: string | null }
    }

    it('keeps the stored capped end date for an imported (synthetic) row with End Date blank', async () => {
      renderForm({
        editingId: 'idof-1',
        defaultValues: { start_date: '2023-05-01', post_type: 'permanent', end_date: '2023-12-31', synthetic_end_date: true },
      })
      await screen.findByRole('status')
      expect(lastDraft().end_date).toBe('2023-12-31')
    })

    it('uses a typed End Date over the synthetic cap', async () => {
      renderForm({
        editingId: 'idof-1',
        defaultValues: { start_date: '2023-05-01', post_type: 'temporary', end_date: '2023-12-31', synthetic_end_date: true },
      })
      await screen.findByRole('status')
      const end = document.querySelector('input[name="end_date"]') as HTMLInputElement
      await userEvent.type(end, '2024-03-01')
      await waitFor(() => expect(lastDraft().end_date).toBe('2024-03-01'))
    })

    it('leaves a blank End Date null for a non-synthetic row', async () => {
      renderForm({
        editingId: 'idof-1',
        defaultValues: { start_date: TODAY, post_type: 'permanent', end_date: null, synthetic_end_date: false },
      })
      await screen.findByRole('status')
      expect(lastDraft().end_date).toBeNull()
    })
  })
})
