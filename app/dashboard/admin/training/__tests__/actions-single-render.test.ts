import { isDeepStrictEqual } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { requireAdminSectionEdit, requireSectionEdit } from '@/lib/admin-rbac/require'
import { createAdminClient } from '@/lib/supabase/admin'
import { logAuditEvent, resolveAuditContext } from '@/lib/audit-log'
import { analyzeFile } from '@/__tests__/helpers/action-calls'
import type { CadenceExpected } from '@/lib/training/cadence-write'

// Admin Training writes must not revalidatePath: every caller router.refresh()es
// on every path where the write may have landed (ModuleEditor, CurriculumAssignmentPanel,
// CurriculumSelector, settings cards, RetroExemptionsPanel), and a revalidate makes the
// action response carry a second full render. KEEP: forceRetakeModule (its caller does not
// refresh on success) and createCurriculum (its caller only pushes, and on Next 16 a
// push-only caller leaves Back/Forward stale unless the action revalidated).

const FILE = 'app/dashboard/admin/training/actions.ts'
const NO_REVALIDATE_EVER = ['createAudioUploadUrl', 'getLessonAudioSignedUrl', 'getExamQuestions', 'previewCadenceImpact', 'previewCadenceClear']
const KEEP = ['forceRetakeModule', 'createCurriculum']
const DROP = ['createModule', 'updateModule', 'addLesson', 'deleteLesson', 'setLessonAudio', 'setLessonVideoUrl', 'importExam', 'setModuleStatus',
  'addCurriculumAssignment', 'removeCurriculumAssignment', 'updateCurriculum',
  'setTrainingGateMode', 'setRetroEnforcementMode', 'setCurriculumRetroEnforced', 'setRetroGraceDays', 'setRefresherDueSoonDays',
  'addRetroExemption', 'removeRetroExemption', 'setAssignmentCadence', 'clearAssignmentCadence', 'setModuleCadence',
  'clearModuleCadence', 'bulkSetCadence', 'setRetroScheduledHardAt']

describe('admin training actions — single render per click', () => {
  const m = analyzeFile(FILE)
  it('every export is classified', () => {
    expect([...m.actions].sort()).toEqual([...DROP, ...KEEP, ...NO_REVALIDATE_EVER].sort())
  })
  for (const a of [...DROP, ...NO_REVALIDATE_EVER]) {
    it(`${a} never reaches revalidatePath`, () => expect(m.reaches(a, 'revalidatePath')).toBe(false))
  }
  for (const a of KEEP) {
    it(`${a} keeps its revalidate`, () => expect(m.reaches(a, 'revalidatePath')).toBe(true))
  }
})

