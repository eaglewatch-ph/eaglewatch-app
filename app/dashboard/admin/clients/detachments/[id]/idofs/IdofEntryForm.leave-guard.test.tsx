// app/dashboard/admin/clients/detachments/[id]/idofs/IdofEntryForm.leave-guard.test.tsx
//
// The form wired to the unsaved-changes guard: the confirm dialog (the app's
// ConfirmActionDialog), Stay / Discard, and the save paths. The guard's own
// state machine is covered in useUnsavedChangesGuard.test.tsx.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import IdofEntryForm from './IdofEntryForm'
import { etonPosts } from '@/lib/post-proposals/test-fixtures'
import { dialog, dialogBtn } from '@/__tests__/helpers/confirm-dialog'

const push = vi.fn()
const replace = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ push, replace }) }))
vi.mock('@/components/reports/EagerUploader', () => ({ default: () => null }))
vi.mock('@/components/pickers/EmployeePicker', () => ({ default: () => null }))

const TODAY = '2026-09-24'
const CANCEL_HREF = '/dashboard/admin/clients/detachments/det-1'

let pushState: ReturnType<typeof vi.spyOn>
let go: ReturnType<typeof vi.spyOn>

function renderForm(action: React.ComponentProps<typeof IdofEntryForm>['action'] = vi.fn(async () => ({}))) {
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
    />,
  )
  return { ...utils, form: utils.container.querySelector('form') as HTMLFormElement }
}

const edit = () => userEvent.type(screen.getByLabelText(/^Post Assignment/), 'G')
const back = () => act(async () => { window.dispatchEvent(new PopStateEvent('popstate')) })
// Capture-phase guard stops the click before it reaches the Link; swallow jsdom's navigation otherwise.
const clickCancel = () => {
  const swallow = (e: Event) => e.preventDefault()
  document.body.addEventListener('click', swallow)
  fireEvent.click(screen.getByRole('link', { name: 'Cancel' }))
  document.body.removeEventListener('click', swallow)
}

// The save runs in a transition: let the action return and its state commit before asserting.
async function submitAndSettle(form: HTMLFormElement) {
  await act(async () => { fireEvent.submit(form) })
  await act(async () => { await new Promise((r) => setTimeout(r, 100)) })
}

beforeEach(() => {
  push.mockReset()
  replace.mockReset()
  window.history.replaceState({ __NA: true }, '', '/dashboard/form')
  pushState = vi.spyOn(window.history, 'pushState')
  go = vi.spyOn(window.history, 'go').mockImplementation(() => {})
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('IdofEntryForm — unsaved-changes warning', () => {
  it('a clean form lets Cancel and Back through with no dialog and no history surgery', async () => {
    renderForm()
    clickCancel()
    await back()
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(pushState).not.toHaveBeenCalled()
  })

  it('a prefilled form is clean until edited', () => {
    renderForm()
    expect(pushState).not.toHaveBeenCalled()
  })

  it('Cancel while dirty asks first; Stay keeps you here', async () => {
    renderForm()
    await edit()
    clickCancel()
    await dialog()
    expect(screen.getByText('Discard your changes?')).toBeInTheDocument()
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(push).not.toHaveBeenCalled()
    expect((screen.getByLabelText(/^Post Assignment/) as HTMLInputElement).value).toBe('G')
  })

  it('Cancel while dirty then Discard navigates to the Cancel href', async () => {
    renderForm()
    await edit()
    clickCancel()
    fireEvent.click(await dialogBtn('Discard'))
    // The guard entry is replaced by the destination (no leftover guard copy: #1609).
    expect(replace).toHaveBeenCalledWith(CANCEL_HREF)
    expect(push).not.toHaveBeenCalled()
  })

  it('browser Back while dirty opens the dialog; Discard goes back past the guard entry', async () => {
    renderForm()
    await edit()
    await back()
    await dialog()
    expect(go).not.toHaveBeenCalled()
    fireEvent.click(await dialogBtn('Discard'))
    expect(go).toHaveBeenCalledWith(-2)
    expect(push).not.toHaveBeenCalled()
  })

  it('a successful save (the action redirects, so it never returns) never prompts', async () => {
    // Held open like a redirecting save. Released at the end: a pending async transition would otherwise
    // entangle (and stall) the transitions of every later test.
    let release!: () => void
    const action = vi.fn(() => new Promise<Record<string, never>>((r) => { release = () => r({}) }))
    const { form } = renderForm(action)
    await edit()
    fireEvent.submit(form)
    await waitFor(() => expect(action).toHaveBeenCalled())
    clickCancel()
    await back()
    expect(screen.queryByRole('alertdialog')).toBeNull()
    await act(async () => { release() })
  })

  it('a save from a dirty form asks the action to replace the guard entry (history=replace); a clean form pushes', async () => {
    const action = vi.fn(async () => ({}))
    const dirtyForm = renderForm(action)
    await edit()
    await submitAndSettle(dirtyForm.form)
    expect((action.mock.calls[0] as unknown as [unknown, FormData])[1].get('history')).toBe('replace')
    dirtyForm.unmount()
    action.mockClear()
    const clean = renderForm(action)
    await submitAndSettle(clean.form)
    expect((action.mock.calls[0] as unknown as [unknown, FormData])[1].get('history')).toBe('push')
  })

  it('a failed save re-arms the guard: Back shows the dialog again', async () => {
    const action = vi.fn(async () => ({ error: 'Could not save' }))
    const { form } = renderForm(action)
    await edit()
    await submitAndSettle(form)
    expect(screen.getByText('Could not save')).toBeInTheDocument()
    await back()
    await dialog()
    expect(screen.getByText('Discard your changes?')).toBeInTheDocument()
  })

  it('a failed save re-arms the guard: Cancel shows the dialog again', async () => {
    const action = vi.fn(async () => ({ error: 'Could not save' }))
    const { form } = renderForm(action)
    await edit()
    await submitAndSettle(form)
    expect(screen.getByText('Could not save')).toBeInTheDocument()
    clickCancel()
    await dialog()
    expect(push).not.toHaveBeenCalled()
  })
})
