// app/dashboard/admin/clients/detachments/[id]/idofs/IdofEntryForm.add-another.test.tsx
//
// "Save and add another" on the form: real button clicks through to the (mocked) action. The button exists in
// create mode only and sends intent=add_another; Save and Enter-in-a-field send no intent; the photo upload
// guards block both buttons; a failed save keeps the unsaved-changes warning armed. The server side (redirect,
// ?fromIdof= prefill) is covered by actions.test.ts and new/page.add-another.test.tsx; here the page's
// `key={fromIdof ?? 'blank'}` remount is simulated with a re-render under a new key.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import IdofEntryForm from './IdofEntryForm'
import { etonPosts } from '@/lib/post-proposals/test-fixtures'

const push = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ push }) }))

// Stand-in uploader with its own state (like the real one): a "photo" is a url it renders as a hidden
// photo_urls input; buttons drive the pending / error states the form's Save guards read.
vi.mock('@/components/reports/EagerUploader', async () => {
  const React = await import('react')
  return {
    default: function FakeUploader(p: {
      onStateChange?: (s: { pending: boolean; hasError: boolean; urls: string[] }) => void
      onItemsChange?: (items: unknown[]) => void
    }) {
      const [urls, setUrls] = React.useState<string[]>([])
      const [flags, setFlags] = React.useState({ pending: false, hasError: false })
      const onState = React.useRef(p.onStateChange)
      const onItems = React.useRef(p.onItemsChange)
      React.useEffect(() => { onState.current?.({ ...flags, urls }) }, [flags, urls])
      React.useEffect(() => { onItems.current?.(urls) }, [urls])
      return (
        <div>
          {urls.map((u) => <input key={u} type="hidden" name="photo_urls" value={u} />)}
          <button type="button" onClick={() => setUrls((x) => [...x, `https://example.test/new-${x.length}.jpg`])}>fake add photo</button>
          <button type="button" onClick={() => setFlags({ pending: true, hasError: false })}>fake uploading</button>
          <button type="button" onClick={() => setFlags({ pending: false, hasError: true })}>fake upload failed</button>
        </div>
      )
    },
  }
})
// Plain text input stand-in: carries the free-text name and default so the paperwork prefill is observable.
vi.mock('@/components/pickers/EmployeePicker', () => ({
  default: function FakePicker(p: { inputId?: string; freeTextName?: string; defaultFreeText?: string; onChange?: () => void }) {
    return <input id={p.inputId} name={p.freeTextName} defaultValue={p.defaultFreeText ?? ''} onChange={() => p.onChange?.()} />
  },
}))

const TODAY = '2026-09-24'

type FormProps = React.ComponentProps<typeof IdofEntryForm>
type Action = FormProps['action']

function formEl(key: string, action: Action, overrides: Partial<FormProps> = {}) {
  return (
    <IdofEntryForm
      key={key}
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
    />
  )
}

function setup(overrides: Partial<FormProps> = {}, impl: (fd: FormData) => Promise<{ error?: string }> = async () => ({})) {
  const sent: FormData[] = []
  const action = vi.fn(async (_prev: unknown, fd: FormData) => { sent.push(fd); return impl(fd) }) as unknown as Action
  const utils = render(formEl('blank', action, overrides))
  const form = () => utils.container.querySelector('form') as HTMLFormElement
  return { ...utils, action, sent, form }
}

const saveBtn = () => screen.getByRole('button', { name: 'Save' })
const addAnotherBtn = () => screen.getByRole('button', { name: 'Save and add another' })
const post = () => screen.getByLabelText(/^Post Assignment/) as HTMLInputElement
const field = (label: RegExp) => screen.getByLabelText(label) as HTMLInputElement
const typePost = () => userEvent.type(post(), 'Gate 1')
const settle = () => waitFor(() => {})
// A save held open and never finished leaves a pending async transition that entangles (and stalls) every later
// test's transitions, including the lazy confirm dialog: always let it return and the form go idle again.
async function releaseAndSettle(release: () => void) {
  await act(async () => { release() })
  await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled())
}

