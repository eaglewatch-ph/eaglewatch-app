// components/reports/ai-grammar/__tests__/filing-host-wiring.test.ts
// Source-order pins for the host wiring, in the style of nudge-host-wiring.test.ts. Behaviour is proven
// by the hook/step tests (Tasks 3-4), the per-surface parity tests and the e2e (Task 12); these pin the
// glue that no unit test renders (the hosts are large, uploader/geolocation-heavy forms).
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const src = (p: string) => readFileSync(join(process.cwd(), p), 'utf8')
const at = (s: string, needle: string, from = 0) => { const i = s.indexOf(needle, from); expect(i, `missing: ${needle}`).toBeGreaterThanOrEqual(0); return i }

/** The FormData + offline-queue hosts (CI new, UIR new, inspections new): begin → telemetry → offline submit. */
function expectQueueHost(
  path: string, surface: string, kind: string, fields: string,
  // multi-step inspection forms guard photo state inside handleSubmit (no native-constraint submit), keep the
  // restored-draft banner INSIDE the hidden form, and render the step as a wrapped sibling
  opts: { photoGuardInHandler?: boolean } = {},
) {
  const s = src(path)
  expect(s).toContain(`useFilingReview({ kind: '${kind}', surface: '${surface}' })`)
  const handle = at(s, 'async function handleSubmit')
  // The form's own gates come first: the submit event only fires after native constraints pass, and the
  // submit button is disabled while a photo is pending or can never upload (#2080: a transient error stays enabled so the offline
  // path can queue it), and an ONLINE submit with any photo error is answered before the review runs — so no check is spent on a doomed save.
  const beforeReview = s.slice(handle, at(s, 'fileWithReview(filing', handle))
  // the optional `submitted ||` is the #2327 lock-after-success on the SP inspection forms
  expect(s).toMatch(/type="submit"[^>]*disabled=\{busy \|\| (?:submitted \|\| )?(?:anyPending|uploadState\.pending|photoState\.pending) \|\| (?:anyUnsendable|uploadState\.hasUnsendableError|photoState\.hasUnsendableError)\}/)
  expect(beforeReview).toMatch(/isOnline\(\) && (?:anyError|uploadState\.hasError|photoState\.hasError)\) \{ set(?:Error|ValidationError)\('Finish or remove the photo first, then submit\.'\); return \}/)
  if (opts.photoGuardInHandler) expect(beforeReview).toContain('if (photoState.pending) return')
  expect(s).toContain('onSubmit={handleSubmit}')
  // (the SP inspection forms also bail on `submittedRef.current`, the #2327 success lock)
  const guard = at(s, 'if (busy || filing.active', handle)
  expect(s).toMatch(/if \(busy \|\| filing\.active(?: \|\| submittedRef\.current)?\) return/)
  const busyOn = at(s, 'setBusy(true)', guard)
  const begin = at(s, 'fileWithReview(filing', busyOn)
  const tele = at(s, 'startSubmitTelemetry()', begin)
  const submit = at(s, 'submitWithOfflineFallback({', tele)
  expect(begin).toBeLessThan(tele)
  expect(tele).toBeLessThan(submit)
  // the hidden grammar fields land on the SAME fd the online call and the queue item read
  const fdBuilt = at(s, 'new FormData(e.currentTarget)', handle)
  expect(fdBuilt).toBeLessThan(begin)
  expect(s.slice(begin, tele)).toMatch(/fd,/)
  // segments are a THUNK: a throw while building them is caught inside fileWithReview, never in this argument list
  expect(s).toContain(`segments: () => formDataSegments(fd, ${fields})`)
  // a new report sends every non-empty segment: no baselines
  expect(s).not.toMatch(new RegExp(`formDataSegments\\(fd, ${fields},`))
  // busy ⇒ return untouched; cancelled ⇒ release busy
  expect(s).toMatch(/filed === 'busy'\) return/)
  expect(s).toMatch(/filed === 'cancelled'\) \{ setBusy\(false\); return \}/)
  // a queued submit is a finished attempt
  expect(s).toMatch(/res\.queued\) \{[^}]*filing\.reset\(\)/)
  // inline, hidden-not-unmounted
  expect(s).toContain("filing.active && 'hidden'")
  expect(s).toContain('{filing.step')
  expect(s).toMatch(/filing\.active(?: \|\| submittedRef\.current)?\) return/) // double-tap guard includes the step
  // the restored-draft banner stays out of the step's way
  // (the inspection forms keep the banner inside the form, which is itself hidden while the step is open)
  if (!opts.photoGuardInHandler) expect(s).toMatch(/restoredAt !== null && !busy && !filing\.active/)
}

