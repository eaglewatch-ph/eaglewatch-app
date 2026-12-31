import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, within, cleanup, act } from '@testing-library/react'
import { stubPing, resetSafeRefresh, settleProbes } from '@/__tests__/helpers/safe-refresh'
import { SAFE_REFRESH_TOAST_ID, UNSAVED_EDITS_TOAST_TEXT, OFFLINE_TOAST_TEXT } from '@/lib/ui/safe-refresh'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { RefreshGate, holdNextRefresh } from '@/__tests__/helpers/refresh-gate'
import { deferred, dialog, dialogBtn } from '@/__tests__/helpers/confirm-dialog'
import userEvent from '@testing-library/user-event'
import type { ModuleWithDetail } from '@/types/training'

// Rule S for every ModuleEditor write handler: success → refresh ×1; returned failure →
// ×0 (×1 only where the action may have written before failing: Import exam, the
// add-lesson upload chain); a REJECTED call → breadcrumb + the matrix message (never the
// raw error) + refresh ×1. ForceRetakeControl keeps its action-side revalidate, so its
// success / returned failure never refresh; only a rejection (lost response, lost
// revalidate) does.
const h = vi.hoisted(() => ({
  refresh: vi.fn(), push: vi.fn(), breadcrumb: vi.fn(), uploadToSignedUrl: vi.fn(),
  createModule: vi.fn(), updateModule: vi.fn(), addLesson: vi.fn(), deleteLesson: vi.fn(),
  importExam: vi.fn(), setModuleStatus: vi.fn(), createAudioUploadUrl: vi.fn(), setLessonAudio: vi.fn(),
  getLessonAudioSignedUrl: vi.fn(), getExamQuestions: vi.fn(), forceRetakeModule: vi.fn(),
}))

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: h.refresh, push: h.push }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: h.breadcrumb }))
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({ storage: { from: () => ({ uploadToSignedUrl: h.uploadToSignedUrl }) } }),
}))
vi.mock('../actions', () => ({
  createModule: h.createModule, updateModule: h.updateModule, addLesson: h.addLesson,
  deleteLesson: h.deleteLesson, importExam: h.importExam, setModuleStatus: h.setModuleStatus,
  createAudioUploadUrl: h.createAudioUploadUrl, setLessonAudio: h.setLessonAudio,
  getLessonAudioSignedUrl: h.getLessonAudioSignedUrl, getExamQuestions: h.getExamQuestions,
  forceRetakeModule: h.forceRetakeModule,
}))

import { ModuleCard, NewModuleButton } from '../ModuleEditor'

const RAW = 'network-drop-xyz'

function makeModule(over: Partial<ModuleWithDetail> = {}): ModuleWithDetail {
  return {
    id: 'm1', curriculum_id: 'c1', title: 'Fire safety', description: null, position: 1,
    is_required: true, status: 'draft', refresher_interval_value: null, refresher_interval_unit: null,
    refresher_scope: 'full', content_language: 'en', notebooklm_url: null, version: 1,
    created_at: '2026-10-01T00:00:00Z', created_by: null, updated_at: '2026-10-01T00:00:00Z',
    lessons: [{
      id: 'l1', module_id: 'm1', position: 1, type: 'audio', is_primary_modality: true, title: 'Lesson One',
      video_url: null, audio_path: 'm1/l1.mp3', guide_markdown: null, ack_text: null,
      ack_requires_signature: false, est_minutes: null, language: 'en',
      created_at: '2026-10-01T00:00:00Z', updated_at: '2026-10-01T00:00:00Z',
    }],
    exam: {
      id: 'e1', module_id: 'm1', pass_pct: 80, draw_count: 10, attempts_before_alert: 3,
      time_limit_seconds: null, show_answers_policy: 'after_pass', version: 1,
      created_at: '2026-10-01T00:00:00Z', updated_at: '2026-10-01T00:00:00Z',
    },
    questionCount: 1,
    ...over,
  }
}
const draft = () => makeModule()
const published = (over: Partial<ModuleWithDetail> = {}) => makeModule({ status: 'published', refresher_interval_value: 6, refresher_interval_unit: 'months', ...over })

const renderCard = (m = draft()) => render(<RefreshGate><ModuleCard module={m} open onToggle={() => {}} canEdit /></RefreshGate>)
const audio = (name = 'a.mp3') => new File(['x'], name, { type: 'audio/mpeg' })

// The Publish / Unpublish button is `disabled={pending}` → it re-enabling means the
// transition (and so the handler's `finally`) has finished.
const settled = () => waitFor(() =>
  expect(screen.getByRole('button', { name: /^(Publish|Unpublish)$/ })).toBeEnabled())
const msg = (t: string | RegExp) => waitFor(() => expect(screen.getByText(t)).toBeTruthy())
const rawAbsent = () => expect(screen.queryByText(new RegExp(RAW))).toBeNull()
const crumb = (label: string) => expect(h.breadcrumb).toHaveBeenCalledWith('action.rejected', `training:${label}`)
const changeTitle = () => fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Fire safety 2' } })
const clickSave = () => fireEvent.click(screen.getAllByRole('button', { name: 'Save' })[0])
const typeRaw = () => fireEvent.change(document.querySelector('textarea')!, { target: { value: 'Q: x\nA) a\n*B) b' } })
const clickImport = () => fireEvent.click(screen.getByRole('button', { name: 'Import exam' }))
/** Import over a module that already has questions: the click opens the box, its button runs the write. */
const confirmImport = async () => { clickImport(); fireEvent.click(await dialogBtn('Replace questions')) }
const rowRemove = () => screen.getByRole('button', { name: 'Remove' })
const confirmRemove = async () => { fireEvent.click(rowRemove()); fireEvent.click(await dialogBtn('Remove lesson')) }
const confirmUnpublish = async () => {
  fireEvent.click(screen.getByRole('button', { name: 'Unpublish' })); fireEvent.click(await dialogBtn('Unpublish'))
}
const REOPEN = 'Reopen for all certified guards'
const reopenTrigger = () => screen.getByRole('button', { name: REOPEN })
const openReopen = () => fireEvent.click(reopenTrigger())
const runReopen = async () => fireEvent.click(await dialogBtn('Reopen module'))
const fillLesson = (file = audio()) => {
  fireEvent.change(screen.getByLabelText('Lesson title'), { target: { value: 'New lesson' } })
  fireEvent.change(screen.getByLabelText('Audio file'), { target: { files: [file] } })
}
const clickAdd = () => fireEvent.click(screen.getByRole('button', { name: 'Add lesson' }))

let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  vi.clearAllMocks()
  ping = stubPing() // the recovery refresh probes /api/public/ping first: the server answers unless a test flips it
  h.uploadToSignedUrl.mockResolvedValue({ error: null })
  h.createAudioUploadUrl.mockResolvedValue({ ok: true, data: { path: 'm1/new.mp3', token: 'tok' } })
  h.setLessonAudio.mockResolvedValue({ ok: true })
  h.addLesson.mockResolvedValue({ ok: true, data: { id: 'new' } })
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

