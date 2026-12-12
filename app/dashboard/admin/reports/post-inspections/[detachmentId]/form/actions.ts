'use server'

import { randomUUID } from 'crypto'
import { revalidatePath } from 'next/cache'
import { requireAdmin } from '@/lib/auth'
import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { createClient } from '@/lib/supabase/server'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { validateQuestions, type QuestionDraft } from '@/lib/post-inspections/form'
import {
  STANDARD_TEMPLATE_NAME, STANDARD_TEMPLATE_QUESTIONS,
} from '@/lib/post-inspections/default-template'

type Result = { ok?: true; error?: string }

const INDEX_PATH = '/dashboard/admin/reports/post-inspections'
const settingsPath = (detachmentId: string) => `${INDEX_PATH}/${detachmentId}`
const formPath = (detachmentId: string) => `${settingsPath(detachmentId)}/form`

async function gate(): Promise<{ error?: string }> {
  await requireAdmin()
  const edit = await requireSectionEdit('post-inspections')
  if (!edit.ok) return { error: edit.error }
  return {}
}

function fail(e: unknown, fallback: string): Result {
  const err = e as { digest?: string; message?: string }
  if (err?.digest?.startsWith('NEXT_REDIRECT')) throw e
  return { error: err?.message ?? fallback }
}

function revalidateForm(detachmentId: string) {
  revalidatePath(formPath(detachmentId))
  revalidatePath(settingsPath(detachmentId))
  revalidatePath(INDEX_PATH)
}

/** RPC payload: array index → sort_order; missing keys get fresh uuids. */
function toRpcPayload(questions: QuestionDraft[]) {
  return questions.map((q, i) => ({
    question_key: q.question_key || randomUUID(),
    section_label: q.section_label,
    label: q.label.trim(),
    type: q.type,
    options: q.type === 'choice' ? q.options.map((o) => o.trim()) : [],
    required: q.required,
    flag_rule: q.flag_rule,
    sort_order: i * 10,
  }))
}

// ── Setup ────────────────────────────────────────────────────────────

/** Create the detachment's template (idempotent) + first draft.
 *  seed 'standard' loads the ANE-derived starter questions. */
export async function createInspectionTemplate(
  detachmentId: string,
  seed: 'blank' | 'standard',
): Promise<Result> {
  try {
    const g = await gate()
    if (g.error) return { error: g.error }
    const supabase = await createClient()
    /* eslint-disable @typescript-eslint/no-explicit-any */
    let { data: template } = await (supabase as any).from('inspection_templates')
      .select('id').eq('detachment_id', detachmentId).maybeSingle()
    if (!template) {
      const { data: det } = await (supabase as any).from('detachments')
        .select('id').eq('id', detachmentId).maybeSingle()
      if (!det) return { error: 'Detachment not found.' }
      const { data: inserted, error } = await (supabase as any).from('inspection_templates')
        .insert({ detachment_id: detachmentId, name: STANDARD_TEMPLATE_NAME })
        .select('id').single()
      if (error && error.code !== '23505') return { error: error.message }
      template = inserted
      if (!template) {
        const { data: raced } = await (supabase as any).from('inspection_templates')
          .select('id').eq('detachment_id', detachmentId).maybeSingle()
        template = raced
      }
    }
    if (!template) return { error: 'Failed to set up the form.' }
    const { data: draftId, error: draftError } = await (supabase as any)
      .rpc('create_inspection_template_draft', { p_template_id: template.id })
    if (draftError) return { error: draftError.message }
    if (seed === 'standard') {
      const payload = toRpcPayload(
        STANDARD_TEMPLATE_QUESTIONS.map((q) => ({ ...q, question_key: randomUUID() })),
      )
      const { error: seedError } = await (supabase as any)
        .rpc('replace_inspection_draft_questions', { p_version_id: draftId, p_questions: payload })
      if (seedError) return { error: seedError.message }
    }
    /* eslint-enable @typescript-eslint/no-explicit-any */
    void logAuditEvent({
      action: AUDIT_ACTIONS.post_inspections.template_change,
      resourceType: 'inspection_templates',
      resourceId: template.id,
      metadata: { action: 'create', detachment_id: detachmentId, seed },
    }).catch(() => {})
    revalidateForm(detachmentId)
    return { ok: true }
  } catch (e: unknown) {
    return fail(e, 'Failed to set up the form')
  }
}

/** Copy another detachment's published form in as this detachment's draft.
 *  Refuses if a draft with questions exists, unless replaceExisting. */
