// Real renders of both inspection EDIT forms (McDonald's + Planet Sports InspectionDetail): the form went from
// <form action> to onSubmit + startTransition, so native constraint validation, the photo File and the
// changed-text-only rule are proved here, not just pinned in source.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react'

const updateSAInspectionSP = vi.hoisted(() => vi.fn())
const fetchFilingCheck = vi.hoisted(() => vi.fn())
const fetchFilingKinds = vi.hoisted(() => vi.fn())
const isOnline = vi.hoisted(() => vi.fn(() => true))
const guard = vi.hoisted(() => ({ id: 'g1', name: 'Guard' }))   // what the mocked picker submits
vi.mock('@/components/reports/ai-grammar/filing-fetch', () => ({ fetchFilingCheck, fetchFilingKinds, cachedFilingKindOff: () => false }))   // no cached Off: every attempt reads the (mocked) kinds
vi.mock('@/lib/offline/use-online-status', () => ({ isOnline }))
vi.mock('@/app/dashboard/reports/securityassistant/mcdonalds/inspection/actions', () => ({ updateSAInspectionSP }))
vi.mock('@/app/dashboard/reports/securityassistant/planet-sports/inspection/actions', () => ({ updateSAInspectionSP }))
// heavy / network children: not under test
vi.mock('next/image', () => ({ default: () => null }))
vi.mock('@/app/dashboard/reports/securityassistant/soundoff/StaticMap', () => ({ default: () => null }))
vi.mock('@/components/PhotoLightbox', () => ({ default: () => null }))
vi.mock('@/components/reports/RatingInput', () => ({ default: () => null }))
vi.mock('@/components/reports/DeviationPicker', () => ({ default: () => null }))
vi.mock('@/components/reports/DetachmentPicker', () => ({ default: () => <input type="hidden" name="detachment_id" defaultValue="d1" /> }))
vi.mock('@/components/reports/GuardPicker', () => ({ default: () => <><input type="hidden" name="guard_id" defaultValue={guard.id} /><input type="hidden" name="guard_name" defaultValue={guard.name} /></> }))
vi.mock('@/lib/supabase/client', () => ({ createClient: () => ({}) }))
vi.mock('@/app/dashboard/reports/securityassistant/mcdonalds/inspection/[id]/InspectionDeleteButton', () => ({ default: () => null }))
vi.mock('@/app/dashboard/reports/securityassistant/planet-sports/inspection/[id]/InspectionDeleteButton', () => ({ default: () => null }))
vi.mock('@/app/dashboard/reports/securityassistant/inspection/InspectionShareLinkDialog', () => ({ InspectionShareLinkDialog: () => null }))
vi.mock('@/app/dashboard/reports/securityassistant/inspection/InspectionLiveLinkChip', () => ({ InspectionLiveLinkChip: () => null }))

import McdoDetail from '@/app/dashboard/reports/securityassistant/mcdonalds/inspection/[id]/InspectionDetail'
import PsDetail from '@/app/dashboard/reports/securityassistant/planet-sports/inspection/[id]/InspectionDetail'

const K1 = '11111111-1111-4111-8111-111111111111'
const base = {
  id: 'insp-1', store_id: 'd1', guard_id: 'g1', guard_name: 'Guard', inspection_ref: 'R-1',
  detachments: { name: 'Store A' }, security_assistants: { full_name: 'SA One' },
  rm_mic_concerns: 'wala po', sa_recommendation: null,
  travel_path_signed: true, travel_paths_completed_count: null,
  uniform_hygiene_deviations: [], photo_url: null,
}
const props = (record: object) => ({
  record: record as never, photoUrl: null, canEdit: true, detachments: [], kind: 'mcdo' as never, todayPht: '2026-11-04',
})
const clickEdit = () => fireEvent.click(screen.getByRole('button', { name: /^edit/i }))
const save = () => fireEvent.click(screen.getByRole('button', { name: /save changes/i }))
const area = (name: string) => document.querySelector(`textarea[name="${name}"]`) as HTMLTextAreaElement
const fillCount = (n: string) => fireEvent.change(document.querySelector('input[name="travel_paths_completed_count"]')!, { target: { value: n } })

// jsdom builds FormData from each file input's internal FileList, not a `files` property override
// (see useFilingFormAction.test.tsx), so the File goes into the real selected-files list.
const implOf = (wrapper: object) => {
  const sym = Object.getOwnPropertySymbols(wrapper).find((s) => s.description === 'impl')
  if (!sym) throw new Error('jsdom impl symbol not found')
  return (wrapper as Record<symbol, unknown>)[sym] as unknown[]
}
const choosePhoto = (file: File) => implOf((document.querySelector('input[name="photo"]') as HTMLInputElement).files!).push(implOf(file))