// A second write while the refreshed module is in flight would act on stale rows: the card's controls stay disabled until the refreshed rows land,
// which holds only when each repaint runs inside the card's own transition (an ok and a rejected call both repaint).
describe('ModuleCard keeps its controls locked until the refreshed rows land', () => {
  const lockedThenReleased = async (gate: ReturnType<typeof holdNextRefresh>) => {
    await gate.started()
    expect(screen.getByRole('button', { name: /^(Publish|Unpublish)$/ })).toBeDisabled()
    await gate.release()
    await settled()
  }

  it.each(['ok', 'rejects'])('save (act): %s', async (kind) => {
    if (kind === 'ok') h.updateModule.mockResolvedValue({ ok: true })
    else h.updateModule.mockRejectedValue(new Error(RAW))
    const gate = holdNextRefresh(h.refresh)
    renderCard(); changeTitle(); clickSave()
    await lockedThenReleased(gate)
  })

  it.each(['ok', 'rejects'])('add lesson: %s', async (kind) => {
    if (kind === 'rejects') h.addLesson.mockRejectedValue(new Error(RAW))
    const gate = holdNextRefresh(h.refresh)
    renderCard(); fillLesson(); clickAdd()
    await lockedThenReleased(gate)
  })

  it.each(['ok', 'rejects'])('LessonRow remove: %s', async (kind) => {
    if (kind === 'ok') h.deleteLesson.mockResolvedValue({ ok: true })
    else h.deleteLesson.mockRejectedValue(new Error(RAW))
    const gate = holdNextRefresh(h.refresh)
    renderCard(); await confirmRemove()
    await gate.started()
    expect(screen.getByRole('button', { name: 'Remove', hidden: true })).toBeDisabled()
    expect(await dialogBtn('Removing…')).toBeDisabled()
    await gate.release()
    await waitFor(() => expect(rowRemove()).toBeEnabled())
  })

  it('NewModuleButton create: a rejected call keeps Create locked', async () => {
    h.createModule.mockRejectedValue(new Error(RAW))
    const gate = holdNextRefresh(h.refresh)
    render(<RefreshGate><NewModuleButton curriculumId="c1" existingTitles={[]} /></RefreshGate>)
    fireEvent.click(screen.getByRole('button', { name: 'Add module' }))
    fireEvent.change(await screen.findByLabelText('Title'), { target: { value: 'Brand new' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    await gate.started()
    expect(screen.getByRole('button', { name: 'Creating…' })).toBeDisabled()
    await gate.release()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Create' })).toBeEnabled())
  })
})

// Replace audio and Force retake: a second click while the refreshed rows are in flight would act on the stale lesson / certified list. Force retake's
// ok path never refreshes (the action keeps its own revalidate), so only its rejection (a lost response, a lost revalidate) has a refresh to hold.
describe('ModuleCard keeps Replace and Force retake locked until the refreshed rows land', () => {
  const pickReplace = () => fireEvent.change(screen.getByLabelText('Replace audio for Lesson One'), { target: { files: [audio('r.mp3')] } })

  it.each(['ok', 'rejects'])('replace audio: %s', async (kind) => {
    if (kind === 'rejects') h.createAudioUploadUrl.mockRejectedValue(new Error(RAW))
    const gate = holdNextRefresh(h.refresh)
    renderCard(); pickReplace()
    await gate.started()
    expect(screen.getByRole('button', { name: 'Replace' })).toBeDisabled()
    await gate.release()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Replace' })).toBeEnabled())
  })

  // Failure caught: Storage's own error text (bucket / policy / network wording) was shown on screen under the Replace control.
  it('replace audio: a failed Storage upload shows a fixed retry sentence, never the Storage text', async () => {
    h.uploadToSignedUrl.mockResolvedValue({ error: { message: RAW } })
    renderCard(); pickReplace()
    await msg('Upload failed — check your connection and try again.')
    rawAbsent(); crumb('audio-upload')
  })

  it('force retake: a rejected call keeps the panel locked', async () => {
    h.forceRetakeModule.mockRejectedValue(new Error(RAW))
    const gate = holdNextRefresh(h.refresh)
    renderCard(published()); openReopen(); await runReopen()
    await gate.started()
    expect(await dialogBtn('Reopening…')).toBeDisabled()
    await gate.release()
    await waitFor(() => expect(reopenTrigger()).toBeEnabled())
  })
})

describe('NewModuleButton.submit', () => {
  const openWith = async (titles: readonly string[]) => {
    const view = render(<NewModuleButton curriculumId="c1" existingTitles={titles} />)
    fireEvent.click(screen.getByRole('button', { name: 'Add module' }))
    fireEvent.change(await screen.findByLabelText('Title'), { target: { value: 'Brand new' } })
    return view
  }
  const open = () => openWith([])
  const create = () => fireEvent.click(screen.getByRole('button', { name: 'Create' }))
  const createSettled = () => waitFor(() => expect(screen.getByRole('button', { name: 'Create' })).toBeEnabled())

  it('ok → dialog closes + refresh ×1', async () => {
    h.createModule.mockResolvedValue({ ok: true })
    await open(); create()
    await waitFor(() => expect(h.createModule).toHaveBeenCalledWith(expect.objectContaining({ curriculumId: 'c1', title: 'Brand new', isRequired: true })))
    await waitFor(() => expect(screen.queryByText('New module')).toBeNull())
    expect(h.refresh).toHaveBeenCalledTimes(1)
  })

  it('returned failure → error shown, refresh ×0', async () => {
    h.createModule.mockResolvedValue({ ok: false, error: 'Title taken' })
    await open(); create()
    await waitFor(() => expect(h.createModule).toHaveBeenCalled())
    await msg('Title taken'); await createSettled()
    expect(h.refresh).not.toHaveBeenCalled()
  })

  it('rejects → message, breadcrumb, refresh ×1', async () => {
    h.createModule.mockRejectedValue(new Error(RAW))
    await open(); create()
    await waitFor(() => expect(h.createModule).toHaveBeenCalled())
    await msg('Add module failed — check your connection and try again. The module may already be created.')
    await createSettled()
    rawAbsent(); crumb('create-module')
    expect(h.refresh).toHaveBeenCalledTimes(1)
  })

  // Owner decision: after a rejected create the dialog stays open; before re-creating, the
  // refreshed list is checked for the same (normalized) title so a retry can't duplicate.
  it('rejected create, then the refreshed list HAS the title → blocked with the open-it message, no second create', async () => {
    h.createModule.mockRejectedValue(new Error(RAW))
    const { rerender } = await openWith([])
    create(); await createSettled()
    rerender(<NewModuleButton curriculumId="c1" existingTitles={['Brand New ']} />)
    create()
    await msg('A module named "Brand new" already exists — open it instead.')
    expect(h.createModule).toHaveBeenCalledTimes(1)
    expect(h.refresh).toHaveBeenCalledTimes(1)
  })

  // Catches a lost module read throwing away the draft and the duplicate check, so the same module is made twice.
  it('rejected create, then the list is lost → the draft stays and nothing is created; list back with the title → blocked', async () => {
    h.createModule.mockRejectedValue(new Error(RAW))
    const { rerender } = await openWith([])
    create(); await createSettled()
    rerender(<NewModuleButton curriculumId="c1" existingTitles={null} />)
    expect(screen.getByRole('button', { name: 'Add module', hidden: true })).toBeDisabled()
    expect(screen.getByLabelText('Title')).toHaveValue('Brand new')
    create()
    await msg('The module list had not loaded, so this click did not add anything. Check the list once it shows, then click again.')
    await createSettled()
    expect(h.createModule).toHaveBeenCalledTimes(1)
    rerender(<NewModuleButton curriculumId="c1" existingTitles={['Brand new']} />)
    create()
    await msg('A module named "Brand new" already exists — open it instead.')
    expect(h.createModule).toHaveBeenCalledTimes(1)
  })

  it('rejected create, list does NOT have it → the retry creates', async () => {
    h.createModule.mockRejectedValueOnce(new Error(RAW)).mockResolvedValueOnce({ ok: true })
    const { rerender } = await openWith([]); create(); await createSettled()
    // the refresh delivers the re-read list (a new array, without the title): the retry may now create
    rerender(<NewModuleButton curriculumId="c1" existingTitles={[]} />)
    create()
    await waitFor(() => expect(h.createModule).toHaveBeenCalledTimes(2))
  })

  it('a first create with a title that already exists is allowed (intentional duplicates)', async () => {
    h.createModule.mockResolvedValue({ ok: true })
    await openWith(['Brand new']); create()
    await waitFor(() => expect(h.createModule).toHaveBeenCalledTimes(1))
  })

  it('editing the title after a rejection clears the guard', async () => {
    h.createModule.mockRejectedValueOnce(new Error(RAW)).mockResolvedValueOnce({ ok: true })
    const { rerender } = await openWith([]); create(); await createSettled()
    rerender(<NewModuleButton curriculumId="c1" existingTitles={['Brand new']} />)
    // a trailing space: React drops a change event whose value is identical to the current one,
    // and this still normalizes to the same title as the list entry
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Brand new ' } })
    create()
    await waitFor(() => expect(h.createModule).toHaveBeenCalledTimes(2))
  })
})

describe('act() — updateModule save', () => {
  it('ok → refresh ×1', async () => {
    h.updateModule.mockResolvedValue({ ok: true })
    renderCard(); changeTitle(); clickSave()
    await waitFor(() => expect(h.updateModule).toHaveBeenCalledWith('m1', { title: 'Fire safety 2' }))
    await settled()
    expect(h.refresh).toHaveBeenCalledTimes(1)
  })

  it('returned failure → error shown, refresh ×0', async () => {
    h.updateModule.mockResolvedValue({ ok: false, error: 'Not allowed' })
    renderCard(); changeTitle(); clickSave()
    await waitFor(() => expect(h.updateModule).toHaveBeenCalledWith('m1', { title: 'Fire safety 2' }))
    await msg('Not allowed'); await settled()
    expect(h.refresh).not.toHaveBeenCalled()
  })

  it('rejects → message, breadcrumb, refresh ×1', async () => {
    h.updateModule.mockRejectedValue(new Error(RAW))
    renderCard(); changeTitle(); clickSave()
    await waitFor(() => expect(h.updateModule).toHaveBeenCalledWith('m1', { title: 'Fire safety 2' }))
    await msg('Save failed — check your connection and try again. The change may already be saved.')
    await settled()
    rawAbsent(); crumb('update-module')
    expect(h.refresh).toHaveBeenCalledTimes(1)
  })
})

describe('act() — Publish / Unpublish', () => {
  it('Publish ok → refresh ×1', async () => {
    h.setModuleStatus.mockResolvedValue({ ok: true })
    renderCard()
    fireEvent.click(screen.getByRole('button', { name: 'Publish' }))
    await waitFor(() => expect(h.setModuleStatus).toHaveBeenCalledWith('m1', 'published'))
    await settled()
    expect(h.refresh).toHaveBeenCalledTimes(1)
  })

  it('Publish returned failure → error shown, refresh ×0', async () => {
    h.setModuleStatus.mockResolvedValue({ ok: false, error: 'Needs an exam' })
    renderCard()
    fireEvent.click(screen.getByRole('button', { name: 'Publish' }))
    await waitFor(() => expect(h.setModuleStatus).toHaveBeenCalledWith('m1', 'published'))
    await msg('Needs an exam'); await settled()
    expect(h.refresh).not.toHaveBeenCalled()
  })

  it('Publish rejects → message, breadcrumb, refresh ×1', async () => {
    h.setModuleStatus.mockRejectedValue(new Error(RAW))
    renderCard()
    fireEvent.click(screen.getByRole('button', { name: 'Publish' }))
    await waitFor(() => expect(h.setModuleStatus).toHaveBeenCalledWith('m1', 'published'))
    await msg('Publish failed — check your connection and try again. The status may already be changed.')
    await settled()
    rawAbsent(); crumb('set-module-status')
    expect(h.refresh).toHaveBeenCalledTimes(1)
  })

  it('Unpublish rejects → message, breadcrumb, refresh ×1', async () => {
    h.setModuleStatus.mockRejectedValue(new Error(RAW))
    renderCard(published()); await confirmUnpublish()
    await waitFor(() => expect(h.setModuleStatus).toHaveBeenCalledWith('m1', 'draft'))
    await msg('Unpublish failed — check your connection and try again. The status may already be changed.')
    await settled()
    rawAbsent(); crumb('set-module-status')
    expect(h.refresh).toHaveBeenCalledTimes(1)
  })
})

describe('act() — Import exam', () => {
  const importArgs = expect.objectContaining({ moduleId: 'm1', rawQuestions: 'Q: x\nA) a\n*B) b' })

  it('ok → textarea cleared + refresh ×1', async () => {
    h.importExam.mockResolvedValue({ ok: true })
    renderCard(); typeRaw(); await confirmImport()
    await waitFor(() => expect(h.importExam).toHaveBeenCalledWith(importArgs))
    await waitFor(() => expect((document.querySelector('textarea') as HTMLTextAreaElement).value).toBe(''))
    await settled()
    expect(h.refresh).toHaveBeenCalledTimes(1)
  })

  it('returned failure → server error shown + refresh ×1 (the bank may be half-replaced)', async () => {
    h.importExam.mockResolvedValue({ ok: false, error: 'Row 3 is bad' })
    renderCard(); typeRaw(); await confirmImport()
    await waitFor(() => expect(h.importExam).toHaveBeenCalledWith(importArgs))
    await msg('Row 3 is bad'); await settled()
    expect((document.querySelector('textarea') as HTMLTextAreaElement).value).not.toBe('')
    expect(h.refresh).toHaveBeenCalledTimes(1)
  })

  it('rejects → message, breadcrumb, refresh ×1', async () => {
    h.importExam.mockRejectedValue(new Error(RAW))
    renderCard(); typeRaw(); await confirmImport()
    await waitFor(() => expect(h.importExam).toHaveBeenCalledWith(importArgs))
    await msg('Import failed — check your connection and try again. The question bank may already be replaced.')
    await settled()
    rawAbsent(); crumb('import-exam')
    expect(h.refresh).toHaveBeenCalledTimes(1)
  })
})

// The import writes every exam setting (training_import_exam upserts them), so the form must send back what is saved.
describe('Import exam keeps the saved exam settings', () => {
  const saved = (draw = 5) => makeModule({
    exam: { ...makeModule().exam!, pass_pct: 70, draw_count: draw, attempts_before_alert: 2, time_limit_seconds: 1800, show_answers_policy: 'never' },
    questionCount: 8,
  })
  const box = () => document.getElementById('draw-count-m1') as HTMLInputElement
  const card = (m: ModuleWithDetail) => <RefreshGate><ModuleCard module={m} open onToggle={() => {}} canEdit /></RefreshGate>

  // Catches a re-import silently resetting the pass mark, the draw, the time limit, the alert and the answers policy to the defaults.
  it('sends the saved settings, not the defaults, and says which ones are kept', async () => {
    h.importExam.mockResolvedValue({ ok: true })
    render(card(saved()))
    typeRaw(); await confirmImport()
    await waitFor(() => expect(h.importExam).toHaveBeenCalledWith(expect.objectContaining({
      passPct: 70, drawCount: 5, attemptsBeforeAlert: 2, timeLimitSeconds: 1800, showAnswersPolicy: 'never',
    })))
    expect(screen.getByText(/Pass mark 70%, 30-minute limit, .*Importing keeps these\./)).toBeTruthy()
  })

  // Catches a module's first import sending empty settings because there is no saved exam to copy.
  it('a module with no exam yet sends the defaults', async () => {
    h.importExam.mockResolvedValue({ ok: true })
    render(card(makeModule({ exam: null, questionCount: 0 })))
    typeRaw(); clickImport()
    await waitFor(() => expect(h.importExam).toHaveBeenCalledWith(expect.objectContaining({
      passPct: 80, drawCount: 10, attemptsBeforeAlert: 3, timeLimitSeconds: null, showAnswersPolicy: 'after_pass',
    })))
  })

  // Catches a box stuck on the value it mounted with (it would overwrite a newer saved draw), a refresh wiping a typed value,
  // and the box falling back to the old saved value between a successful import and the refreshed module.
  it('the questions-per-exam box follows the saved value until typed in, and keeps a typed value until the import succeeds', async () => {
    h.importExam.mockResolvedValueOnce({ ok: false, error: 'Row 3 is bad' }).mockResolvedValue({ ok: true })
    const view = render(card(saved(5)))
    expect(box().value).toBe('5')
    view.rerender(card(saved(6)))
    expect(box().value).toBe('6')
    fireEvent.change(box(), { target: { value: '8' } })
    view.rerender(card(saved(4)))
    expect(box().value).toBe('8')
    typeRaw(); await confirmImport()
    await msg('Row 3 is bad'); await settled()
    expect(box().value).toBe('8')
    await confirmImport()
    await waitFor(() => expect((document.querySelector('textarea') as HTMLTextAreaElement).value).toBe(''))
    await settled()
    expect(box().value).toBe('8') // the module props still carry the old exam
    view.rerender(card(saved(9)))
    expect(box().value).toBe('9')
  })
})

describe('Review questions after an import', () => {
  const bank = (stem: string) => ({ ok: true, data: [{
    id: stem, exam_id: 'e1', stem, options: [{ key: 'A', text: 'a' }, { key: 'B', text: 'b' }], correct_key: 'A', explanation: null, hint: null,
  }] })
  const toggleBank = (opts?: { hidden: boolean }) => fireEvent.click(screen.getByRole('button', { name: /^(Review|Hide) questions/, ...opts }))

  // Catches the admin checking the answer key of questions that were just retired, as if they were the current ones.
  // A returned error counts too: the save can commit and its reply be lost on the way back.
  it.each(['succeeds', 'returns an error', 'rejects'])('an import that %s drops the old bank: the review reads the bank again', async (kind) => {
    h.getExamQuestions.mockResolvedValueOnce(bank('Old question?')).mockResolvedValue(bank('New question?'))
    if (kind === 'succeeds') h.importExam.mockResolvedValue({ ok: true })
    else if (kind === 'returns an error') h.importExam.mockResolvedValue({ ok: false, error: 'Import did not save.' })
    else h.importExam.mockRejectedValue(new Error(RAW)) // the bank may already be replaced
    renderCard(); toggleBank(); await screen.findByText(/Old question\?/); await settled()
    typeRaw(); await confirmImport()
    await waitFor(() => expect(screen.queryByText(/Old question\?/)).toBeNull())
    await settled()
    toggleBank()
    await screen.findByText(/New question\?/)
    expect(screen.queryByText(/Old question\?/)).toBeNull()
  })

  // Catches a load that overlaps an import answering last and putting the retired bank back on screen.
  it('a load that answers after the import does not put the old bank back', async () => {
    const imported = deferred<{ ok: boolean }>()
    const loaded = deferred<ReturnType<typeof bank>>()
    h.importExam.mockReturnValue(imported.promise)
    h.getExamQuestions.mockReturnValueOnce(loaded.promise).mockResolvedValue(bank('New question?'))
    renderCard(); typeRaw(); await confirmImport()
    toggleBank({ hidden: true }) // the open box covers the card; the component still must not depend on that
    await act(async () => { imported.resolve({ ok: true }) })
    await act(async () => { loaded.resolve(bank('Old question?')) })
    await settled()
    expect(screen.queryByText(/Old question\?/)).toBeNull()
    toggleBank()
    await screen.findByText(/New question\?/)
  })
})

// The card still shows the old question count until the refreshed module arrives; an import in that window retires the bank just saved.
describe('Import again before the refreshed module arrives', () => {
  const card = (m: ModuleWithDetail) => <RefreshGate><ModuleCard module={m} open onToggle={() => {}} canEdit /></RefreshGate>
  const empty = () => makeModule({ exam: null, questionCount: 0 })

  it.each(['saved', 'returned an error', 'lost its answer'])('after an import that %s, the next one asks first, without a stale count', async (kind) => {
    ping.setReachable(false) // the refresh after the import does not run
    if (kind === 'saved') h.importExam.mockResolvedValue({ ok: true })
    else if (kind === 'returned an error') h.importExam.mockResolvedValue({ ok: false, error: 'Import did not save.' })
    else h.importExam.mockRejectedValue(new Error(RAW))
    const view = render(card(empty()))
    typeRaw(); clickImport() // no bank yet: no box
    await waitFor(() => expect(h.importExam).toHaveBeenCalledTimes(1))
    await settled(); await settleProbes()
    typeRaw(); clickImport()
    expect(await dialog()).toHaveTextContent('Replace the questions?')
    expect(h.importExam).toHaveBeenCalledTimes(1)
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    // the refreshed module arrives: its count is current again
    view.rerender(card(makeModule({ questionCount: 3 })))
    clickImport()
    expect(await dialog()).toHaveTextContent('Replace 3 questions?')
  })
})

// These four writes delete, retire or hide something: one stray click must not run them.
describe('confirm boxes', () => {
  it.each([
    ['Remove lesson', draft, () => fireEvent.click(screen.getByRole('button', { name: 'Remove' })), h.deleteLesson],
    ['Import exam over a bank', draft, () => { typeRaw(); clickImport() }, h.importExam],
    ['Unpublish', published, () => fireEvent.click(screen.getByRole('button', { name: 'Unpublish' })), h.setModuleStatus],
    ['Reopen for certified guards', published, () => openReopen(), h.forceRetakeModule],
  ])('%s: the click only opens the box, and Cancel writes nothing', async (_name, module, click, action) => {
    renderCard(module()); click()
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(action).not.toHaveBeenCalled()
  })

  // Catches an admin removing a lesson without being told that guards' records go with it.
  it('Remove lesson says which lesson, and that progress and signatures are lost for good', async () => {
    renderCard(); fireEvent.click(screen.getByRole('button', { name: 'Remove' }))
    expect(await dialog()).toHaveTextContent('Lesson One')
    expect(await dialog()).toHaveTextContent('progress and signatures for it are deleted with it and cannot be restored')
  })

  // Catches a tick left over from a cancelled box voiding every guard's signature on the next reopen.
  it('Cancel unticks "Content changed"; a ticked box is sent as a content update', async () => {
    h.forceRetakeModule.mockResolvedValue({ ok: true, data: { count: 1 } })
    renderCard(published()); openReopen()
    fireEvent.click(within(await dialog()).getByRole('checkbox'))
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    openReopen()
    expect(within(await dialog()).getByRole('checkbox')).not.toBeChecked()
    fireEvent.click(within(await dialog()).getByRole('checkbox'))
    await runReopen()
    await waitFor(() => expect(h.forceRetakeModule).toHaveBeenCalledWith('m1', { contentUpdate: true, operationId: expect.any(String) }))
  })

  // Catches the box that closed itself on a failure coming back still ticked (a lost response may already have bumped the version once).
  it.each(['returns an error', 'rejects'])('a reopen that %s closes the box and unticks "Content changed"', async (kind) => {
    if (kind === 'rejects') h.forceRetakeModule.mockRejectedValue(new Error(RAW))
    else h.forceRetakeModule.mockResolvedValue({ ok: false, error: 'No rights' })
    renderCard(published()); openReopen()
    fireEvent.click(within(await dialog()).getByRole('checkbox'))
    await runReopen()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await waitFor(() => expect(reopenTrigger()).toBeEnabled())
    openReopen()
    expect(within(await dialog()).getByRole('checkbox')).not.toBeChecked()
  })
})

describe('addLessonHandler', () => {
  const addArgs = expect.objectContaining({ moduleId: 'm1', type: 'audio', title: 'New lesson', audioPath: null })

  it('ok → fields reset + refresh ×1', async () => {
    renderCard(); fillLesson(); clickAdd()
    await waitFor(() => expect(h.addLesson).toHaveBeenCalledWith(addArgs))
    await waitFor(() => expect(h.setLessonAudio).toHaveBeenCalledWith({ lessonId: 'new', audioPath: 'm1/new.mp3' }))
    expect(h.createAudioUploadUrl).toHaveBeenCalledWith({ moduleId: 'm1', lessonId: 'new', fileName: 'a.mp3' })
    await waitFor(() => expect((screen.getByLabelText('Lesson title') as HTMLInputElement).value).toBe(''))
    await settled()
    expect(h.refresh).toHaveBeenCalledTimes(1)
  })

  it('addLesson returns { ok:false } → error shown, refresh ×0', async () => {
    h.addLesson.mockResolvedValue({ ok: false, error: 'Title taken' })
    renderCard(); fillLesson(); clickAdd()
    await waitFor(() => expect(h.addLesson).toHaveBeenCalledWith(addArgs))
    await msg('Title taken'); await settled()
    expect(h.createAudioUploadUrl).not.toHaveBeenCalled()
    expect(h.refresh).not.toHaveBeenCalled()
  })

  it('addLesson rejects → message, breadcrumb, refresh ×1', async () => {
    h.addLesson.mockRejectedValue(new Error(RAW))
    renderCard(); fillLesson(); clickAdd()
    await waitFor(() => expect(h.addLesson).toHaveBeenCalledWith(addArgs))
    await msg('Add lesson failed — check your connection and try again. The lesson may already be created.')
    await settled()
    rawAbsent(); crumb('add-lesson')
    expect(h.createAudioUploadUrl).not.toHaveBeenCalled()
    expect(h.refresh).toHaveBeenCalledTimes(1)
  })

  it('createAudioUploadUrl rejects after create → message, breadcrumb, refresh ×1', async () => {
    h.createAudioUploadUrl.mockRejectedValue(new Error(RAW))
    renderCard(); fillLesson(); clickAdd()
    await waitFor(() => expect(h.createAudioUploadUrl).toHaveBeenCalledWith({ moduleId: 'm1', lessonId: 'new', fileName: 'a.mp3' }))
    await msg('Upload failed — check your connection and try again. The lesson was created and the audio may already be attached — use Replace if it is missing.')
    await settled()
    rawAbsent(); crumb('upload-lesson-audio')
    expect(h.refresh).toHaveBeenCalledTimes(1)
  })

  it('setLessonAudio returns { ok:false } after create → partial message + refresh ×1', async () => {
    h.setLessonAudio.mockResolvedValue({ ok: false, error: 'Row locked' })
    renderCard(); fillLesson(); clickAdd()
    await waitFor(() => expect(h.setLessonAudio).toHaveBeenCalledWith({ lessonId: 'new', audioPath: 'm1/new.mp3' }))
    await msg('Lesson created, but the audio upload failed — use Replace to retry. (Row locked)')
    await settled()
    expect(h.refresh).toHaveBeenCalledTimes(1)
  })
})

describe('LessonRow.remove', () => {
  it('ok → refresh ×1', async () => {
    h.deleteLesson.mockResolvedValue({ ok: true })
    renderCard(); await confirmRemove()
    await waitFor(() => expect(h.deleteLesson).toHaveBeenCalledWith('l1'))
    await waitFor(() => expect(rowRemove()).toBeEnabled())
    expect(h.refresh).toHaveBeenCalledTimes(1)
  })

  it('returned failure → error shown, refresh ×0', async () => {
    h.deleteLesson.mockResolvedValue({ ok: false, error: 'In use' })
    renderCard(); await confirmRemove()
    await waitFor(() => expect(h.deleteLesson).toHaveBeenCalledWith('l1'))
    await msg('In use')
    await waitFor(() => expect(rowRemove()).toBeEnabled())
    expect(h.refresh).not.toHaveBeenCalled()
  })

  it('rejects → message, breadcrumb, refresh ×1', async () => {
    h.deleteLesson.mockRejectedValue(new Error(RAW))
    renderCard(); await confirmRemove()
    await waitFor(() => expect(h.deleteLesson).toHaveBeenCalledWith('l1'))
    await msg('Delete failed — check your connection and try again. The lesson may already be deleted.')
    await waitFor(() => expect(rowRemove()).toBeEnabled())
    rawAbsent(); crumb('delete-lesson')
    expect(h.refresh).toHaveBeenCalledTimes(1)
  })
})

describe('LessonRow.onPickReplace', () => {
  const pick = () => fireEvent.change(screen.getByLabelText('Replace audio for Lesson One'), { target: { files: [audio('r.mp3')] } })
  const rowSettled = () => waitFor(() => expect(screen.getByRole('button', { name: 'Replace' })).toBeEnabled())
  const signedArgs = { moduleId: 'm1', lessonId: 'l1', fileName: 'r.mp3' }

  it('ok → refresh ×1', async () => {
    renderCard(); pick()
    await waitFor(() => expect(h.createAudioUploadUrl).toHaveBeenCalledWith(signedArgs))
    await waitFor(() => expect(h.setLessonAudio).toHaveBeenCalledWith({ lessonId: 'l1', audioPath: 'm1/new.mp3' }))
    await rowSettled()
    expect(h.refresh).toHaveBeenCalledTimes(1)
  })

  it('returned failure → error shown, refresh ×0', async () => {
    h.setLessonAudio.mockResolvedValue({ ok: false, error: 'Row locked' })
    renderCard(); pick()
    await waitFor(() => expect(h.setLessonAudio).toHaveBeenCalledWith({ lessonId: 'l1', audioPath: 'm1/new.mp3' }))
    await msg('Row locked'); await rowSettled()
    expect(h.refresh).not.toHaveBeenCalled()
  })

  it('rejects → message, breadcrumb, refresh ×1', async () => {
    h.createAudioUploadUrl.mockRejectedValue(new Error(RAW))
    renderCard(); pick()
    await waitFor(() => expect(h.createAudioUploadUrl).toHaveBeenCalledWith(signedArgs))
    await msg('Upload failed — check your connection and try again. The audio may already be replaced.')
    await rowSettled()
    rawAbsent(); crumb('replace-lesson-audio')
    expect(h.refresh).toHaveBeenCalledTimes(1)
  })
})

describe('ForceRetakeControl.run (action keeps its revalidate)', () => {
  const boxClosed = () => waitFor(() => expect(reopenTrigger()).toBeEnabled())

  it('ok → summary shown, refresh ×0', async () => {
    h.forceRetakeModule.mockResolvedValue({ ok: true, data: { count: 2, replayed: false } })
    renderCard(published()); openReopen(); await runReopen()
    await waitFor(() => expect(h.forceRetakeModule).toHaveBeenCalledWith('m1', { contentUpdate: false, operationId: expect.any(String) }))
    await msg('Reopened for 2 guards.')
    await boxClosed()
    expect(h.refresh).not.toHaveBeenCalled()
  })

  it('returned failure → error shown, refresh ×0', async () => {
    h.forceRetakeModule.mockResolvedValue({ ok: false, error: 'No rights' })
    renderCard(published()); openReopen(); await runReopen()
    await waitFor(() => expect(h.forceRetakeModule).toHaveBeenCalledWith('m1', { contentUpdate: false, operationId: expect.any(String) }))
    await msg('No rights'); await boxClosed()
    expect(h.refresh).not.toHaveBeenCalled()
  })

  it('rejects → message, breadcrumb, refresh ×1', async () => {
    h.forceRetakeModule.mockRejectedValue(new Error(RAW))
    renderCard(published()); openReopen(); await runReopen()
    await waitFor(() => expect(h.forceRetakeModule).toHaveBeenCalledWith('m1', { contentUpdate: false, operationId: expect.any(String) }))
    await msg('No answer came back, so the module may or may not have been reopened. Please check before trying again.')
    await boxClosed()
    rawAbsent(); crumb('force-retake')
    expect(h.refresh).toHaveBeenCalledTimes(1)
  })

  // Unresolved operation ids outlive the component (a module-scope map), so each test below takes its own module id:
  // an id left over from another test could stand in for one this test never stored.
  const sentIds = () => h.forceRetakeModule.mock.calls.map((c) => c[1].operationId as string)
  const reopen = async (tick = false) => {
    openReopen()
    if (tick) fireEvent.click(within(await dialog()).getByRole('checkbox'))
    await runReopen()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await boxClosed()
  }

  // Catches a retry of a reopen that did commit (its answer lost) going out under a new id and running twice, or a later
  // reopen reusing a finished one's id and doing nothing.
  it('keeps the operation id until an ok answer; each tick keeps its own', async () => {
    const refused = { ok: false, error: 'No rights' }
    h.forceRetakeModule.mockReset()
      .mockRejectedValueOnce(new Error(RAW)).mockResolvedValueOnce(refused)
      .mockResolvedValueOnce({ ok: true, data: { count: 2, replayed: false } })
      .mockResolvedValue(refused)
    renderCard(published({ id: 'm-ids' }))
    for (const tick of [false, false, false, false, true, false]) await reopen(tick)
    const [lost, retry, confirmed, next, changed, back] = sentIds()
    expect([retry, confirmed]).toEqual([lost, lost])
    expect(next).not.toBe(lost)
    expect(changed).not.toBe(next)
    // the unticked reopen is still unanswered: trying another tick in between must not drop its id
    expect(back).toBe(next)
  })

  // Catches the id being lost with the control when the card is collapsed, so a retry runs the reopen a second time.
  it('a retry after the card was collapsed and expanded again sends the same id', async () => {
    h.forceRetakeModule.mockRejectedValue(new Error(RAW))
    const card = (open: boolean) => <RefreshGate><ModuleCard module={published({ id: 'm-remount' })} open={open} onToggle={() => {}} canEdit /></RefreshGate>
    const view = render(card(true))
    await reopen()
    view.rerender(card(false))
    expect(screen.queryByRole('button', { name: REOPEN })).toBeNull()
    view.rerender(card(true))
    await reopen()
    const [lost, retry] = sentIds()
    expect(retry).toBe(lost)
  })

  // Catches "Reopened for N guards" shown when the database only recognised an earlier operation and reopened nobody, or
  // that finished id being sent again on the next confirm.
  it('a replayed answer says the earlier reopen had gone through, and the next confirm is a new operation', async () => {
    h.forceRetakeModule
      .mockRejectedValueOnce(new Error(RAW))
      .mockResolvedValueOnce({ ok: true, data: { count: 2, replayed: true } })
      .mockResolvedValueOnce({ ok: true, data: { count: 1, replayed: false } })
    renderCard(published({ id: 'm-replay' }))
    await reopen()
    await reopen()
    await msg('Your earlier reopen had already gone through (for 2 guards). Nothing was changed now. To reopen the module once more, confirm again.')
    expect(screen.queryByText(/Reopened for/)).toBeNull()
    await reopen()
    await msg('Reopened for 1 guard.')
    const [lost, retry, fresh] = sentIds()
    expect(retry).toBe(lost)
    expect(fresh).not.toBe(lost)
  })
})

// A lesson row may exist from the moment addLesson succeeds. From then on the add form is
// reset on every exit (so a second click cannot create a duplicate); before that, it is kept.
describe('addLessonHandler — add form after the create', () => {
  const user = userEvent.setup({ applyAccept: false })
  const titleInput = () => screen.getByLabelText('Lesson title') as HTMLInputElement
  const fileInput = () => screen.getByLabelText('Audio file') as HTMLInputElement
  const fillReal = async () => {
    fireEvent.change(titleInput(), { target: { value: 'New lesson' } })
    await user.upload(fileInput(), audio())
    expect(fileInput().value).not.toBe('')
  }
  const expectReset = async () => {
    await waitFor(() => expect(titleInput().value).toBe(''))
    expect(fileInput().value).toBe('')
    // the file STATE is cleared too: a fresh title alone leaves Add disabled until a file is chosen
    fireEvent.change(titleInput(), { target: { value: 'Another' } })
    expect(screen.getByRole('button', { name: 'Add lesson' })).toBeDisabled()
  }
  const expectKept = () => {
    expect(titleInput().value).toBe('New lesson')
    expect(fileInput().value).not.toBe('')
    expect(screen.getByRole('button', { name: 'Add lesson' })).toBeEnabled()
  }

  it('ok → whole form reset (title, file state, file input)', async () => {
    renderCard(); await fillReal(); clickAdd()
    await waitFor(() => expect(h.setLessonAudio).toHaveBeenCalled())
    await settled()
    await expectReset()
    expect(h.refresh).toHaveBeenCalledTimes(1)
  })

  it('upload chain returns { ok:false } after create → form reset, refresh ×1', async () => {
    h.setLessonAudio.mockResolvedValue({ ok: false, error: 'Row locked' })
    renderCard(); await fillReal(); clickAdd()
    await msg('Lesson created, but the audio upload failed — use Replace to retry. (Row locked)')
    await settled()
    await expectReset()
    expect(h.refresh).toHaveBeenCalledTimes(1)
  })

  it('upload chain rejects after create → form reset, refresh ×1', async () => {
    h.createAudioUploadUrl.mockRejectedValue(new Error(RAW))
    renderCard(); await fillReal(); clickAdd()
    await msg('Upload failed — check your connection and try again. The lesson was created and the audio may already be attached — use Replace if it is missing.')
    await settled()
    await expectReset()
    expect(h.refresh).toHaveBeenCalledTimes(1)
  })

  it('addLesson returns { ok:false } (nothing created) → form kept, refresh ×0', async () => {
    h.addLesson.mockResolvedValue({ ok: false, error: 'Title taken' })
    renderCard(); await fillReal(); clickAdd()
    await msg('Title taken'); await settled()
    expectKept()
    expect(h.refresh).not.toHaveBeenCalled()
  })

  it('addLesson rejects (may or may not exist) → form kept, refresh ×1', async () => {
    h.addLesson.mockRejectedValue(new Error(RAW))
    renderCard(); await fillReal(); clickAdd()
    await msg('Add lesson failed — check your connection and try again. The lesson may already be created.')
    await settled()
    expectKept()
    expect(h.refresh).toHaveBeenCalledTimes(1)
  })
})

// Read-only loads: nothing is written, so a rejection shows the neutral message through the
// component's existing error line, adds a breadcrumb, and NEVER refreshes.
describe('read-only loads reject', () => {
  const LOAD_MSG = 'Load failed — check your connection and try again.'

  it('ModuleCard.toggleReview → getExamQuestions rejects: message, breadcrumb, panel closes, refresh ×0', async () => {
    h.getExamQuestions.mockRejectedValue(new Error(RAW))
    renderCard()
    fireEvent.click(screen.getByRole('button', { name: 'Review questions (1)' }))
    await waitFor(() => expect(h.getExamQuestions).toHaveBeenCalledWith('e1'))
    await msg(LOAD_MSG)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Review questions (1)' })).toBeEnabled())
    rawAbsent(); crumb('exam-questions')
    expect(screen.getByRole('button', { name: 'Review questions (1)' })).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText('Loading…')).toBeNull()
    expect(h.refresh).not.toHaveBeenCalled()
    // a retry works once the network is back
    h.getExamQuestions.mockResolvedValue({ ok: true, data: [] })
    fireEvent.click(screen.getByRole('button', { name: 'Review questions (1)' }))
    await waitFor(() => expect(h.getExamQuestions).toHaveBeenCalledTimes(2))
    await screen.findByText('No questions in this bank yet.')
  })

  it('ModuleCard.toggleReview → returned failure: server error, no breadcrumb', async () => {
    h.getExamQuestions.mockResolvedValue({ ok: false, error: 'Admins only' })
    renderCard()
    fireEvent.click(screen.getByRole('button', { name: 'Review questions (1)' }))
    await msg('Admins only')
    expect(h.breadcrumb).not.toHaveBeenCalled()
    expect(h.refresh).not.toHaveBeenCalled()
  })

  it('LessonRow.loadPreview → getLessonAudioSignedUrl rejects: message, breadcrumb, refresh ×0', async () => {
    h.getLessonAudioSignedUrl.mockRejectedValue(new Error(RAW))
    renderCard()
    fireEvent.click(screen.getByRole('button', { name: '▶ Preview' }))
    await waitFor(() => expect(h.getLessonAudioSignedUrl).toHaveBeenCalledWith('l1'))
    await msg(LOAD_MSG)
    await waitFor(() => expect(screen.getByRole('button', { name: '▶ Preview' })).toBeEnabled())
    rawAbsent(); crumb('lesson-audio-preview')
    expect(document.querySelector('audio')).toBeNull()
    expect(h.refresh).not.toHaveBeenCalled()
  })

  it('LessonRow.loadPreview → returned failure: server error, no breadcrumb', async () => {
    h.getLessonAudioSignedUrl.mockResolvedValue({ ok: false, error: 'No audio' })
    renderCard()
    fireEvent.click(screen.getByRole('button', { name: '▶ Preview' }))
    await msg('No audio')
    expect(h.breadcrumb).not.toHaveBeenCalled()
    expect(h.refresh).not.toHaveBeenCalled()
  })
})

// Recovery refreshes go through useSafeRefresh (lib/ui/safe-refresh.ts): a rejected call with the server unreachable must not refresh
// (Next 16.4.3 would hard-reload the page and drop the typed edits); it shows the connection toast and keeps the failure text.
describe('recovery refresh with the server unreachable', () => {
  const connectionToast = (text: string) =>
    waitFor(() => expect(toast.error).toHaveBeenCalledWith(text, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
  const SAVE_MSG = 'Save failed — check your connection and try again. The change may already be saved.'

  it('act() save rejects: no refresh, the unsaved-edits toast, the failure text and the typed title stay', async () => {
    ping.setReachable(false)
    h.updateModule.mockRejectedValue(new Error(RAW))
    renderCard(); changeTitle(); clickSave()
    await msg(SAVE_MSG); await settled()
    await connectionToast(UNSAVED_EDITS_TOAST_TEXT)
    await settleProbes()
    expect(h.refresh).not.toHaveBeenCalled()
    expect(screen.getByText(SAVE_MSG)).toBeTruthy()
    expect(screen.getByLabelText('Title')).toHaveValue('Fire safety 2')
  })

  it('a returned failure after an unreachable rejection still re-reads (the earlier write may have landed)', async () => {
    ping.setReachable(false)
    h.setModuleStatus.mockRejectedValueOnce(new Error(RAW))
    renderCard()
    fireEvent.click(screen.getByRole('button', { name: 'Publish' }))
    await msg('Publish failed — check your connection and try again. The status may already be changed.'); await settled()
    await connectionToast(OFFLINE_TOAST_TEXT)
    await settleProbes()
    expect(h.refresh).not.toHaveBeenCalled()
    ping.setReachable(true)
    h.setModuleStatus.mockResolvedValueOnce({ ok: false, error: 'Needs an exam' })
    fireEvent.click(screen.getByRole('button', { name: 'Publish' }))
    await msg('Needs an exam'); await settled()
    await waitFor(() => expect(h.refresh).toHaveBeenCalledTimes(1))
  })

  it('NewModuleButton rejects: no refresh, the unsaved-edits toast, the typed title stays', async () => {
    ping.setReachable(false)
    h.createModule.mockRejectedValue(new Error(RAW))
    render(<NewModuleButton curriculumId="c1" existingTitles={[]} />)
    fireEvent.click(screen.getByRole('button', { name: 'Add module' }))
    fireEvent.change(await screen.findByLabelText('Title'), { target: { value: 'Brand new' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    await msg('Add module failed — check your connection and try again. The module may already be created.')
    await waitFor(() => expect(screen.getByRole('button', { name: 'Create' })).toBeEnabled())
    await connectionToast(UNSAVED_EDITS_TOAST_TEXT)
    await settleProbes()
    expect(h.refresh).not.toHaveBeenCalled()
    expect(screen.getByLabelText('Title')).toHaveValue('Brand new')
  })

  // A rejected create that could not re-read the list may have landed; the actions insert unconditionally, so the
  // next click must re-read before it can insert again (a silent recovery fires no `online` event).
  const RECHECK_DONE = 'Check the list: the earlier save may have gone through. Click again to add it.'
  const RECHECK_LESSONS = 'Check the lessons: the earlier save may have gone through. Click again to add it.'
  const RECHECK_FAILED = "Couldn't check whether the earlier save went through. Check your connection, then click again."

  it('NewModuleButton: rejected create + unreachable → clicks re-read and never insert until the refreshed list ARRIVES', async () => {
    ping.setReachable(false)
    h.createModule.mockRejectedValueOnce(new Error(RAW)).mockResolvedValue({ ok: true })
    const view = render(<NewModuleButton curriculumId="c1" existingTitles={[]} />)
    fireEvent.click(screen.getByRole('button', { name: 'Add module' }))
    fireEvent.change(await screen.findByLabelText('Title'), { target: { value: 'Brand new' } })
    const create = () => fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    const createSettled = () => waitFor(() => expect(screen.getByRole('button', { name: 'Create' })).toBeEnabled())
    create()
    await msg('Add module failed — check your connection and try again. The module may already be created.')
    await createSettled(); await settleProbes()
    expect(h.createModule).toHaveBeenCalledTimes(1)
    // still unreachable: the re-read cannot run, so the click stops with the could-not-check text
    create()
    await msg(RECHECK_FAILED); await createSettled(); await settleProbes()
    expect(h.createModule).toHaveBeenCalledTimes(1)
    expect(h.refresh).not.toHaveBeenCalled()
    // the browser reports back online: the armed re-run dispatches the refresh OUTSIDE the transition, but no new list is in yet
    ping.setReachable(true)
    window.dispatchEvent(new Event('online'))
    await waitFor(() => expect(h.refresh).toHaveBeenCalledTimes(1))
    await createSettled() // the re-run refresh runs inside the transition: the button reads "Creating…" until it lands
    create()
    await msg(RECHECK_DONE); await createSettled()
    expect(h.createModule).toHaveBeenCalledTimes(1)
    expect(h.refresh).toHaveBeenCalledTimes(2)
    // the refreshed list arrives (new props): the next click creates
    view.rerender(<NewModuleButton curriculumId="c1" existingTitles={[]} />)
    create()
    await waitFor(() => expect(h.createModule).toHaveBeenCalledTimes(2))
  })

  it('add lesson: rejected addLesson + unreachable → clicks re-read and never insert until the refreshed lessons ARRIVE', async () => {
    ping.setReachable(false)
    h.addLesson.mockRejectedValueOnce(new Error(RAW)).mockResolvedValue({ ok: true, data: { id: 'new' } })
    const m = draft()
    const view = render(<ModuleCard module={m} open onToggle={() => {}} canEdit />)
    fillLesson(); clickAdd()
    await msg('Add lesson failed — check your connection and try again. The lesson may already be created.')
    await settled(); await settleProbes()
    expect(h.addLesson).toHaveBeenCalledTimes(1)
    clickAdd()
    await msg(RECHECK_FAILED); await settled(); await settleProbes()
    expect(h.addLesson).toHaveBeenCalledTimes(1)
    expect(h.refresh).not.toHaveBeenCalled()
    // back online: the armed re-run dispatches the refresh outside the transition, but the module props have not changed yet
    ping.setReachable(true)
    window.dispatchEvent(new Event('online'))
    await waitFor(() => expect(h.refresh).toHaveBeenCalledTimes(1))
    await settled() // the re-run refresh runs inside the card's transition now: Add lesson is locked until it lands
    clickAdd()
    await msg(RECHECK_LESSONS); await settled()
    expect(h.addLesson).toHaveBeenCalledTimes(1)
    expect(h.refresh).toHaveBeenCalledTimes(2)
    expect(screen.getByLabelText('Lesson title')).toHaveValue('New lesson')
    // the refreshed module arrives (new lessons array): the next click adds
    view.rerender(<ModuleCard module={makeModule()} open onToggle={() => {}} canEdit />)
    clickAdd()
    await waitFor(() => expect(h.addLesson).toHaveBeenCalledTimes(2))
  })

  it('add lesson: the upload chain rejects after create (form reset) → the plain connection toast, no refresh', async () => {
    ping.setReachable(false)
    h.createAudioUploadUrl.mockRejectedValue(new Error(RAW))
    renderCard(); fillLesson(); clickAdd()
    await msg('Upload failed — check your connection and try again. The lesson was created and the audio may already be attached — use Replace if it is missing.')
    await settled()
    await connectionToast(OFFLINE_TOAST_TEXT)
    await settleProbes()
    expect(h.refresh).not.toHaveBeenCalled()
    expect(screen.getByLabelText('Lesson title')).toHaveValue('')
  })

  it('LessonRow.remove rejects: no refresh, the connection toast, the failure text stays', async () => {
    ping.setReachable(false)
    h.deleteLesson.mockRejectedValue(new Error(RAW))
    renderCard(); await confirmRemove()
    const text = 'Delete failed — check your connection and try again. The lesson may already be deleted.'
    await msg(text)
    await waitFor(() => expect(rowRemove()).toBeEnabled())
    await connectionToast(OFFLINE_TOAST_TEXT)
    await settleProbes()
    expect(h.refresh).not.toHaveBeenCalled()
    expect(screen.getByText(text)).toBeTruthy()
  })

  it('LessonRow replace: a returned failure after an unreachable rejection still re-reads', async () => {
    ping.setReachable(false)
    h.createAudioUploadUrl.mockRejectedValueOnce(new Error(RAW))
    renderCard()
    const pick = () => fireEvent.change(screen.getByLabelText('Replace audio for Lesson One'), { target: { files: [audio()] } })
    pick()
    await msg('Upload failed — check your connection and try again. The audio may already be replaced.')
    await waitFor(() => expect(rowRemove()).toBeEnabled())
    await settleProbes()
    expect(h.refresh).not.toHaveBeenCalled()
    ping.setReachable(true)
    h.createAudioUploadUrl.mockResolvedValueOnce({ ok: false, error: 'Bad file' })
    pick()
    await msg('Bad file')
    await waitFor(() => expect(h.refresh).toHaveBeenCalledTimes(1))
  })

  it('ForceRetakeControl rejects: no refresh, the connection toast, the failure text stays; a returned error afterwards still re-reads', async () => {
    ping.setReachable(false)
    h.forceRetakeModule.mockRejectedValueOnce(new Error(RAW))
    renderCard(published()); openReopen(); await runReopen()
    const text = 'No answer came back, so the module may or may not have been reopened. Please check before trying again.'
    await msg(text)
    await waitFor(() => expect(reopenTrigger()).toBeEnabled())
    await connectionToast(OFFLINE_TOAST_TEXT)
    await settleProbes()
    expect(h.refresh).not.toHaveBeenCalled()
    expect(screen.getByText(text)).toBeTruthy()
    ping.setReachable(true)
    h.forceRetakeModule.mockResolvedValueOnce({ ok: false, error: 'No rights' })
    openReopen(); await runReopen()
    await msg('No rights')
    await waitFor(() => expect(h.refresh).toHaveBeenCalledTimes(1))
  })
})