function expectInspectionNew(path: string, surface: string, fields: string) {
  expectQueueHost(path, surface, 'inspection', fields, { photoGuardInHandler: true })
  const s = src(path)
  const handle = at(s, 'async function handleSubmit')
  const filing = at(s, 'fileWithReview(filing', handle)
  // validation first: an invalid form (or a pending / errored photo) never reaches the step, so never spends a check
  // (match the code, not the comment above fileWithReview that mentions validateStep(3))
  expect(at(s, 'const err = validateStep(3)', handle)).toBeLessThan(filing)
  expect(at(s, 'if (photoState.pending) return', handle)).toBeLessThan(filing)
  expect(at(s, 'isOnline() && photoState.hasError', handle)).toBeLessThan(filing)
  // all four steps stay mounted: the form is hidden, never unmounted, and the step is a sibling of it
  expect(s).toMatch(/<>\s*<form ref=\{formRef\}/)
  expect(s).toMatch(/<\/form>\s*\{filing\.step &&/)
  // the restored-draft banner hides while a submit is in flight (its Discard would wipe the draft mid-file)
  expect(s).toMatch(/restoredAt !== null && !draftDismissed && !busy/)
}

describe('filing step host wiring', () => {
  it('CI new', () => expectQueueHost(
    'app/dashboard/reports/securityassistant/critical-incident/new/SACriticalIncidentForm.tsx', 'ci-submit', 'ci', 'CI_FILING_FIELDS'))
  it('guard UIR new', () => expectQueueHost(
    'app/dashboard/reports/guard/uir/new/GuardUirNewForm.tsx', 'uir-submit', 'uir', 'UIR_FILING_FIELDS'))
  it("McDonald's inspection new", () => expectInspectionNew(
    'app/dashboard/reports/securityassistant/mcdonalds/inspection/new/SAInspectionSPForm.tsx', 'inspection-mcdo-submit', 'INSPECTION_FILING_FIELDS'))
  it('Planet Sports inspection new', () => expectInspectionNew(
    'app/dashboard/reports/securityassistant/planet-sports/inspection/new/SAInspectionSPForm.tsx', 'inspection-ps-submit', 'PS_INSPECTION_FILING_FIELDS'))   // the PS labels
})

const REVISE = 'app/dashboard/reports/guard/uir/[id]/GuardUirReviseForm.tsx'
const MCDO_EDIT = 'app/dashboard/reports/securityassistant/mcdonalds/inspection/[id]/InspectionDetail.tsx'
const PS_EDIT = 'app/dashboard/reports/securityassistant/planet-sports/inspection/[id]/InspectionDetail.tsx'

describe('filing step host wiring — useActionState forms (Task 7)', () => {
  it('guard UIR revise: the action form goes through useFilingFormAction, hidden while active, reset on success', () => {
    const s = src(REVISE)
    expect(s).toContain("useFilingReview({ kind: 'uir', surface: 'uir-resubmit' })")
    expect(s).toContain('useFilingFormAction({')
    expect(s).toContain('narrative.snapshot.values')           // baseline = what buildNarrativePatch compares against
    expect(s).toContain('onSubmit={(e) => { flushDraft(true); return onSubmit(e) }}')   // the hook's handler, behind a draft flush (the fieldset locks on the first render after it)
    expect(s).not.toMatch(/startTransition\(\(\) => formAction\(fd\)\)/)   // the hook owns the dispatch now
    expect(s).toContain("filing.active && 'hidden'")
    expect(s).toMatch(/state\.success\) \{[^}]*resetFiling\(\)/)   // resetFiling = filing.reset (the lint forbids depending on the hook object)
    expect(s).toContain('const { reset: resetFiling } = filing')
  })
  it.each([[MCDO_EDIT, 'inspection-mcdo-edit', 'INSPECTION_FILING_FIELDS'], [PS_EDIT, 'inspection-ps-edit', 'PS_INSPECTION_FILING_FIELDS']])('inspection edit %s: <form action> is gone, the step runs, Cancel cancels it', (file, surface, fields) => {
    const s = src(file)
    expect(s).toContain(`formDataSegments(fd, ${fields},`)                 // this brand's labels on the step cards
    expect(s).not.toContain('<form action={formAction}')
    expect(s).toContain('<form onSubmit={onSubmit}')
    expect(s).toContain(`useFilingReview({ kind: 'inspection', surface: '${surface}', enabled: isEditing })`)
    expect(s).toContain('inspectionId: r.id')
    expect(s).toContain('rm_mic_concerns: r.rm_mic_concerns')
    expect(s).toMatch(/filing\.cancel\(\); setIsEditing\(false\)/)
    expect(s).toMatch(/state\.success\) \{[^}]*resetFiling\(\)/)
    expect(s).toContain('const { reset: resetFiling } = filing')
    expect(s).toContain("filing.active && 'hidden'")
    // the fields are locked from capture to completion (nothing typed after Save may be lost); Cancel sits outside the fieldset
    const fs0 = at(s, '<fieldset disabled={busy}')
    expect(fs0).toBeLessThan(at(s, '</fieldset>', fs0))
    expect(at(s, '</fieldset>', fs0)).toBeLessThan(at(s, 'filing.cancel(); setIsEditing(false)'))
  })
  it('guard UIR revise: the filing hook is declared before the narrative form and its busy state locks the textareas', () => {
    const s = src('app/dashboard/reports/guard/uir/[id]/GuardUirReviseForm.tsx')
    expect(at(s, 'useFilingFormAction({')).toBeLessThan(at(s, 'useNarrativeForm({'))
    expect(s).toContain('pending: busy,')
  })
})