beforeEach(() => {
  push.mockReset()
  window.history.replaceState({ __NA: true }, '', '/dashboard/form')
  vi.spyOn(window.history, 'go').mockImplementation(() => {})
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('IdofEntryForm — Save and add another: the button', () => {
  it('shows in create mode next to Save, after it, as a submit button named intent=add_another', () => {
    setup()
    const btn = addAnotherBtn()
    expect(btn).toHaveAttribute('type', 'submit')
    expect(btn).toHaveAttribute('name', 'intent')
    expect(btn).toHaveAttribute('value', 'add_another')
    // Save must stay first in the DOM: Enter in a field submits through the form's FIRST submit button.
    expect(saveBtn().compareDocumentPosition(btn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(saveBtn()).not.toHaveAttribute('name')
  })

  it('is absent in edit mode', () => {
    setup({ editingId: 'idof-1', defaultValues: { start_date: TODAY, post_assignment: 'Gate 1' } })
    expect(screen.getByRole('button', { name: 'Save' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Save and add another' })).toBeNull()
  })

  it('is absent on a report-owned row (read-only form)', () => {
    setup({ editingId: 'idof-1', defaultValues: { start_date: TODAY, augmentation_report_id: 'rep-1' } })
    expect(screen.queryByRole('button', { name: 'Save and add another' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()
  })
})

describe('IdofEntryForm — Save and add another: what is sent', () => {
  it('clicking it sends intent=add_another along with the form data', async () => {
    const { action, sent } = setup()
    await typePost()
    await userEvent.click(addAnotherBtn())
    await waitFor(() => expect(action).toHaveBeenCalledTimes(1))
    expect(sent[0].get('intent')).toBe('add_another')
    expect(sent[0].get('post_assignment')).toBe('Gate 1')
    expect(sent[0].get('start_date')).toBe(TODAY)
  })

  it('Save sends no intent', async () => {
    const { action, sent } = setup()
    await typePost()
    await userEvent.click(saveBtn())
    await waitFor(() => expect(action).toHaveBeenCalledTimes(1))
    expect(sent[0].has('intent')).toBe(false)
    expect(sent[0].get('post_assignment')).toBe('Gate 1')
  })

  it('Enter in a field submits as a plain Save (no intent)', async () => {
    const { action, sent } = setup()
    await userEvent.type(post(), 'Gate 1{Enter}')
    await waitFor(() => expect(action).toHaveBeenCalledTimes(1))
    expect(sent[0].has('intent')).toBe(false)
  })

  it('an add-another that comes back with an error does not leak its intent into the next plain Save', async () => {
    let fail = true
    const { action, sent } = setup({}, async () => (fail ? { error: 'nope' } : {}))
    await typePost()
    await userEvent.click(addAnotherBtn())
    await waitFor(() => expect(action).toHaveBeenCalledTimes(1))
    // Wait for the failed transition to finish (error shown, button back to Save), not just for the call.
    await screen.findByText("nope")
    await waitFor(() => expect(saveBtn()).toBeEnabled())
    fail = false
    await userEvent.click(saveBtn())
    await waitFor(() => expect(action).toHaveBeenCalledTimes(2))
    expect(sent[0].get('intent')).toBe('add_another')
    expect(sent[1].has('intent')).toBe(false)
  })
})

describe('IdofEntryForm — Save and add another: photo guards and submitting', () => {
  it('a photo still uploading disables both buttons and nothing is sent', async () => {
    const { action, form } = setup()
    await typePost()
    await userEvent.click(screen.getByRole('button', { name: 'fake uploading' }))
    expect(screen.getByRole('button', { name: 'Finishing upload…' })).toBeDisabled()
    expect(addAnotherBtn()).toBeDisabled()
    await userEvent.click(addAnotherBtn())
    fireEvent.submit(form())
    await settle()
    expect(action).not.toHaveBeenCalled()
  })

  it('a failed upload disables both buttons and nothing is sent', async () => {
    const { action, form } = setup()
    await typePost()
    await userEvent.click(screen.getByRole('button', { name: 'fake upload failed' }))
    expect(saveBtn()).toBeDisabled()
    expect(addAnotherBtn()).toBeDisabled()
    await userEvent.click(addAnotherBtn())
    fireEvent.submit(form())
    await settle()
    expect(action).not.toHaveBeenCalled()
  })

  it('both buttons are disabled while a save is in flight (and the label says Saving…)', async () => {
    let release!: () => void
    const { action } = setup({}, () => new Promise((r) => { release = () => r({}) }))
    await typePost()
    await userEvent.click(addAnotherBtn())
    await waitFor(() => expect(action).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Saving…' })).toBeDisabled())
    expect(addAnotherBtn()).toBeDisabled()
    await releaseAndSettle(release)
  })
})

describe('IdofEntryForm — Save and add another: unsaved-changes guard', () => {
  const clickCancel = () => {
    const swallow = (e: Event) => e.preventDefault()
    document.body.addEventListener('click', swallow)
    fireEvent.click(screen.getByRole('link', { name: 'Cancel' }))
    document.body.removeEventListener('click', swallow)
  }

  it('a successful add-another (the action redirects, so it never returns) never prompts', async () => {
    let release!: () => void
    const { action } = setup({}, () => new Promise((r) => { release = () => r({}) }))
    await typePost()
    await userEvent.click(addAnotherBtn())
    await waitFor(() => expect(action).toHaveBeenCalledTimes(1))
    clickCancel()
    expect(screen.queryByRole('alertdialog')).toBeNull()
    await releaseAndSettle(release)
  })

  it('a failed add-another stays dirty and armed: Cancel and Back still prompt', async () => {
    const { action, form } = setup({}, async () => ({ error: 'Start date is required' }))
    await typePost()
    await userEvent.click(addAnotherBtn())
    await waitFor(() => expect(action).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByText('Start date is required')).toBeInTheDocument())
    expect(form()).toHaveAttribute('data-dirty', 'true')
    // Awaited act: the dialog body is lazy, and React must be allowed to flush its suspense.
    await act(async () => { clickCancel() })
    // The dialog body is code-split: on a cold first open (this is the file's first dialog) wait out the loading shell.
    await waitFor(() => expect(screen.getByRole('alertdialog')).not.toHaveAttribute('aria-busy', 'true'), { timeout: 8000 })
    expect(screen.getByText('Discard your changes?')).toBeInTheDocument()
    expect(push).not.toHaveBeenCalled()
  })

  it('a failed add-another leaves browser Back guarded', async () => {
    const { action } = setup({}, async () => ({ error: 'Start date is required' }))
    await typePost()
    await userEvent.click(addAnotherBtn())
    await waitFor(() => expect(action).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByText('Start date is required')).toBeInTheDocument())
    await act(async () => { window.dispatchEvent(new PopStateEvent('popstate')) })
    await waitFor(() => expect(screen.getByRole('alertdialog')).not.toHaveAttribute('aria-busy', 'true'), { timeout: 8000 })
    expect(screen.getByText('Discard your changes?')).toBeInTheDocument()
  })
})

describe('IdofEntryForm — Save and add another: the next draft (page remounts the form on a new key)', () => {
  const paperwork = (n: number) => ({
    idof_number: `ID-${n}`, idof_type: 'viber' as const, remarks: `remarks ${n}`, reported_by: `Reporter ${n}`,
    reported_date: `2026-09-0${n}`, received_by: `Receiver ${n}`, received_date: `2026-09-1${n}`,
    accounting_informed_at: `2026-09-2${n}`, photo_urls: [`https://example.test/paper-${n}.jpg`],
  })

  it('keeps only the paperwork: a clean draft with counts back to 0, post and dates blank and the last photos gone', async () => {
    const { container, rerender, action } = setup({ defaultValues: { start_date: TODAY, ...paperwork(1) } })
    // Dirty the first draft in every way the new one must not inherit.
    await userEvent.type(post(), 'Gate 1')
    await userEvent.type(field(/^Mon day shift$/), '3')
    await userEvent.click(screen.getByRole('button', { name: 'fake add photo' }))
    await userEvent.clear(field(/^IDOF Number/))
    await userEvent.type(field(/^IDOF Number/), 'TYPED-OVER')
    expect(container.querySelector('form')).toHaveAttribute('data-dirty', 'true')
    expect(container.querySelector('input[name="photo_urls"]')).not.toBeNull()

    rerender(formEl('last-id', action, { defaultValues: paperwork(1) }))

    expect(container.querySelector('form')).toHaveAttribute('data-dirty', 'false')
    expect(post().value).toBe('')
    expect(field(/^Mon day shift$/).value).toBe('0')
    expect(field(/^Start Date/).value).toBe('')
    expect(field(/^IDOF Number/).value).toBe('ID-1')
    expect(field(/^Remarks/).value).toBe('remarks 1')
    expect(field(/^IDOF Type/).value).toBe('viber')
    expect(field(/^Reported by/).value).toBe('Reporter 1')
    expect(field(/^Reported date/).value).toBe('2026-09-01')
    expect(field(/^Received by/).value).toBe('Receiver 1')
    expect(field(/^Sent to Accounting/).value).toBe('2026-09-21')
    // The uploaded-but-unsaved photo is gone; only the carried paperwork photo is kept.
    expect(container.querySelector('input[name="photo_urls"]')).toBeNull()
    expect(Array.from(container.querySelectorAll<HTMLInputElement>('input[name="photo_urls_keep"]')).map((i) => i.value))
      .toEqual(['https://example.test/paper-1.jpg'])
    expect(addAnotherBtn()).toBeEnabled()
    expect(saveBtn()).toBeEnabled()
  })

  it('two add-anothers in a row with changed paperwork and photos: only the latest paperwork survives', async () => {
    const { container, rerender, action } = setup({ defaultValues: { start_date: TODAY, ...paperwork(1) } })
    const kept = () => Array.from(container.querySelectorAll<HTMLInputElement>('input[name="photo_urls_keep"]')).map((i) => i.value)

    await userEvent.type(post(), 'Gate 1')
    await userEvent.click(screen.getByRole('button', { name: 'fake add photo' }))
    rerender(formEl('id-A', action, { defaultValues: paperwork(2) }))
    expect(field(/^IDOF Number/).value).toBe('ID-2')
    expect(kept()).toEqual(['https://example.test/paper-2.jpg'])
    expect(container.querySelector('form')).toHaveAttribute('data-dirty', 'false')

    await userEvent.type(post(), 'Gate 2')
    await userEvent.type(field(/^Mon day shift$/), '5')
    await userEvent.click(screen.getByRole('button', { name: 'fake add photo' }))
    await userEvent.click(screen.getByRole('button', { name: 'fake add photo' }))
    rerender(formEl('id-B', action, { defaultValues: paperwork(3) }))

    expect(container.querySelector('form')).toHaveAttribute('data-dirty', 'false')
    expect(post().value).toBe('')
    expect(field(/^Mon day shift$/).value).toBe('0')
    expect(field(/^IDOF Number/).value).toBe('ID-3')
    expect(field(/^Remarks/).value).toBe('remarks 3')
    expect(field(/^Reported by/).value).toBe('Reporter 3')
    expect(field(/^Received by/).value).toBe('Receiver 3')
    expect(kept()).toEqual(['https://example.test/paper-3.jpg'])
    expect(container.querySelector('input[name="photo_urls"]')).toBeNull()
    expect(container.textContent).not.toContain('ID-1')
    expect(container.textContent).not.toContain('paper-2')
  })

  it('a photo upload left pending or failed on the old draft does not block the new one', async () => {
    const { rerender, action } = setup()
    await userEvent.click(screen.getByRole('button', { name: 'fake upload failed' }))
    expect(addAnotherBtn()).toBeDisabled()
    rerender(formEl('last-id', action, { defaultValues: paperwork(1) }))
    expect(saveBtn()).toBeEnabled()
    expect(addAnotherBtn()).toBeEnabled()
  })
})

describe('IdofEntryForm — Save and add another: prefilled forms (augmentation / proposal / data-quality)', () => {
  // The form has no idea where its prefill came from: the server action reads the redirect source from the
  // request, not from hidden fields. So add-another on a prefilled form must carry the prefilled values and the
  // intent, and nothing that names a prefill source.
  const prefills: Record<string, Partial<FormProps['defaultValues'] & object>> = {
    augmentation: {
      start_date: TODAY, post_assignment: 'Gate 1', request_type: 'increase', post_type: 'permanent',
      hours_per_day: 12, mon_ds_count: 2, tue_ds_count: 2, remarks: 'From augmentation report',
    },
    proposal: {
      start_date: TODAY, post_assignment: 'Main Gate', request_type: 'increase', post_type: 'permanent',
      hours_per_day: 12, mon_ns_count: 1, remarks: 'Proposal p-1',
    },
    dq: {
      start_date: TODAY, post_assignment: 'Lobby', request_type: 'increase', post_type: 'temporary',
      end_date: '2026-10-24', hours_per_day: 8, remarks: 'Filed from store-shifts data quality',
    },
  }

  for (const [source, defaultValues] of Object.entries(prefills)) {
    it(`${source} prefill: shows both buttons, starts clean, and add-another sends the intent with the prefilled values`, async () => {
      const { action, sent, form } = setup({ defaultValues, nextPath: '/dashboard/admin/clients/detachments/det-1/posts' })
      expect(form()).toHaveAttribute('data-dirty', 'false')
      expect(saveBtn()).toBeEnabled()
      expect(addAnotherBtn()).toBeEnabled()
      await userEvent.click(addAnotherBtn())
      await waitFor(() => expect(action).toHaveBeenCalledTimes(1))
      const fd = sent[0]
      expect(fd.get('intent')).toBe('add_another')
      expect(fd.get('post_assignment')).toBe(defaultValues.post_assignment)
      expect(fd.get('remarks')).toBe(defaultValues.remarks)
      expect(fd.get('next')).toBe('/dashboard/admin/clients/detachments/det-1/posts')
      const keys = Array.from(new Set(Array.from(fd.keys())))
      expect(keys.filter((k) => /^from|prefill|source/i.test(k))).toEqual([])
    })

    it(`${source} prefill: plain Save sends no intent`, async () => {
      const { action, sent } = setup({ defaultValues })
      await userEvent.click(saveBtn())
      await waitFor(() => expect(action).toHaveBeenCalledTimes(1))
      expect(sent[0].has('intent')).toBe(false)
    })
  }
})
