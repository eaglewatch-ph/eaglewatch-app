// Part A (PR #1533): the movement forms write attachments to the PRIVATE movement-documents bucket and link existing ones through the
// viewing route - never through the stored value. One real form is driven end to end; the rest are covered by a source scan.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import fs from 'node:fs'
import path from 'node:path'

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }))
vi.mock('../shared/ProfileFacts', () => ({ default: () => null }))
// The duplicate check's debounced lookup builds a real browser client; under load it fires after a test ends (unhandled rejection).
vi.mock('@/lib/movements/DuplicateMovementWarning', () => ({ default: () => null }))
vi.mock('@/lib/datetime/today-context', () => ({ useToday: () => '2026-10-05' }))
vi.mock('@/lib/storage/upload-photo-xhr', () => ({
  // what the real helper returns for the private bucket: the stored reference, never a URL
  uploadWithProgress: vi.fn(async (_file: File, o: { bucket: string; path: string }) => ({ ok: true, url: `${o.bucket}/${o.path}` })),
}))
vi.mock('@/lib/storage/upload-photo', () => ({ uploadPhotoDirect: vi.fn() }))
// PhotoInput compresses via canvas; a plain file input is enough to hand a File to the uploader.
vi.mock('@/components/reports/PhotoInput', () => ({
  default: ({ onFilesSelected }: { onFilesSelected: (f: File[]) => void }) => (
    <input type="file" data-testid="pick" onChange={(e) => onFilesSelected(Array.from(e.target.files ?? []))} />
  ),
}))

import VacationLeaveForm from '../VacationLeaveForm'
import type { MovementFormProps } from '../shared/form-types'
import { uploadWithProgress } from '@/lib/storage/upload-photo-xhr'

afterEach(() => { cleanup(); localStorage.clear(); vi.clearAllMocks() })

const guard = { id: 'g1', full_name: 'Dela Cruz, Juan', guard_code: 'G-1', guard_position: 'SG', detachment_id: 'd1', photo_url: null } as never
const base = {
  guard, detachments: [{ id: 'd1', name: 'Alpha' }], audience: 'admin', viewerIsAdmin: true,
  onClose: vi.fn(), onSubmit: vi.fn(), availableTypes: [], onTypeChange: vi.fn(), userId: 'u-1',
} as unknown as MovementFormProps

describe('VacationLeaveForm attachment', () => {
  it('a picked file goes to movement-documents under guard-movements/<slot>/<uid>/ and the form value is the private reference', async () => {
    const { container } = render(<VacationLeaveForm {...base} />)
    const file = new File([new Uint8Array(10)], 'ticket.png', { type: 'image/png' })
    await act(async () => { fireEvent.change(screen.getByTestId('pick'), { target: { files: [file] } }) })
    const hidden = container.querySelector('input[name="vl_proof_ticket_url"]') as HTMLInputElement
    await waitFor(() => expect(hidden.value).not.toBe(''))
    const opts = vi.mocked(uploadWithProgress).mock.calls[0][1]
    expect(opts.bucket).toBe('movement-documents')
    expect(opts.path).toMatch(/^guard-movements\/proof_ticket\/u-1\/\d+-[\w-]+\.png$/)
    expect(hidden.value).toBe(`movement-documents/${opts.path}`)
  })

  it('the "existing attachment" link is the viewing route for this movement, not the stored value (legacy URL or private reference)', () => {
    for (const stored of ['movement-documents/guard-movements/vl_proof_ticket/u-1/1-a.png', 'https://old.example/storage/v1/object/public/photos/guard-movements/u-1/1-a.png']) {
      const { unmount } = render(
        <VacationLeaveForm {...base} editingId="8b1a3f5e-0000-4000-8000-000000000001" initial={{ vl_proof_ticket_url: stored }} />,
      )
      const link = screen.getByText('view existing attachment') as HTMLAnchorElement
      expect(link.getAttribute('href')).toBe('/api/movements/attachment?m=8b1a3f5e-0000-4000-8000-000000000001&col=vl_proof_ticket_url')
      unmount()
    }
  })
})

// Every writer under the movement forms (and the quick-file panel) names the private bucket: a missing bucket prop silently writes to the
// PUBLIC photos bucket, which the INSERT policy and the retirement trigger no longer expect for these columns.
describe('every movement EagerUploader names bucket="movement-documents"', () => {
  const root = path.resolve(__dirname, '..')
  const walk = (d: string): string[] => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? (e.name === '__tests__' ? [] : walk(path.join(d, e.name))) : /\.tsx$/.test(e.name) ? [path.join(d, e.name)] : [])
  const files = [...walk(root), path.resolve(root, '../../../../../../components/quick-file/MovementPanel.tsx')]
  const count = (s: string, re: RegExp) => (s.match(re) ?? []).length
  const withUploader = files.filter((f) => fs.readFileSync(f, 'utf8').includes('<EagerUploader'))

  it('finds the forms that upload', () => { expect(withUploader.map((f) => path.basename(f)).sort()).toEqual([
    'AwolVerifiedForm.tsx', 'DisciplineEndorsementTab.tsx', 'MaternityLeaveForm.tsx', 'MovementPanel.tsx', 'PaternityLeaveForm.tsx',
    'ScreeningCriteria.tsx', 'ThirdDayUpdateModal.tsx', 'TrainingLeaveForm.tsx', 'UnderInvestigationForm.tsx', 'VacationLeaveForm.tsx',
  ]) })
  it.each(withUploader.map((f) => [path.basename(f), f]))('%s', (_n, f) => {
    const s = fs.readFileSync(f, 'utf8')
    expect(count(s, /bucket="movement-documents"/g)).toBe(count(s, /<EagerUploader/g))
    // fixed folders carry the slot: guard-movements/<slot> (the user id and file name complete the 3 folders the policy checks)
    for (const m of s.matchAll(/folder="([^"]+)"/g)) expect(m[1]).toMatch(/^guard-movements\/[a-z0-9_]+$/)
  })
})