// Behavioural: a real action run returns { ok: true } and never calls revalidatePath
// (the AST guard above proves the shape; this proves the value path end to end).
const h = vi.hoisted(() => ({
  revalidatePath: vi.fn(),
  getRetroLockPreview: vi.fn(async () => ({ locked: 5, newlyLocked: 2 })),
  getRetroSwitchBasis: vi.fn(async () => ({
    curriculumIds: ['c-enforced'],
    exemptions: [{ id: 'x-exempt', curriculum_id: 'c-enforced', detachment_id: 'd-exempt' }],
    modules: [{ id: 'm-1', curriculum_id: 'c-enforced', refresher_interval_value: 90, refresher_interval_unit: 'days' }],
  })),
  savedSettings: vi.fn(async () => ({ retroEnforcementMode: 'soft', retroGraceDays: 14 })),
  rpc: vi.fn(async (_fn: string, _args: Record<string, unknown>) => ({ data: true as boolean | null, error: null })),
  upserts: [] as Record<string, unknown>[],
  lessonUpdates: [] as unknown[],
  lessonFilters: [] as unknown[][],
  inserts: [] as Record<string, unknown>[],
  cadenceRows: [] as Record<string, unknown>[],
  // The other tables a refresher clear reads, by name; training_cadence_overrides is read from cadenceRows.
  cadenceReads: {} as Record<string, unknown[]>,
  // Runs when the clear call reaches the database: after the action's re-read, before anything is compared or deleted.
  beforeClear: null as null | (() => void),
  lessonUpdateResult: { data: { id: 'l-1' }, error: null } as { data: { id: string } | null; error: { message: string; code?: string } | null },
}))
vi.mock('next/cache', () => ({ revalidatePath: h.revalidatePath }))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireSectionEdit: vi.fn(async () => ({ ok: true, access: { isAdmin: true } })),
  requireAdminSectionEdit: vi.fn(async () => ({ ok: true, access: { isAdmin: true } })),
}))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: vi.fn(async () => ({ allowed: true })),
  rateLimitError: vi.fn(() => ({ message: 'rate limited' })),
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({ auth: { getUser: async () => ({ data: { user: { id: 'u-1' } } }) } })),
}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: vi.fn(() => ({
    from: (table: string) => ({
      select: () => {
        const rows = table === 'training_cadence_overrides' ? h.cadenceRows : h.cadenceReads[table]
        if (!rows) return { eq: () => ({ maybeSingle: async () => ({ data: { value: 'soft' } }), order: () => ({ limit: () => ({ maybeSingle: async () => ({ data: null }) }) }) }) }
        const q: any = { eq: () => q, is: () => q, not: () => q, in: () => q, order: () => q,
          range: async () => ({ data: rows, error: null }), maybeSingle: async () => ({ data: rows[0] ?? null, error: null }) }
        return q
      },
      upsert: async (row: Record<string, unknown>) => { h.upserts.push(row); return { error: null } },
      update: (patch: unknown) => {
        h.lessonUpdates.push(patch)
        return {
          eq: (...a: unknown[]) => {
            h.lessonFilters.push(a)
            return { eq: (...b: unknown[]) => { h.lessonFilters.push(b); return { select: () => ({ maybeSingle: async () => h.lessonUpdateResult }) } } }
          },
        }
      },
      insert: (row: Record<string, unknown>) => { h.inserts.push(row); return { select: () => ({ single: async () => ({ data: { id: 'c-1' }, error: null }) }) } },
    }),
    // clear_training_cadence_override: deletes the row by id only while the rules sent are still the stored ones.
    rpc: async (fn: string, args: { p_override_id: string; p_rules: unknown }) => {
      if (fn !== 'clear_training_cadence_override') return h.rpc(fn, args)
      h.beforeClear?.()
      const row = h.cadenceRows.find((r) => r.id === args.p_override_id)
      if (!row) return { data: 'changed', error: null }
      const byId = (list: any[]) => [...list].sort((a, b) => String(a.id).localeCompare(String(b.id)))
      const sent = args.p_rules as { client_id: unknown; due_soon_value: unknown; modules: unknown[]; overrides: unknown[] }
      const site = (h.cadenceReads.detachments as any[] | undefined)?.find((d) => d.id === row.detachment_id)
      const live = {
        client_id: row.detachment_id ? site?.client_id ?? null : row.client_id,
        due_soon_value: (h.cadenceReads.app_settings as any[] | undefined)?.[0]?.value ?? null,
        modules: byId((h.cadenceReads.training_modules as any[]).map((m) => ({ id: m.id, value: m.refresher_interval_value, unit: m.refresher_interval_unit }))),
        overrides: byId(h.cadenceRows.map((o) => ({ id: o.id, module_id: o.module_id, detachment_id: o.detachment_id, client_id: o.client_id,
          mode: o.mode, value: o.refresher_interval_value, unit: o.refresher_interval_unit }))),
      }
      if (!isDeepStrictEqual(live, { client_id: sent.client_id, due_soon_value: sent.due_soon_value, modules: byId(sent.modules), overrides: byId(sent.overrides) })) return { data: 'changed', error: null }
      h.cadenceRows = h.cadenceRows.filter((r) => r !== row)
      return { data: 'cleared', error: null }
    },
  })),
}))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: vi.fn(async () => undefined),
  resolveAuditContext: vi.fn(async () => ({ actor: { id: 'u-1', email: 'admin@example.test', role: 'admin' }, ip: '203.0.113.7', userAgent: 'vitest' })),
}))
vi.mock('@/lib/training/retro-admin', () => ({ getRetroLockPreview: h.getRetroLockPreview, getRetroSwitchBasis: h.getRetroSwitchBasis }))
vi.mock('@/lib/training/settings', async (original) => ({
  ...(await original<typeof import('@/lib/training/settings')>()), getTrainingDashboardSettingsStrict: h.savedSettings,
}))

describe('admin training actions — behaviour', () => {
  beforeEach(() => h.revalidatePath.mockClear())
  it("setTrainingGateMode('hard') returns ok and never revalidates", async () => {
    const { setTrainingGateMode } = await import('../actions')
    const res = await setTrainingGateMode('hard')
    expect(res).toEqual({ ok: true })
    expect(h.revalidatePath).not.toHaveBeenCalled()
  })

  it('createCurriculum returns the new id and revalidates the training route once', async () => {
    const { createCurriculum } = await import('../actions')
    const res = await createCurriculum({ key: 'foot_locker', name: 'Foot Locker', description: null, appliesTo: 'client' })
    expect(res).toEqual({ ok: true, data: { id: 'c-1' } })
    expect(h.revalidatePath).toHaveBeenCalledTimes(1)
    expect(h.revalidatePath).toHaveBeenCalledWith('/dashboard/admin/training')
  })

  it('a refused createCurriculum (blank name) does not revalidate', async () => {
    const { createCurriculum } = await import('../actions')
    const res = await createCurriculum({ key: 'foot_locker', name: '  ', description: null, appliesTo: 'client' })
    expect(res).toEqual({ ok: false, error: 'Name is required.' })
    expect(h.revalidatePath).not.toHaveBeenCalled()
  })
})