export async function copyInspectionTemplateFrom(
  detachmentId: string,
  sourceDetachmentId: string,
  replaceExisting: boolean,
): Promise<Result> {
  try {
    const g = await gate()
    if (g.error) return { error: g.error }
    if (detachmentId === sourceDetachmentId) return { error: 'Pick a different detachment.' }
    const supabase = await createClient()
    /* eslint-disable @typescript-eslint/no-explicit-any */
    const { data: source } = await (supabase as any).from('inspection_templates')
      .select('id, current_version_id').eq('detachment_id', sourceDetachmentId).maybeSingle()
    if (!source?.current_version_id) {
      return { error: 'That detachment has no published form to copy.' }
    }
    let { data: template } = await (supabase as any).from('inspection_templates')
      .select('id').eq('detachment_id', detachmentId).maybeSingle()
    if (!template) {
      const { data: inserted, error } = await (supabase as any).from('inspection_templates')
        .insert({ detachment_id: detachmentId, name: STANDARD_TEMPLATE_NAME })
        .select('id').single()
      if (error && error.code !== '23505') return { error: error.message }
      template = inserted
      if (!template) {
        const { data: raced } = await (supabase as any).from('inspection_templates')
          .select('id').eq('detachment_id', detachmentId).maybeSingle()
        template = raced
      }
    }
    if (!template) return { error: 'Failed to set up the form.' }
    const { data: existingDraft } = await (supabase as any).from('inspection_template_versions')
      .select('id').eq('template_id', template.id).is('published_at', null).maybeSingle()
    if (existingDraft) {
      const { count } = await (supabase as any).from('inspection_questions')
        .select('id', { count: 'exact', head: true }).eq('version_id', existingDraft.id)
      if ((count ?? 0) > 0 && !replaceExisting) {
        return { error: 'This form already has a draft in progress. Confirm replacing it to continue.' }
      }
    }
    const { error: cloneError } = await (supabase as any).rpc('create_inspection_template_draft', {
      p_template_id: template.id,
      p_source_version_id: source.current_version_id,
      p_regenerate_keys: true,
      p_replace_draft_id: existingDraft?.id ?? null,
    })
    if (cloneError) return { error: cloneError.message }
    /* eslint-enable @typescript-eslint/no-explicit-any */
    void logAuditEvent({
      action: AUDIT_ACTIONS.post_inspections.template_change,
      resourceType: 'inspection_templates',
      resourceId: template.id,
      metadata: { action: 'copy_from', detachment_id: detachmentId, source_detachment_id: sourceDetachmentId },
    }).catch(() => {})
    revalidateForm(detachmentId)
    return { ok: true }
  } catch (e: unknown) {
    return fail(e, 'Failed to copy the form')
  }
}

// ── Draft editing ────────────────────────────────────────────────────

export async function saveDraftQuestions(
  detachmentId: string,
  versionId: string,
  questions: QuestionDraft[],
  expectedUpdatedAt: string,
): Promise<Result> {
  try {
    const g = await gate()
    if (g.error) return { error: g.error }
    const errors = validateQuestions(questions)
    if (errors.length > 0) return { error: errors[0] }
    const supabase = await createClient()
    /* eslint-disable-next-line @typescript-eslint/no-explicit-any */
    const { error } = await (supabase as any).rpc('replace_inspection_draft_questions', {
      p_version_id: versionId,
      p_questions: toRpcPayload(questions),
      p_expected_updated_at: expectedUpdatedAt,
    })
    if (error) return { error: error.message }
    void logAuditEvent({
      action: AUDIT_ACTIONS.post_inspections.question_change,
      resourceType: 'inspection_template_versions',
      resourceId: versionId,
      metadata: { action: 'save_draft', detachment_id: detachmentId, question_count: questions.length },
    }).catch(() => {})
    revalidateForm(detachmentId)
    return { ok: true }
  } catch (e: unknown) {
    return fail(e, 'Failed to save the draft')
  }
}

/** Save (if provided) then publish, server-side. */
export async function publishInspectionDraft(
  detachmentId: string,
  versionId: string,
  questions: QuestionDraft[],
  expectedUpdatedAt: string,
): Promise<Result> {
  try {
    const g = await gate()
    if (g.error) return { error: g.error }
    const errors = validateQuestions(questions)
    if (errors.length > 0) return { error: errors[0] }
    const supabase = await createClient()
    /* eslint-disable @typescript-eslint/no-explicit-any */
    const { data: savedAt, error: saveError } = await (supabase as any)
      .rpc('replace_inspection_draft_questions', {
        p_version_id: versionId,
        p_questions: toRpcPayload(questions),
        p_expected_updated_at: expectedUpdatedAt,
      })
    if (saveError) return { error: saveError.message }
    const { error: publishError } = await (supabase as any)
      .rpc('publish_inspection_template_version', {
        p_version_id: versionId,
        p_expected_updated_at: savedAt,
      })
    if (publishError) return { error: publishError.message }
    /* eslint-enable @typescript-eslint/no-explicit-any */
    void logAuditEvent({
      action: AUDIT_ACTIONS.post_inspections.template_change,
      resourceType: 'inspection_template_versions',
      resourceId: versionId,
      metadata: { action: 'publish', detachment_id: detachmentId, question_count: questions.length },
    }).catch(() => {})
    revalidateForm(detachmentId)
    return { ok: true }
  } catch (e: unknown) {
    return fail(e, 'Failed to publish the form')
  }
}