describe('filing step host wiring — IAS (Task 8)', () => {
  it('IAS sheet: gate, then the step, then saveIasRecord; cancelled on close; reset + applied draft on success', () => {
    const s = src('app/dashboard/admin/deployment/guard-movement/forms/rbtd/IasFormSheet.tsx')
    expect(s).toContain("useFilingReview({ kind: 'ias', surface: 'ias-save', enabled: open })")
    const handle = at(s, 'async function handleSave')
    // validation first: the commander-acknowledge gate (saveDisabled) runs before the paid step
    expect(s).toContain('const saveDisabled = saving || (!commanderSignedAlready && !acknowledged)')
    expect(at(s, 'if (saveDisabled) return', handle)).toBeLessThan(at(s, 'filing.begin(', handle))
    expect(at(s, 'filing.begin(', handle)).toBeLessThan(at(s, 'await saveIasRecord(', handle))
    // the grammar metadata is a separate trailing parameter, never part of the spread draft
    expect(s).toMatch(/saveIasRecord\(payload, existingIasId, grammarParam\(grammar\)\)/)
    expect(s).toMatch(/saveIasRecord\(payload, existingIasId\)/)
    // success: the applied text lands in local state, then a new filing
    const ok = at(s, 'if (res.ok) {', handle)
    expect(at(s, 'setDraft((d) => ({ ...d, ...applied }))', ok)).toBeLessThan(at(s, 'filing.reset()', ok))
    // closing (X / Escape / outside click via Radix, the Cancel button, or the parent) cancels the step
    expect(s).toMatch(/onOpenChange=\{\(o\) => \{ if \(!o\) filing\.cancel\(\); onOpenChange\(o\) \}\}/)
    expect(s).toMatch(/filing\.cancel\(\); onOpenChange\(false\)/)
    expect(s).toContain('if (!open) cancelFiling()')
    expect(s).toContain("filing.active && 'hidden'")
    expect(s).toContain('{filing.step')
  })
  it('EditIasForm: reason check first, then the step, then editIasIncident', () => {
    const s = src('components/ias/EditIasForm.tsx')
    expect(s).toContain("useFilingReview({ kind: 'ias', surface: 'ias-edit' })")
    const submit = at(s, 'async function submit')
    expect(at(s, 'A reason is required.', submit)).toBeLessThan(at(s, 'filing.begin(', submit))
    expect(at(s, 'filing.begin(', submit)).toBeLessThan(at(s, 'await editIasIncident(', submit))
    expect(s).toMatch(/editIasIncident\(input, grammarParam\(grammar\)\)/)
    expect(s).toMatch(/editIasIncident\(input\)/)
    expect(at(s, 'filing.reset()', submit)).toBeGreaterThan(at(s, 'await editIasIncident(', submit))
    expect(s).toContain("filing.active && 'hidden'")
  })
})