beforeEach(() => {
  vi.clearAllMocks()
  Object.assign(guard, { id: 'g1', name: 'Guard' })
  isOnline.mockReturnValue(true)
  fetchFilingKinds.mockResolvedValue(new Set(['inspection']))
  fetchFilingCheck.mockResolvedValue({ status: 'ready', items: [] })
  updateSAInspectionSP.mockImplementation(async () => ({ success: true }))   // fresh object per call, like a real action result
})

describe.each([
  ["McDonald's", McdoDetail, 'inspection-mcdo-edit', 'RM/MIC Concerns'],
  ['Planet Sports', PsDetail, 'inspection-ps-edit', 'Store Manager / ASM Concerns'],
])('%s inspection edit — filing step', (_name, Detail, surface, concernsLabel) => {
  // MUTATION: pass INSPECTION_FILING_FIELDS (the McDonald\'s labels) in the Planet Sports edit form → its card says RM/MIC Concerns.
  it('the step cards use THIS form\'s labels (brand wording, SA Recommendation casing)', async () => {
    fetchFilingCheck.mockImplementation(async (input: { segments: { field: string; text: string }[] }) => ({
      status: 'ready', items: input.segments.map((s, i) => ({ checkId: `1111111${i}-1111-4111-8111-111111111111`, field: s.field, original: s.text, suggested: 'Fixed wording.', categories: ['grammar'], drift: [] })),
    }))
    render(<Detail {...props(base)} />)
    clickEdit(); fillCount('3')
    fireEvent.change(area('rm_mic_concerns'), { target: { value: 'wala pong concerns dito' } })
    fireEvent.change(area('sa_recommendation'), { target: { value: 'bantayan ang likod' } })
    save()
    const step = await screen.findByRole('region', { name: /review your wording/i })
    expect(within(step).getByText(concernsLabel)).toBeTruthy()
    expect(within(step).getByText('SA Recommendation')).toBeTruthy()
  })
  // MUTATION: add `noValidate` to the edit `<form>` -> red (the invalid form reaches the step / the save).
  it('native constraint validation still fires first: an invalid form starts no check and no save', async () => {
    render(<Detail {...props(base)} />)
    clickEdit()
    fireEvent.change(area('rm_mic_concerns'), { target: { value: 'wala pong concerns dito' } })
    save()
    await new Promise((r) => setTimeout(r, 30))
    expect(fetchFilingCheck).not.toHaveBeenCalled()
    expect(updateSAInspectionSP).not.toHaveBeenCalled()
    // …and once the required field is filled the very same click goes through
    fillCount('3')
    save()
    await waitFor(() => expect(updateSAInspectionSP).toHaveBeenCalledTimes(1))
  })

  // MUTATION: pass `{}` as the baseline map -> red (unchanged text is sent).
  it('checks ONLY text that differs from what was loaded, against the inspection', async () => {
    render(<Detail {...props(base)} />)
    clickEdit(); fillCount('3')
    fireEvent.change(area('sa_recommendation'), { target: { value: 'palitan ang cctv sa bodega' } })   // rm_mic_concerns stays as loaded
    save()
    await waitFor(() => expect(updateSAInspectionSP).toHaveBeenCalledTimes(1))
    expect(fetchFilingCheck).toHaveBeenCalledTimes(1)
    const sent = fetchFilingCheck.mock.calls[0][0]
    expect(sent).toMatchObject({ kind: 'inspection', surface, context: { inspectionId: 'insp-1' } })
    expect(sent.segments).toEqual([{ field: 'sa_recommendation', text: 'palitan ang cctv sa bodega' }])
  })

  // MUTATION: drop the `<fieldset disabled={busy}>` around the edit fields -> the textarea is editable while the kinds read is pending, red.
  it('while the kinds read is pending the fields are locked (nothing typed after Save can be lost) and the form is still visible', async () => {
    let resolveKinds!: (v: Set<string>) => void
    fetchFilingKinds.mockReturnValue(new Promise<Set<string>>((r) => { resolveKinds = r }))
    render(<Detail {...props(base)} />)
    clickEdit(); fillCount('3')
    fireEvent.change(area('sa_recommendation'), { target: { value: 'palitan ang cctv sa bodega' } })
    expect(area('sa_recommendation')).not.toBeDisabled()
    save()
    await waitFor(() => expect(area('sa_recommendation')).toBeDisabled())
    expect(document.querySelector('form')!.className).not.toContain('hidden')
    expect(screen.getByRole('button', { name: /saving/i })).toBeDisabled()
    expect(screen.getByRole('button', { name: /^cancel$/i })).not.toBeDisabled()      // Cancel stays usable
    fetchFilingCheck.mockResolvedValue({ status: 'ready', items: [] })
    resolveKinds(new Set(['inspection']))
    await waitFor(() => expect(updateSAInspectionSP).toHaveBeenCalledTimes(1))
    expect((updateSAInspectionSP.mock.calls[0][2] as FormData).get('sa_recommendation')).toBe('palitan ang cctv sa bodega')   // the FormData was captured before the lock
  })

  // MUTATION: pass `{}` as the baseline map -> red; build the FormData after an await -> the photo assertion goes red.
  it('nothing changed ⇒ no check; the save still goes out with a chosen photo File intact', async () => {
    render(<Detail {...props(base)} />)
    clickEdit(); fillCount('3')
    choosePhoto(new File(['x'], 'site.jpg', { type: 'image/jpeg' }))
    save()
    await waitFor(() => expect(updateSAInspectionSP).toHaveBeenCalledTimes(1))
    expect(fetchFilingCheck).not.toHaveBeenCalled()
    const fd = updateSAInspectionSP.mock.calls[0][2] as FormData
    const photo = fd.get('photo') as File
    expect(photo).toBeInstanceOf(File)
    expect(photo.name).toBe('site.jpg')
    expect(fd.has('__grammar_token')).toBe(false)
  })

  // MUTATION: drop `resetFiling()` from the success effect -> the new-token assertion goes red; render `{null}` instead of `{filing.step}` -> red.
  it('Use ⇒ the action gets the suggestion + decisions AND the photo; after success a new edit is a new filing (new token)', async () => {
    const tokens: string[] = []
    fetchFilingCheck.mockImplementation(async (input: { filingToken: string; segments: { field: string; text: string }[] }) => {
      tokens.push(input.filingToken)
      const s = input.segments[0]
      return { status: 'ready', items: [{ checkId: K1, field: s.field, original: s.text, suggested: 'No concerns reported.', categories: ['grammar'], drift: [] }] }
    })
    render(<Detail {...props(base)} />)
    clickEdit(); fillCount('3')
    fireEvent.change(area('rm_mic_concerns'), { target: { value: 'wala pong concerns dito' } })
    choosePhoto(new File(['x'], 'site.jpg', { type: 'image/jpeg' }))
    save()
    fireEvent.click(await screen.findByRole('button', { name: /use suggestion/i }))
    fireEvent.click(screen.getByRole('button', { name: /^continue$/i }))
    await waitFor(() => expect(updateSAInspectionSP).toHaveBeenCalledTimes(1))
    const fd = updateSAInspectionSP.mock.calls[0][2] as FormData
    expect(fd.get('rm_mic_concerns')).toBe('No concerns reported.')
    expect((fd.get('photo') as File).name).toBe('site.jpg')
    expect(JSON.parse(String(fd.get('__grammar_decisions')))).toEqual([{ checkId: K1, finalText: 'No concerns reported.' }])
    expect(fd.get('__grammar_token')).toBe(tokens[0])
    // success leaves edit mode (the view); a later edit is a brand-new filing
    await screen.findByRole('button', { name: /^edit/i })
    clickEdit(); fillCount('3')
    fireEvent.change(area('rm_mic_concerns'), { target: { value: 'ibang concerns naman ito' } })
    save()
    await waitFor(() => expect(tokens).toHaveLength(2))
    expect(tokens[1]).not.toBe(tokens[0])
  })

  // Failure caught: Change, then Save with nothing picked, writes the inspection with no guard at all.
  it('refuses to save with no guard, and Cancel drops the message', async () => {
    Object.assign(guard, { id: '', name: '' })
    render(<Detail {...props(base)} />)
    clickEdit(); fillCount('3')
    save()
    expect(await screen.findByText('Pick the guard on duty, or type the name.')).toBeTruthy()
    await new Promise((r) => setTimeout(r, 30))
    expect(updateSAInspectionSP).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: /^cancel$/i }))
    clickEdit()
    expect(screen.queryByText('Pick the guard on duty, or type the name.')).toBeNull()
  })

  // Failure caught: the guard check demands both fields, so a linked record with no saved name (or a typed name) cannot be saved.
  it.each([['g1', ''], ['', 'Relief, Rey']])('saves with guard id %j and name %j', async (id, name) => {
    Object.assign(guard, { id, name })
    render(<Detail {...props(base)} />)
    clickEdit(); fillCount('3')
    save()
    await waitFor(() => expect(updateSAInspectionSP).toHaveBeenCalledTimes(1))
  })

  // MUTATION: make Cancel not leave edit mode (drop `setIsEditing(false)`) -> red.
  it('Cancel while editing closes the form and saves nothing', async () => {
    render(<Detail {...props(base)} />)
    clickEdit()
    fireEvent.click(screen.getByRole('button', { name: /^cancel$/i }))
    await screen.findByRole('button', { name: /^edit/i })
    expect(updateSAInspectionSP).not.toHaveBeenCalled()
  })
})