// A lesson's video link was only editable by a database edit. The write goes through the service-role client, so the
// gate and the link check must hold server-side, whatever the form sent.
describe('setLessonVideoUrl', () => {
  beforeEach(() => {
    h.lessonUpdates.length = 0
    h.lessonFilters.length = 0
    h.lessonUpdateResult = { data: { id: 'l-1' }, error: null }
  })

  it('refuses a caller without training edit as an admin: nothing is written', async () => {
    vi.mocked(requireAdminSectionEdit).mockResolvedValueOnce({ ok: false, error: 'Only admins can change lesson video links' } as never)
    const { setLessonVideoUrl } = await import('../actions')
    const res = await setLessonVideoUrl({ lessonId: 'l-1', videoUrl: 'https://youtu.be/abcdefghijk' })
    expect(res).toEqual({ ok: false, error: 'Only admins can change lesson video links' })
    expect(h.lessonUpdates).toEqual([])
  })

  it('saves the trimmed link for an admin with training edit', async () => {
    const { setLessonVideoUrl } = await import('../actions')
    const res = await setLessonVideoUrl({ lessonId: 'l-1', videoUrl: '  https://youtu.be/abcdefghijk  ' })
    expect(res).toEqual({ ok: true })
    expect(h.lessonUpdates).toEqual([{ video_url: 'https://youtu.be/abcdefghijk' }])
    // The write must hit only the submitted lesson, and only if it is a video lesson.
    expect(h.lessonFilters).toEqual([['id', 'l-1'], ['type', 'video']])
  })

  it('stores the normalised absolute URL, so a scheme-only form cannot resolve against the app page', async () => {
    const { setLessonVideoUrl } = await import('../actions')
    const res = await setLessonVideoUrl({ lessonId: 'l-1', videoUrl: 'https:example.com/video' })
    expect(res).toEqual({ ok: true })
    expect(h.lessonUpdates).toEqual([{ video_url: 'https://example.com/video' }])
  })

  it.each(['', '   ', 'not a link', 'javascript:alert(1)', 'ftp://example.com/v.mp4'])('refuses %j server-side without writing', async (bad) => {
    const { setLessonVideoUrl } = await import('../actions')
    const res = await setLessonVideoUrl({ lessonId: 'l-1', videoUrl: bad })
    expect(res.ok).toBe(false)
    expect(h.lessonUpdates).toEqual([])
  })

  it('says so when the lesson is gone or is not a video lesson, and never leaks a database message', async () => {
    const { setLessonVideoUrl } = await import('../actions')
    h.lessonUpdateResult = { data: null, error: null }
    const gone = await setLessonVideoUrl({ lessonId: 'l-1', videoUrl: 'https://youtu.be/abcdefghijk' })
    expect(gone).toEqual({ ok: false, error: 'That video lesson no longer exists. Refresh the page.' })
    h.lessonUpdateResult = { data: null, error: { message: 'relation "training_lessons" exploded', code: '57014' } }
    const failed = await setLessonVideoUrl({ lessonId: 'l-1', videoUrl: 'https://youtu.be/abcdefghijk' })
    expect(failed).toEqual({ ok: false, error: 'Could not save the video link. Please try again.' })
  })
})

// addLesson used to store the typed link verbatim, so a new video lesson could save `vimeo.com/123` or `javascript:...`
// that setLessonVideoUrl would have refused. The two paths must agree.
describe('addLesson video link', () => {
  beforeEach(() => { h.inserts.length = 0 })
  const base = { moduleId: 'm-1', type: 'video' as const, title: 'Intro' }

  it('stores the normalised absolute URL for a scheme-only link', async () => {
    const { addLesson } = await import('../actions')
    const res = await addLesson({ ...base, videoUrl: 'https:example.com/video' })
    expect(res).toEqual({ ok: true, data: { id: 'c-1' } })
    expect(h.inserts.map(r => r.video_url)).toEqual(['https://example.com/video'])
  })

  it.each(['javascript:alert(1)', 'vimeo.com/123'])('refuses %j before any insert', async (bad) => {
    const { addLesson } = await import('../actions')
    const res = await addLesson({ ...base, videoUrl: bad })
    expect(res.ok).toBe(false)
    expect(h.inserts).toEqual([])
  })

  it.each([null, undefined, '', '   '])('still allows a blank link (%j) and stores null', async (blank) => {
    const { addLesson } = await import('../actions')
    const res = await addLesson({ ...base, videoUrl: blank })
    expect(res.ok).toBe(true)
    expect(h.inserts.map(r => r.video_url)).toEqual([null])
  })
})

// buildAudioPath puts the ids into the storage key verbatim, and a Storage "Invalid key" error repeats that key: a lesson id carrying a
// typed note must be refused before any key is built or Storage is called (the mock admin client here has no storage, so reaching it would throw).
describe('createAudioUploadUrl ids', () => {
  const uuid = '11111111-1111-4111-8111-111111111111'
  it.each([
    ['a non-uuid lesson id', { moduleId: uuid, lessonId: 'note|with-secret' }],
    ['a non-uuid module id', { moduleId: '../secret', lessonId: uuid }],
  ])('refuses %s with a fixed sentence and never logs it', async (_n, ids) => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const { createAudioUploadUrl } = await import('../actions')
    const res = await createAudioUploadUrl({ ...ids, fileName: 'a.mp3' })
    expect(res).toEqual({ ok: false, error: 'Could not start the upload. Refresh the page and try again.' })
    expect(JSON.stringify(spy.mock.calls)).not.toContain('secret')
    spy.mockRestore()
  })
})

