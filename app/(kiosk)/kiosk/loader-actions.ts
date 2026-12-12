'use server'
import { createAdminClient } from '@/lib/supabase/admin'
import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { resolveOpenKioskSession } from '@/lib/training/kiosk'
import type { ActionResult } from '@/types/training-auth'

export interface KioskModule {
  id: string
  title: string
  isRequired: boolean
  lessons: {
    id: string
    title: string
    type: string
    done: boolean
    ackRequiresSignature: boolean
  }[]
  exam: { id: string; passed: boolean } | null
}

export async function getKioskModules(sessionId: string): Promise<ActionResult<KioskModule[]>> {
  const g = await requireSectionEdit('training')
  if (!g.ok) return { ok: false, error: 'No access.' }
  if (!g.access.isAdmin) return { ok: false, error: 'No access.' }
  const rl = await gate('training_kiosk_action', `user:${g.access.userId}`, { userId: g.access.userId, resourceType: 'training_kiosk' })
  if (!rl.allowed) return { ok: false, error: rateLimitError(rl, 'training_kiosk_action').message }
  const admin: any = createAdminClient()
  const session = await resolveOpenKioskSession(admin, sessionId, g.access.userId)
  if (!session) return { ok: false, error: 'Session not found or already closed.' }
  const empId = session.employee_id
  const { data: curriculum } = await admin.from('training_curricula')
    .select('id').eq('is_default', true).eq('active', true).limit(1).maybeSingle()
  if (!curriculum) return { ok: true, data: [] }
  const { data: modules } = await admin.from('training_modules')
    .select('id, title, is_required, position')
    .eq('curriculum_id', curriculum.id).eq('status', 'published').order('position')
  const moduleIds = (modules ?? []).map((m: any) => m.id)
  if (!moduleIds.length) return { ok: true, data: [] }
  const [{ data: lessons }, { data: exams }, { data: progress }, { data: passes }] = await Promise.all([
    admin.from('training_lessons')
      .select('id, module_id, title, type, position, ack_requires_signature')
      .in('module_id', moduleIds).order('position'),
    admin.from('training_exams').select('id, module_id').in('module_id', moduleIds),
    admin.from('training_lesson_progress')
      .select('lesson_id').eq('employee_id', empId).eq('status', 'completed'),
    admin.from('training_exam_attempts')
      .select('exam_id').eq('employee_id', empId).eq('passed', true),
  ])
  const done = new Set((progress ?? []).map((r: any) => r.lesson_id))
  const passedExam = new Set((passes ?? []).map((r: any) => r.exam_id))
  const examByModule = new Map<string, any>((exams ?? []).map((e: any) => [e.module_id, e]))
  const data: KioskModule[] = (modules ?? []).map((m: any) => {
    const exam = examByModule.get(m.id)
    return {
      id: m.id,
      title: m.title,
      isRequired: m.is_required,
      lessons: (lessons ?? [])
        .filter((l: any) => l.module_id === m.id)
        .map((l: any) => ({
          id: l.id, title: l.title, type: l.type,
          ackRequiresSignature: l.ack_requires_signature,
          done: done.has(l.id),
        })),
      exam: exam ? { id: exam.id, passed: passedExam.has(exam.id) } : null,
    }
  })
  return { ok: true, data }
}
