// lib/post-inspections/load-form.ts
//
// Server loaders for the form-builder surface. Server-only.

import { createClient } from '@/lib/supabase/server'
import type { QuestionDraft } from './form'
import type {
  InspectionQuestionRow, InspectionTemplate, InspectionTemplateVersion,
} from './types'

export type VersionWithQuestions = {
  version: InspectionTemplateVersion
  questions: QuestionDraft[]
}

export type InspectionFormBundle = {
  detachment: { id: string; name: string }
  template: InspectionTemplate | null
  versions: InspectionTemplateVersion[] // newest first
  published: VersionWithQuestions | null // = template.current_version_id
  draft: VersionWithQuestions | null     // published_at IS NULL
}

export function rowToDraft(row: InspectionQuestionRow): QuestionDraft {
  return {
    question_key: row.question_key,
    section_label: row.section_label,
    label: row.label,
    type: row.type,
    options: Array.isArray(row.options) ? row.options : [],
    required: row.required,
    flag_rule: row.flag_rule ?? null,
  }
}

export async function loadInspectionFormBundle(detachmentId: string): Promise<InspectionFormBundle | null> {
  const supabase = await createClient()
  /* eslint-disable @typescript-eslint/no-explicit-any */
  const [det, tpl] = await Promise.all([
    (supabase as any).from('detachments').select('id, name').eq('id', detachmentId).maybeSingle(),
    (supabase as any).from('inspection_templates').select('*').eq('detachment_id', detachmentId).maybeSingle(),
  ])
  if (!det.data) return null
  const template = (tpl.data ?? null) as InspectionTemplate | null
  if (!template) {
    return { detachment: det.data, template: null, versions: [], published: null, draft: null }
  }
  const { data: versionRows } = await (supabase as any)
    .from('inspection_template_versions')
    .select('*')
    .eq('template_id', template.id)
    .order('version_no', { ascending: false })
    .limit(200)
  const versions = (versionRows ?? []) as InspectionTemplateVersion[]
  const draftVersion = versions.find((v) => v.published_at === null) ?? null
  const publishedVersion = versions.find((v) => v.id === template.current_version_id) ?? null
  const wanted = [draftVersion?.id, publishedVersion?.id].filter(Boolean) as string[]
  let questionRows: InspectionQuestionRow[] = []
  if (wanted.length > 0) {
    const { data } = await (supabase as any)
      .from('inspection_questions')
      .select('*')
      .in('version_id', wanted)
      .order('sort_order')
      .limit(1000)
    questionRows = (data ?? []) as InspectionQuestionRow[]
  }
  /* eslint-enable @typescript-eslint/no-explicit-any */
  const forVersion = (v: InspectionTemplateVersion | null): VersionWithQuestions | null =>
    v ? { version: v, questions: questionRows.filter((r) => r.version_id === v.id).map(rowToDraft) } : null
  return {
    detachment: det.data as { id: string; name: string },
    template,
    versions,
    published: forVersion(publishedVersion),
    draft: forVersion(draftVersion),
  }
}

export type CopySource = {
  detachment_id: string
  detachment_name: string
  template_id: string
  version_no: number
  question_count: number
  published_at: string
}

/** Detachments with a published form (for "start from another detachment"). */
export async function loadCopySources(excludeDetachmentId: string): Promise<CopySource[]> {
  const supabase = await createClient()
  /* eslint-disable @typescript-eslint/no-explicit-any */
  const { data: templates } = await (supabase as any)
    .from('inspection_templates')
    .select('id, detachment_id, current_version_id, detachments!detachment_id(name)')
    .not('current_version_id', 'is', null)
    .neq('detachment_id', excludeDetachmentId)
    .limit(500)
  const rows = (templates ?? []) as {
    id: string; detachment_id: string; current_version_id: string
    detachments: { name: string } | null
  }[]
  if (rows.length === 0) return []
  const versionIds = rows.map((r) => r.current_version_id)
  const [{ data: versions }, { data: questions }] = await Promise.all([
    (supabase as any).from('inspection_template_versions')
      .select('id, version_no, published_at').in('id', versionIds).limit(500),
    (supabase as any).from('inspection_questions')
      .select('version_id').in('version_id', versionIds).limit(20000),
  ])
  /* eslint-enable @typescript-eslint/no-explicit-any */
  const versionById = new Map((versions ?? []).map((v: { id: string }) => [v.id, v]))
  const counts = new Map<string, number>()
  for (const q of (questions ?? []) as { version_id: string }[]) {
    counts.set(q.version_id, (counts.get(q.version_id) ?? 0) + 1)
  }
  return rows
    .map((r) => {
      const v = versionById.get(r.current_version_id) as { version_no: number; published_at: string } | undefined
      return {
        detachment_id: r.detachment_id,
        detachment_name: r.detachments?.name ?? 'Unknown detachment',
        template_id: r.id,
        version_no: v?.version_no ?? 0,
        question_count: counts.get(r.current_version_id) ?? 0,
        published_at: v?.published_at ?? '',
      }
    })
    .sort((a, b) => a.detachment_name.localeCompare(b.detachment_name))
}

export type FormStatus =
  | { state: 'none' }
  | { state: 'draft_only'; draftVersionNo: number }
  | { state: 'published'; publishedVersionNo: number }
  | { state: 'published_with_draft'; publishedVersionNo: number; draftVersionNo: number }

/** Lightweight status for the settings-page card. */
export async function loadInspectionFormStatus(detachmentId: string): Promise<FormStatus> {
  const supabase = await createClient()
  /* eslint-disable @typescript-eslint/no-explicit-any */
  const { data: template } = await (supabase as any)
    .from('inspection_templates')
    .select('id, current_version_id')
    .eq('detachment_id', detachmentId)
    .maybeSingle()
  if (!template) return { state: 'none' }
  const { data: versions } = await (supabase as any)
    .from('inspection_template_versions')
    .select('id, version_no, published_at')
    .eq('template_id', template.id)
    .limit(200)
  /* eslint-enable @typescript-eslint/no-explicit-any */
  const list = (versions ?? []) as { id: string; version_no: number; published_at: string | null }[]
  const draft = list.find((v) => v.published_at === null)
  const published = list.find((v) => v.id === template.current_version_id)
  if (published && draft) return { state: 'published_with_draft', publishedVersionNo: published.version_no, draftVersionNo: draft.version_no }
  if (published) return { state: 'published', publishedVersionNo: published.version_no }
  if (draft) return { state: 'draft_only', draftVersionNo: draft.version_no }
  return { state: 'none' }
}