// A confirm box opened on one setting must not delete one saved since: finished modules could turn overdue with no warning.
describe('clearing a refresher setting that may have changed since its preview', () => {
  const stored = {
    id: 'o-1', curriculum_id: 'c-1', detachment_id: null, client_id: 'cl-1',
    mode: 'interval', refresher_interval_value: 6, refresher_interval_unit: 'months',
  }
  const changed = { ok: false, error: 'This refresher setting, or what clearing it would do, changed after you opened the box. Nothing was cleared. Check it and try again.' }
  const moduleDefault = { id: 'm-1', refresher_interval_value: null as number | null, refresher_interval_unit: null as string | null }
  const clears = [
    ['the track setting', null, async (expected: CadenceExpected) =>
      (await import('../actions')).clearAssignmentCadence({ curriculumId: 'c-1', clientId: 'cl-1', expected })],
    ['a module setting', 'm-1', async (expected: CadenceExpected) =>
      (await import('../actions')).clearModuleCadence({ curriculumId: 'c-1', moduleId: 'm-1', clientId: 'cl-1', expected })],
  ] as const
  /** What the box was opened on: the real preview of the stored rows. */
  async function preview(moduleId: string | null) {
    const res = await (await import('../actions')).previewCadenceClear({ curriculumId: 'c-1', moduleId, clientId: 'cl-1' })
    if (!res.ok) throw new Error(res.error)
    return res.data!.expected
  }
  beforeEach(() => {
    vi.mocked(logAuditEvent).mockClear()
    h.cadenceReads = {
      detachments: [{ id: 'd-1' }],
      training_modules: [moduleDefault],
      training_module_completions: [{ employee_id: 'e-1', module_id: 'm-1', completed_at: '2020-01-01T00:00:00Z', employees: { detachment_id: 'd-1' } }],
      app_settings: [],
    }
  })
  afterEach(() => { h.cadenceReads = {}; h.beforeClear = null })

  // Catches a rule saved between the re-read and the clear: the box said no guard is affected, clearing makes one overdue.
  it('a client rule changed after the re-read, before the clear: refused, row kept, no audit event', async () => {
    const never = { mode: 'never', refresher_interval_value: null, refresher_interval_unit: null }
    const site = { ...stored, ...never, id: 'o-site', module_id: null, detachment_id: 'd-1', client_id: null }
    const client = { ...stored, ...never, module_id: null }
    h.cadenceRows = [site, client]
    h.cadenceReads.detachments = [{ id: 'd-1', client_id: 'cl-1' }]
    const actions = await import('../actions')
    const shown = await actions.previewCadenceClear({ curriculumId: 'c-1', detachmentId: 'd-1' })
    if (!shown.ok) throw new Error(shown.error)
    const saved = { ...client, mode: 'interval', refresher_interval_value: 1, refresher_interval_unit: 'months' }
    h.beforeClear = () => { h.cadenceRows = h.cadenceRows.map((r) => (r.id === client.id ? saved : r)) }
    await expect(actions.clearAssignmentCadence({ curriculumId: 'c-1', detachmentId: 'd-1', expected: shown.data!.expected })).resolves.toEqual(changed)
    expect(h.cadenceRows).toEqual([site, saved])
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  // Catches the due-soon window being saved between the re-read and the clear: the box counted due-soon guards with the old one.
  it('the due-soon window changed after the re-read, before the clear: refused, row kept, no audit event', async () => {
    const row = { ...stored, module_id: null }
    h.cadenceRows = [row]
    h.cadenceReads.app_settings = [{ value: '14' }]
    const actions = await import('../actions')
    const expected = await preview(null)
    h.beforeClear = () => { h.cadenceReads.app_settings = [{ value: '30' }] }
    await expect(actions.clearAssignmentCadence({ curriculumId: 'c-1', clientId: 'cl-1', expected })).resolves.toEqual(changed)
    expect(h.cadenceRows).toEqual([row])
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  describe.each(clears)('%s', (_name, moduleId, clear) => {
    it.each([
      ['mode', { mode: 'never', refresher_interval_value: null, refresher_interval_unit: null }],
      ['number', { refresher_interval_value: 12 }],
      ['unit', { refresher_interval_unit: 'days' }],
    ])('a changed %s: not deleted, no audit event', async (_what, change) => {
      h.cadenceRows = [{ ...stored, module_id: moduleId }]
      const expected = await preview(moduleId)
      const row = { ...stored, module_id: moduleId, ...change }
      h.cadenceRows = [row]
      await expect(clear(expected)).resolves.toEqual(changed)
      expect(h.cadenceRows).toEqual([row])
      expect(logAuditEvent).not.toHaveBeenCalled()
    })

    // Catches a setting removed and saved again with the same values being deleted by a box opened on the old one.
    it('an identical row with another id: not deleted, no audit event', async () => {
      h.cadenceRows = [{ ...stored, module_id: moduleId }]
      const expected = await preview(moduleId)
      const row = { ...stored, id: 'o-2', module_id: moduleId }
      h.cadenceRows = [row]
      await expect(clear(expected)).resolves.toEqual(changed)
      expect(h.cadenceRows).toEqual([row])
      expect(logAuditEvent).not.toHaveBeenCalled()
    })

    // Catches a clear going through after the rule that resumes changed: the box said no guard is affected, one becomes overdue.
    it('the same row but a changed fallback rule: not deleted, no audit event', async () => {
      const row = { ...stored, module_id: moduleId, mode: 'never', refresher_interval_value: null, refresher_interval_unit: null }
      h.cadenceRows = [row]
      const expected = await preview(moduleId)
      h.cadenceReads.training_modules = [{ ...moduleDefault, refresher_interval_value: 1, refresher_interval_unit: 'months' }]
      await expect(clear(expected)).resolves.toEqual(changed)
      expect(h.cadenceRows).toEqual([row])
      expect(logAuditEvent).not.toHaveBeenCalled()
    })

    it('unchanged: deleted and audited', async () => {
      h.cadenceRows = [{ ...stored, module_id: moduleId }]
      await expect(clear(await preview(moduleId))).resolves.toEqual({ ok: true })
      expect(h.cadenceRows).toEqual([])
      expect(logAuditEvent).toHaveBeenCalledTimes(1)
    })
  })
})

type Read = { data?: unknown; count?: number | null; status?: number; error: { code: string; message: string } | null }

/** A PostgREST-like query: every filter returns itself; awaiting it (or single / maybeSingle) gives `res`. A response holds at most
 *  1,000 rows, so only `range` reaches the rows past them. `updates` records what was written. */
function query(res: Read, updates: unknown[]) {
  const q: Record<string, unknown> = {}
  for (const f of ['select', 'eq', 'order']) q[f] = () => q
  q.update = (patch: unknown) => { updates.push(patch); return q }
  q.single = q.maybeSingle = async () => res
  q.then = (ok: (v: Read) => unknown, no: (e: unknown) => unknown) => Promise.resolve(res).then(ok, no)
  return q
}
const LOST: Read = { data: null, count: null, error: { code: '57014', message: 'canceling statement' } }

// A read that did not arrive was taken as "none": the module was told it had no lessons, or (a lost exam read on an optional module)
// was published without the exam checks at all.
describe('setModuleStatus publish check', () => {
  // In the order the action reads them.
  const reads = (): Record<string, Read> => ({
    module: { data: { is_required: false }, error: null },
    'lesson count': { count: 2, error: null },
    'acknowledgement count': { count: 0, error: null },
    exam: { data: { id: 'e-1', draw_count: 1, pass_pct: 80 }, error: null },
    'question count': { count: 3, error: null },
  })
  async function publish(all: Record<string, Read>) {
    const updates: unknown[] = []
    const queue = [...Object.values(all), { error: null }]
    vi.mocked(createAdminClient).mockReturnValueOnce({ from: () => query(queue.shift()!, updates) } as never)
    const { setModuleStatus } = await import('../actions')
    return { res: await setModuleStatus('m-1', 'published'), updates }
  }

  it('publishes when every read arrives', async () => {
    const { res, updates } = await publish(reads())
    expect(res).toEqual({ ok: true })
    expect(updates).toEqual([{ status: 'published' }])
  })

  it.each(['lesson count', 'acknowledgement count', 'exam', 'question count'])('a lost %s read says it could not check, and does not publish', async (lost) => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const { res, updates } = await publish({ ...reads(), [lost]: LOST })
    expect(res).toEqual({ ok: false, error: 'Could not check the module before publishing. Please try again.' })
    expect(updates).toEqual([])
    spy.mockRestore()
  })

  // Catches a reply with no error and no answer (status 0, or a 404 with an empty body, which postgrest-js gives as 204) read as
  // zero lessons or questions, or as no exam, which publishes past the exam checks.
  const NO_ANSWER = [0, 204].flatMap((status) => ['lesson count', 'acknowledgement count', 'exam', 'question count'].map((read) => [read, status] as const))
  it.each(NO_ANSWER)('an empty %s reply without an error (status %i) says it could not check, and does not publish', async (read, status) => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const { res, updates } = await publish({ ...reads(), [read]: { data: null, count: null, error: null, status } })
    expect(res).toEqual({ ok: false, error: 'Could not check the module before publishing. Please try again.' })
    expect(updates).toEqual([])
    spy.mockRestore()
  })

  // Catches the empty-reply guard refusing every module that simply has no exam.
  it('publishes an optional module that has no exam', async () => {
    const all: Record<string, Read> = { ...reads(), exam: { data: null, error: null, status: 200 } }
    delete all['question count']
    const { res, updates } = await publish(all)
    expect(res).toEqual({ ok: true })
    expect(updates).toEqual([{ status: 'published' }])
  })
})

// A write that can lock guards out: the SAVED mode and grace decide whether it needs a confirmation, not the card's page-load copy.
describe('a change that tightens the lock in hard mode', () => {
  const ID = '32800000-0000-4000-8000-0000000000c1'
  const saved = (retroEnforcementMode: 'off' | 'soft' | 'hard', retroGraceDays = 14) =>
    h.savedSettings.mockResolvedValue({ retroEnforcementMode, retroGraceDays })
  const enforce = async (confirmed?: unknown) => (await import('../actions')).setCurriculumRetroEnforced(ID, true, confirmed as never)
  const shorten = async (days: number, confirmed?: unknown) => (await import('../actions')).setRetroGraceDays(days, confirmed as never)
  const writes = () => [...h.lessonUpdates, ...h.upserts, ...h.rpc.mock.calls]
  const lockWrite = (mode: string, grace: number, what: { p_grace: number } | { p_curriculum_id: string }) =>
    ['training_write_retro_lock', { p_expected_mode: mode, p_expected_grace: grace, p_grace: null, p_curriculum_id: null, ...what }]
  const ASK = (savedGrace: number) => ({ ok: false, error: expect.stringMatching(/nothing was changed/i), confirm: { locked: 5, newlyLocked: 2, savedGrace } })

  beforeEach(() => {
    h.lessonUpdates.length = 0
    h.upserts.length = 0
    h.rpc.mockClear()
    h.getRetroLockPreview.mockClear()
    saved('hard')
    vi.mocked(logAuditEvent).mockClear()
  })

  // A card opened in Soft, before the scheduled switch, locked guards on one tick with no box.
  it('enforcing a curriculum without confirmed counts writes nothing and asks', async () => {
    await expect(enforce()).resolves.toEqual(ASK(14))
    expect(h.getRetroLockPreview).toHaveBeenCalledWith({ enforceCurriculumId: ID }, { retroEnforcementMode: 'hard', retroGraceDays: 14 })
    expect(writes()).toEqual([])
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  // Another admin raised the period; the stale card took the new value for a longer one.
  it('a period below the SAVED one writes nothing and asks, with the saved period', async () => {
    saved('hard', 21)
    await expect(shorten(10)).resolves.toEqual(ASK(21))
    // the period the database will compare is the one the count is made under
    expect(h.getRetroLockPreview).toHaveBeenCalledWith({ graceDays: 10 }, { retroEnforcementMode: 'hard', retroGraceDays: 21 })
    expect(writes()).toEqual([])
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  // The box showed one number and the write restricted another; a value that only looks like the counts is no confirmation.
  it.each([
    ['fewer newly restricted', { locked: 5, newlyLocked: 0 }],
    ['another total', { locked: 3, newlyLocked: 2 }],
    ['text for numbers', { locked: '5', newlyLocked: '2' }],
    ['no object', true],
    ['null', null],
  ])('confirmed counts that differ (%s) write nothing and return the fresh ones', async (_name, confirmed) => {
    await expect(enforce(confirmed)).resolves.toEqual(ASK(14))
    await expect(shorten(3, confirmed)).resolves.toEqual(ASK(14))
    expect(writes()).toEqual([])
  })

  it('writes and audits once the confirmed counts are the fresh ones', async () => {
    const counts = { locked: 5, newlyLocked: 2 }
    await expect(enforce(counts)).resolves.toEqual({ ok: true })
    await expect(shorten(3, counts)).resolves.toEqual({ ok: true })
    expect(writes()).toEqual([lockWrite('hard', 14, { p_curriculum_id: ID }), lockWrite('hard', 14, { p_grace: 3 })])
    expect(logAuditEvent).toHaveBeenCalledTimes(2)
    expect(logAuditEvent).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'training.retro_grace_days.change', metadata: { before: '14', after: '3' } }))
  })

  // Another admin switched to Hard, or saved a longer period, between the check and the write: the stale write restricted guards unasked.
  it.each([
    ['a new grace period', 'hard', 7, () => shorten(10), { p_grace: 10 }],
    ['enforcing', 'soft', 14, () => enforce(), { p_curriculum_id: ID }],
  ] as const)('%s is refused when the settings change between the check and the write', async (_name, mode, grace, act, what) => {
    saved(mode, grace)
    h.rpc.mockResolvedValueOnce({ data: false, error: null })
    await expect(act()).resolves.toEqual({
      ok: false, error: 'The training settings were changed by someone else just now, so nothing was changed here. Please try again.',
    })
    expect(writes()).toEqual([lockWrite(mode, grace, what)])
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  // The function only ever ticks: unticking sent through it would leave the curriculum enforced.
  it('unticking is a plain update to false', async () => {
    const { setCurriculumRetroEnforced } = await import('../actions')
    await expect(setCurriculumRetroEnforced(ID, false)).resolves.toEqual({ ok: true })
    expect(writes()).toEqual([{ retro_enforced: false }])
  })

  // A question in front of a change that restricts nobody new is noise.
  it.each([
    ['a longer period', 'hard', () => shorten(21)],
    ['the same period', 'hard', () => shorten(14)],
    ['unticking', 'hard', async () => (await import('../actions')).setCurriculumRetroEnforced(ID, false)],
    ['ticking in Soft', 'soft', () => enforce()],
    ['a shorter period in Off', 'off', () => shorten(0)],
  ] as const)('%s writes at once', async (_name, mode, act) => {
    saved(mode)
    await expect(act()).resolves.toEqual({ ok: true })
    expect(writes()).toHaveLength(1)
    expect(h.getRetroLockPreview).not.toHaveBeenCalled()
  })

  // A lost settings read taken as the defaults (Soft) let the change through unasked.
  it.each([['enforcing', () => enforce()], ['a new grace period', () => shorten(3)]] as const)(
    '%s writes nothing when the saved settings do not load', async (_name, act) => {
      const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      h.savedSettings.mockRejectedValueOnce(new Error('The training settings did not load'))
      await expect(act()).resolves.toEqual({ ok: false, error: 'The saved settings could not be checked, so nothing was changed. Please try again.' })
      expect(writes()).toEqual([])
      spy.mockRestore()
    })

  it.each([['enforcing', () => enforce()], ['a shorter period', () => shorten(3)]] as const)(
    '%s writes nothing when the count does not load', async (_name, act) => {
      const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      h.getRetroLockPreview.mockRejectedValueOnce(new Error('boom'))
      await expect(act()).resolves.toEqual({ ok: false, error: 'The number of guards could not be checked, so nothing was changed. Please try again.' })
      expect(writes()).toEqual([])
      spy.mockRestore()
    })

  // The id is written into a filter string: anything but a uuid could rewrite which enrolments are read.
  it('refuses a curriculum id that is not a uuid: nothing is read or written', async () => {
    const { setCurriculumRetroEnforced } = await import('../actions')
    await expect(setCurriculumRetroEnforced('x),retro_enforced.eq.false', true)).resolves.toEqual({ ok: false, error: 'Missing curriculum.' })
    expect(h.getRetroLockPreview).not.toHaveBeenCalled()
    expect(writes()).toEqual([])
  })

  // The string "false" is truthy: it enforced the curriculum, and the audit row said "false".
  it('refuses a tick value that is not a boolean: nothing is written', async () => {
    saved('soft')
    const { setCurriculumRetroEnforced } = await import('../actions')
    await expect(setCurriculumRetroEnforced(ID, 'false' as never)).resolves.toEqual({ ok: false, error: 'Invalid value.' })
    expect(writes()).toEqual([])
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  // The count reads every guard's training with the service-role client, so it stays behind the writes' own gate.
  it.each([
    ['without training edit', { ok: false, error: 'No edit access.' }],
    ['with training edit but not an admin', { ok: true, access: { isAdmin: false } }],
  ])('refuses a caller %s: nothing is read or written', async (_name, gateReply) => {
    vi.mocked(requireSectionEdit).mockResolvedValueOnce(gateReply as never)
    const res = await enforce()
    expect(res.ok).toBe(false)
    expect(res).not.toHaveProperty('confirm')
    expect(h.getRetroLockPreview).not.toHaveBeenCalled()
    expect(writes()).toEqual([])
  })
})

// Switching to Hard restricts everyone past the grace period at once, so it is confirmed on the number the server counted just now.
describe('switching re-certification to Hard', () => {
  const saved = (retroEnforcementMode: 'off' | 'soft' | 'hard', retroGraceDays = 14) =>
    h.savedSettings.mockResolvedValue({ retroEnforcementMode, retroGraceDays })
  const set = async (mode: 'off' | 'soft' | 'hard', confirmed?: unknown) =>
    (await import('../actions')).setRetroEnforcementMode(mode, confirmed as never)
  const writes = () => [...h.upserts, ...h.rpc.mock.calls]
  const COUNTS = { locked: 5, newlyLocked: 2 }
  const ASK = (counts = COUNTS) => ({ ok: false, error: expect.stringMatching(/nothing was changed/i), confirm: { ...counts, savedGrace: 14 } })
  const switchWrite = (mode: string, grace: number) => ['training_switch_retro_hard', {
    p_expected_mode: mode, p_expected_grace: grace, p_counted_curricula: ['c-enforced'], p_counted_exemptions: ['x-exempt'],
    // without the curriculum, a module moved into an enforced one after the count passes the database check
    p_counted_modules: [{ id: 'm-1', curriculum_id: 'c-enforced', value: 90, unit: 'days' }],
  }]

  beforeEach(() => {
    h.upserts.length = 0
    h.rpc.mockClear()
    h.getRetroLockPreview.mockClear()
    h.getRetroSwitchBasis.mockClear()
    saved('soft')
    vi.mocked(logAuditEvent).mockClear()
  })

  // One click wrote Hard on whatever number the page had loaded with.
  it.each([
    ['soft', COUNTS], ['off', COUNTS], ['soft', { locked: 0, newlyLocked: 0 }], ['off', { locked: 0, newlyLocked: 0 }],
  ] as const)('from %s, counting %o: without confirmed counts it writes nothing and asks', async (from, counts) => {
    saved(from)
    h.getRetroLockPreview.mockResolvedValueOnce(counts)
    await expect(set('hard')).resolves.toEqual(ASK(counts))
    expect(h.getRetroLockPreview).toHaveBeenCalledWith(
      { switchToHard: await h.getRetroSwitchBasis.mock.results[0].value }, { retroEnforcementMode: from, retroGraceDays: 14 })
    expect(writes()).toEqual([])
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  // More guards went past the grace period while the box was open: the old confirmation restricted them unasked.
  it.each([
    ['another total', { locked: 3, newlyLocked: 2 }],
    ['null', null],
  ])('confirmed counts that differ (%s) write nothing and return the fresh ones', async (_name, confirmed) => {
    await expect(set('hard', confirmed)).resolves.toEqual(ASK())
    expect(writes()).toEqual([])
  })

  // The grace period was shortened while the box was open: the same counts turned Hard on under a period the admin never saw.
  it.each([
    ['another period', 14],
    ['no period', undefined],
    ['text for the period', '7'],
  ])('the same counts with %s ask again, with the saved period, and write nothing', async (_name, savedGrace) => {
    saved('soft', 7)
    await expect(set('hard', { ...COUNTS, savedGrace })).resolves.toEqual(
      { ok: false, error: expect.stringMatching(/nothing was changed/i), confirm: { ...COUNTS, savedGrace: 7 } })
    expect(writes()).toEqual([])
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  it('writes through the database check, with what was counted, once the counts match, and audits', async () => {
    saved('soft', 21)
    await expect(set('hard', { ...COUNTS, savedGrace: 21 })).resolves.toEqual({ ok: true })
    expect(writes()).toEqual([switchWrite('soft', 21)])
    expect(logAuditEvent).toHaveBeenCalledTimes(1)
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ action: 'training.retro_enforcement.change', metadata: { before: 'soft', after: 'hard' } }))
  })

  // A second read between the count and the write could name as counted something the count never saw.
  it('reads what the switch is judged on once, and counts on that very reading', async () => {
    await set('hard', COUNTS)
    expect(h.getRetroSwitchBasis).toHaveBeenCalledTimes(1)
    const basis = await h.getRetroSwitchBasis.mock.results[0].value
    expect((h.getRetroLockPreview.mock.calls[0] as unknown[])[0]).toEqual({ switchToHard: basis })
  })

  // A question in front of a mode that is already saved is noise; a plain write there would skip the database check.
  it('already Hard: no question, still written through the database check', async () => {
    saved('hard')
    await expect(set('hard')).resolves.toEqual({ ok: true })
    expect(h.getRetroLockPreview).not.toHaveBeenCalled()
    expect(writes()).toEqual([switchWrite('hard', 14)])
  })

  // The settings, a curriculum or an exemption changed between the count and the write: reported as saved, it never was.
  it('a refusal by the database says the settings changed, with no audit row', async () => {
    h.rpc.mockResolvedValueOnce({ data: false, error: null })
    await expect(set('hard', { ...COUNTS, savedGrace: 14 })).resolves.toEqual({
      ok: false, error: 'The training settings were changed by someone else just now, so nothing was changed here. Please try again.',
    })
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  // A read that did not arrive, taken as "nothing there", let the switch through on no count.
  it.each([
    ['saved settings', h.savedSettings, 'The saved settings could not be checked, so nothing was changed. Please try again.'],
    ['enforced curricula and exemptions', h.getRetroSwitchBasis, 'The enforced curricula and exemptions could not be checked, so nothing was changed. Please try again.'],
    ['count', h.getRetroLockPreview, 'The number of guards could not be checked, so nothing was changed. Please try again.'],
  ] as const)('writes nothing when the %s does not load', async (_name, read, error) => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    read.mockRejectedValueOnce(new Error('boom'))
    await expect(set('hard', COUNTS)).resolves.toEqual({ ok: false, error })
    expect(writes()).toEqual([])
    spy.mockRestore()
  })

  // Off and Soft restrict nobody: a count or a question there would only be able to block leaving Hard.
  it.each(['off', 'soft'] as const)('%s saves at once and counts nothing', async (mode) => {
    saved('hard')
    await expect(set(mode)).resolves.toEqual({ ok: true })
    expect(h.upserts).toEqual([expect.objectContaining({ key: 'training.retro_enforcement_mode', value: mode })])
    expect(h.rpc).not.toHaveBeenCalled()
    expect(h.getRetroLockPreview).not.toHaveBeenCalled()
    expect(h.getRetroSwitchBasis).not.toHaveBeenCalled()
  })
})

describe('forceRetakeModule', () => {
  const OP = '32800000-0000-4000-8000-000000000051'
  async function retake(reply: { data: { reopened: number; replayed: boolean } | null; error: { code: string; message: string } | null }, operationId = OP) {
    const rpc = vi.fn(async () => reply)
    // No `from`: the action reads nothing itself, the function answers for an unpublished module.
    vi.mocked(createAdminClient).mockReturnValue({ rpc } as never)
    vi.mocked(logAuditEvent).mockClear()
    h.revalidatePath.mockClear()
    const { forceRetakeModule } = await import('../actions')
    const res = await forceRetakeModule('m-1', { contentUpdate: true, operationId, detachmentId: 'd-1' })
    return { res, rpc }
  }

  // Catches a per-guard loop outrunning the page's time limit, a dropped detachment filter reopening everyone, or a
  // dropped version bump leaving old signatures valid.
  it('reopens the group with one database call', async () => {
    const { res, rpc } = await retake({ data: { reopened: 1500, replayed: false }, error: null })
    expect(res).toEqual({ ok: true, data: { count: 1500, replayed: false } })
    // p_audit: without it the function writes no audit row, and without its operation id a retry runs the reopen twice.
    expect(rpc.mock.calls).toEqual([['reopen_training_module', { p_module_id: 'm-1', p_source: 'recert', p_bump_version: true, p_detachment_id: 'd-1',
      p_audit: { actor_id: 'u-1', actor_email: 'admin@example.test', actor_role: 'admin', ip: '203.0.113.7', user_agent: 'vitest', operation_id: OP } }]])
    // the function wrote the row; a second one from here would count the reopen twice
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  // Catches a replay reported as a fresh reopen, or one that skips the repaint although the lost first reply never made it.
  it('a replay is told apart and still revalidates', async () => {
    const { res } = await retake({ data: { reopened: 2, replayed: true }, error: null })
    expect(res).toEqual({ ok: true, data: { count: 2, replayed: true } })
    expect(h.revalidatePath).toHaveBeenCalledTimes(1)
  })

  // Catches a reopen committed with nobody on record, or under an id no retry can be matched to.
  it.each([
    ['a session that reads as anonymous', { id: 'u-1', role: 'anonymous' as const }, OP],
    ['a session read that fails', { role: 'anonymous' as const }, OP],
    ['an operation id that is not a uuid', null, 'not-an-id'],
  ])('%s is refused before anything changes', async (_name, actor, operationId) => {
    if (actor) vi.mocked(resolveAuditContext).mockResolvedValueOnce({ actor, ip: null, userAgent: null })
    const { res, rpc } = await retake({ data: { reopened: 1, replayed: false }, error: null }, operationId)
    expect(res).toEqual({ ok: false, error: expect.stringMatching(/nothing was changed/i) })
    expect(rpc).not.toHaveBeenCalled()
  })

  // Catches an unpublished or missing module reported as a reopen that reached nobody.
  it('a module that is not published says so', async () => {
    const { res } = await retake({ data: null, error: null })
    expect(res).toEqual({ ok: false, error: 'Only a published module can be force-retaken.' })
    expect(h.revalidatePath).not.toHaveBeenCalled()
  })

  // Catches a failed reopen recorded as done, or (when the reply was lost, so it may have committed) reported as
  // "nobody was re-opened".
  it.each([
    ['a database error', '57014', 'Could not re-open the module, so nobody was re-opened. Please try again.'],
    ['a lost reply', '', 'No answer came back, so the module may or may not have been re-opened. Please check before trying again.'],
  ])('%s is reported without a success audit entry', async (_name, code, message) => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const { res } = await retake({ data: null, error: { code, message: 'refused' } })
    expect(res).toEqual({ ok: false, error: message })
    expect(logAuditEvent).not.toHaveBeenCalled()
    expect(h.revalidatePath).not.toHaveBeenCalled()
    spy.mockRestore()
  })
})

// The preview returns cohort counts read with the service-role client, so the training edit gate has to stand in front of it.
describe('previewCadenceClear gate', () => {
  it('refuses a caller without training edit: no service-role read', async () => {
    vi.mocked(requireSectionEdit).mockResolvedValueOnce({ ok: false, error: 'You do not have edit access to Training.' } as never)
    vi.mocked(createAdminClient).mockClear()
    const { previewCadenceClear } = await import('../actions')
    const res = await previewCadenceClear({ curriculumId: 'c-1', clientId: 'cl-1' })
    expect(res).toEqual({ ok: false, error: 'You do not have edit access to Training.' })
    expect(createAdminClient).not.toHaveBeenCalled()
  })
})