describe('filing step host wiring — admin DAR (Task 9)', () => {
  it('admin DAR: the step runs in performSave BEFORE startTransition, only for submit', () => {
    const s = src('app/dashboard/admin/manhour/dar/[detachment_id]/[date]/DARForm.tsx')
    const perform = at(s, 'const performSave = async')
    expect(at(s, "mode === 'submit'", perform)).toBeLessThan(at(s, 'darSubmitPrecheck(', perform))
    expect(at(s, 'darSubmitPrecheck(', perform)).toBeLessThan(at(s, 'filing.begin(', perform))   // F6: precheck before the paid step
    expect(at(s, 'filing.begin(', perform)).toBeLessThan(at(s, 'startTransition(', perform))
    expect(s).toContain("kind: 'dar', surface: 'dar-admin'")
    expect(s).toContain("filing.active && 'hidden'")
  })
})

describe('filing step host wiring — supervisor DAR (Task 10)', () => {
  it('supervisor DAR page: BOTH render sites sit inside one SupervisorDarScope each', () => {
    const s = src('app/dashboard/supervisors-portal/daily-reports/[date]/dar/page.tsx')
    expect((s.match(/<SupervisorDarScope>/g) ?? []).length).toBe(2)
    expect((s.match(/<DARMobileCards/g) ?? []).length).toBe(2)
    expect((s.match(/<SupervisorHandoverPanel/g) ?? []).length).toBe(2)
    const scopes = [...s.matchAll(/<SupervisorDarScope>([\s\S]*?)<\/SupervisorDarScope>/g)]
    expect(scopes).toHaveLength(2)
    for (const m of scopes) {
      expect(m[1]).toContain('<DARMobileCards'); expect(m[1]).toContain('<SupervisorHandoverPanel')
    }
  })
  it('supervisor DAR cards: freeze + snapshot first, then fetch-only preparation, then the submit as the first action; no handover action in the grammar path', () => {
    const s = src('components/dar/DARMobileCards.tsx')
    const submitAll = at(s, 'const submitAll = useCallback')
    const timers = at(s, 'timersRef.current.forEach', submitAll)
    const freeze = at(s, 'frozenRef.current = true', submitAll)
    const handoff = at(s, 'void runSubmit(', submitAll)
    expect(timers).toBeLessThan(freeze); expect(freeze).toBeLessThan(handoff)
    // a duplicate tap is refused BEFORE it can bump the generation or suspend the panel again
    expect(at(s, 'if (frozenRef.current) return', submitAll)).toBeLessThan(timers)
    const run = at(s, 'const runSubmit = useCallback')
    const begin = at(s, 'filing.begin(', run)
    const submit = at(s, 'submitDarForDate(', begin)
    expect(begin).toBeLessThan(submit)
    // R1: nothing between begin and the submit may dispatch another Server Action
    const between = s.slice(begin, submit)
    expect(between).not.toMatch(/saveHandoverNote|saveDarEntry|flushShifts|\.flush\(/)
    expect(s).not.toContain('saveHandoverNote')
    expect(s).toContain('handoverWrites')
    expect(s).toContain('readSaved()')
    expect(s).toContain("useFilingReview({ kind: 'dar', surface: 'dar-supervisor' })")
    expect(s).toContain("filing.active && 'hidden'")
    expect(s).toContain('<fieldset disabled={frozen}')
    // recheck 2: suspend at the freeze, resume in release
    expect(at(s, '.suspend()', submitAll)).toBeLessThan(handoff)
    expect(s).toContain('.resume()')
  })
})