/** "Edit form" on a published template: new draft cloning the published version. */
export async function createInspectionDraft(detachmentId: string, templateId: string): Promise<Result> {
  try {
    const g = await gate()
    if (g.error) return { error: g.error }
    const supabase = await createClient()
    /* eslint-disable @typescript-eslint/no-explicit-any */
    const { data: template } = await (supabase as any).from('inspection_templates')
      .select('id, current_version_id').eq('id', templateId).maybeSingle()
    if (!template) return { error: 'Form not found.' }
    const { error } = await (supabase as any).rpc('create_inspection_template_draft', {
      p_template_id: templateId,
      p_source_version_id: template.current_version_id,
    })
    if (error) return { error: error.message }
    /* eslint-enable @typescript-eslint/no-explicit-any */
    void logAuditEvent({
      action: AUDIT_ACTIONS.post_inspections.template_change,
      resourceType: 'inspection_templates',
      resourceId: templateId,
      metadata: { action: 'new_draft', detachment_id: detachmentId },
    }).catch(() => {})
    revalidateForm(detachmentId)
    return { ok: true }
  } catch (e: unknown) {
    return fail(e, 'Failed to start a new draft')
  }
}

/** Discard the draft. Only allowed when a published version exists
 *  (otherwise the form would have no versions at all — clear questions instead). */
export async function discardInspectionDraft(detachmentId: string, versionId: string): Promise<Result> {
  try {
    const g = await gate()
    if (g.error) return { error: g.error }
    const supabase = await createClient()
    /* eslint-disable @typescript-eslint/no-explicit-any */
    const { data: version } = await (supabase as any).from('inspection_template_versions')
      .select('id, template_id, published_at, version_no').eq('id', versionId).maybeSingle()
    if (!version) return { error: 'Draft not found.' }
    if (version.published_at) return { error: 'Published versions cannot be discarded.' }
    const { data: template } = await (supabase as any).from('inspection_templates')
      .select('current_version_id').eq('id', version.template_id).maybeSingle()
    if (!template?.current_version_id) {
      return { error: 'This is the only version — clear its questions instead of discarding.' }
    }
    const { error } = await (supabase as any).from('inspection_template_versions')
      .delete().eq('id', versionId)
    if (error) return { error: error.message }
    /* eslint-enable @typescript-eslint/no-explicit-any */
    void logAuditEvent({
      action: AUDIT_ACTIONS.post_inspections.template_change,
      resourceType: 'inspection_template_versions',
      resourceId: versionId,
      metadata: { action: 'discard_draft', detachment_id: detachmentId, version_no: version.version_no },
    }).catch(() => {})
    revalidateForm(detachmentId)
    return { ok: true }
  } catch (e: unknown) {
    return fail(e, 'Failed to discard the draft')
  }
}

export async function renameInspectionTemplate(
  detachmentId: string,
  templateId: string,
  name: string,
  expectedUpdatedAt: string,
): Promise<Result> {
  try {
    const g = await gate()
    if (g.error) return { error: g.error }
    const trimmed = name.trim()
    if (!trimmed) return { error: 'Form name is required.' }
    const supabase = await createClient()
    /* eslint-disable-next-line @typescript-eslint/no-explicit-any */
    const { error } = await (supabase as any).from('inspection_templates')
      .update({ name: trimmed }).eq('id', templateId).eq('updated_at', expectedUpdatedAt)
      .select('id').single()
    if (error) {
      if (error.code === 'PGRST116') return { error: 'Another admin edited this form. Refresh and try again.' }
      return { error: error.message }
    }
    void logAuditEvent({
      action: AUDIT_ACTIONS.post_inspections.template_change,
      resourceType: 'inspection_templates',
      resourceId: templateId,
      metadata: { action: 'rename', detachment_id: detachmentId, name: trimmed },
    }).catch(() => {})
    revalidateForm(detachmentId)
    return { ok: true }
  } catch (e: unknown) {
    return fail(e, 'Failed to rename the form')
  }
}
