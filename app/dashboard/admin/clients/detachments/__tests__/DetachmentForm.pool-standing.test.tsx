import { describe, expect, it, vi, afterEach } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'

// The Sub-detachments tab's "Pooled with" note must match what the pooled reads do: a live sub of an ended main is
// counted on its own. The page resolves that with groupPools' own liveness rule and passes `poolStanding`.

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => '/dashboard/admin/clients/detachments/sub-1',
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
}))
vi.mock('@/lib/datetime/today-context', () => ({ useToday: () => '2026-10-14' }))
vi.mock('../similar-name-actions', () => ({ findSimilarDetachmentNames: vi.fn(async () => []) }))
vi.mock('@/lib/option-lists/actions', () => ({
  addOptionListValue: vi.fn(), renameOptionListValue: vi.fn(), deleteOptionListValue: vi.fn(),
  undoOptionListChange: vi.fn(), fetchOptionListChanges: vi.fn(), fetchOptionList: vi.fn(),
}))
vi.mock('@/app/dashboard/admin/clients/companies/actions', () => ({ quickAddClient: vi.fn() }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }))
const { pickerProps } = vi.hoisted(() => ({ pickerProps: [] as Record<string, unknown>[] }))
vi.mock('@/components/pickers/DetachmentPicker', () => ({
  default: (p: Record<string, unknown>) => {
    pickerProps.push(p)
    return <input type="hidden" name={p.name as string} defaultValue={(p.defaultValue as string) ?? ''} data-disabled={String(!!p.disabled)} />
  },
}))

import DetachmentForm from '../DetachmentForm'

const NO_PERMS = { canAdd: false, canManage: false }
function renderForm(props: Record<string, unknown> = {}) {
  return render(
    <DetachmentForm action={vi.fn(async () => ({}))} clients={[{ id: 'globe', name: 'Globe Telecom' }]} batches={[]} cityOptions={[]}
      cityPerms={NO_PERMS} cityDegraded={false} uniformTypeOptions={[]} uniformTypePerms={NO_PERMS} uniformTypeDegraded={false}
      userId="user-1" singlePostDominantClientIds={[]}
      defaultValues={{ id: 'sub-1', client_id: 'globe', area: 'NCR', parent_detachment_id: 'main-9' }}
      parentName="Main Nine" {...props} />,
  )
}
const note = () => screen.getByTestId('pooled-with')

afterEach(() => { cleanup(); pickerProps.length = 0 })

describe('DetachmentForm — "Pooled with" follows the real pool', () => {
  it('a live sub of a live main says it is counted with that main (default)', () => {
    renderForm()
    expect(note().textContent).toBe('Pooled with Main Nine — its regular guards and relievers are counted with that main detachment.')
    expect(screen.getByRole('link', { name: 'Main Nine' })).toHaveAttribute('href', '/dashboard/admin/clients/detachments/main-9?tab=sub-detachments')
  })
  it('a live sub of an ended main says the main has ended and it is counted on its own', () => {
    renderForm({ poolStanding: 'main-ended' })
    expect(note().textContent).toBe('Linked to Main Nine, which has ended — this detachment is counted on its own.')
    expect(note().textContent).not.toMatch(/Pooled with/)
    expect(screen.getByRole('link', { name: 'Main Nine' })).toBeInTheDocument()
  })
  it('an ended sub says it is no longer counted with its main', () => {
    renderForm({ poolStanding: 'self-ended' })
    expect(note().textContent).toBe('Linked to Main Nine, but this detachment has ended — it is no longer counted with it.')
  })
})

describe('DetachmentForm — a failed sub-detachments read keeps the grouping fields locked', () => {
  const standalone = { id: 'det-1', client_id: 'globe', area: 'NCR', parent_detachment_id: null }
  const mainOfficeBox = () => screen.getByRole('checkbox', { name: /Eaglewatch main office/ })

  it('read OK: a standalone detachment can pick a main and tick main office', () => {
    renderForm({ defaultValues: standalone, parentName: null })
    expect(pickerProps[pickerProps.length - 1].disabled).toBeFalsy()
    expect(mainOfficeBox()).toBeEnabled()
    expect(screen.queryByTestId('subs-failed-note')).toBeNull()
  })
  it('read FAILED: the picker and the main-office box are locked, with an honest fixed note', () => {
    renderForm({ defaultValues: standalone, parentName: null, subsFailed: true })
    expect(pickerProps[pickerProps.length - 1].disabled).toBe(true)
    expect(mainOfficeBox()).toBeDisabled()
    expect(screen.getByTestId('subs-failed-note').textContent).toBe(
      "Couldn't load this detachment's sub-detachments — reload and try again. Part of / main office stay locked until they load.",
    )
  })
  it('read FAILED on the real main office: saving still posts is_main_office (the locked box must not silently clear it)', () => {
    const { container } = renderForm({ defaultValues: { ...standalone, is_main_office: true }, parentName: null, subsFailed: true })
    const form = container.querySelector('form') as HTMLFormElement
    expect(new FormData(form).get('is_main_office')).toBe('on')
  })
})
