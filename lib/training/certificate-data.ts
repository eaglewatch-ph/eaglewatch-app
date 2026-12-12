// lib/training/certificate-data.ts
// SERVER-ONLY assembly of CertificateData for the certificate PDF route.
// The CALLER (the route) must have already authorized `employeeId` (own, or an
// admin's ?as= target) — these loaders trust the id and use the service-role
// client, mirroring lib/training/recert-admin.ts:getEmployeeCertifications.
import 'server-only'
import { createAdminClient } from '@/lib/supabase/admin'
import { effectiveDueAt } from '@/lib/training/recert'
import { moduleCertSerial, curriculumCertSerial, certValidity, curriculumValidUntil } from '@/lib/training/certificate'
import { loadCadenceContext } from '@/lib/training/cadence-context'
import { getRefresherDueSoonDays } from '@/lib/training/settings'
import type { CertificateData } from '@/types/training'

interface Recipient {
  fullName: string
  guardCode: string | null
  position: string | null
  detachmentName: string | null
}

/** Identity block for the certificate header. Multi-FK embed is qualified. */
async function loadRecipient(admin: any, employeeId: string): Promise<Recipient | null> {
  const { data: emp } = await admin
    .from('employees')
    .select('full_name, guard_code, position, detachments!detachment_id(name)')
    .eq('id', employeeId)
    .maybeSingle()
  if (!emp) return null
  return {
    fullName: emp.full_name ?? '—',
    guardCode: emp.guard_code ?? null,
    position: emp.position ?? null,
    detachmentName: emp.detachments?.name ?? null,
  }
}

/** The current, completed cycle of a (guard, module) → a module certificate.
 *  Returns null when the module is not currently complete for the guard. */
export async function loadModuleCertificate(
  employeeId: string,
  moduleId: string,
  now = new Date(),
): Promise<CertificateData | null> {
  const admin = createAdminClient() as any
  const { data: row } = await admin
    .from('training_module_completions')
    .select('id, cycle, curriculum_id, completed_at, training_modules!inner(title, version, refresher_interval_value, refresher_interval_unit)')
    .eq('employee_id', employeeId)
    .eq('module_id', moduleId)
    .is('superseded_at', null)
    .not('completed_at', 'is', null)
    .maybeSingle()
  if (!row || !row.completed_at) return null
  const mod = row.training_modules
  const recipient = await loadRecipient(admin, employeeId)
  if (!recipient) return null

  const ctx = await loadCadenceContext(admin, [employeeId], [row.curriculum_id])
  const cadence = ctx.cadenceFor(employeeId, row.curriculum_id, moduleId, {
    value: mod?.refresher_interval_value ?? null,
    unit: mod?.refresher_interval_unit ?? null,
  })
  const validUntil = cadence.value && cadence.unit ? effectiveDueAt(row.completed_at, cadence.value, cadence.unit) : null
  return {
    kind: 'module',
    serial: moduleCertSerial(row.id, row.cycle),
    recipient,
    subjectTitle: mod?.title ?? 'a module',
    subjectVersion: mod?.version ?? null,
    validFrom: row.completed_at,
    validUntil,
    validity: certValidity(validUntil, now.getTime(), await getRefresherDueSoonDays(admin)),
    generatedAt: now.toISOString(),
  }
}

/** A completed curriculum enrollment → a curriculum completion certificate.
 *  valid-until = earliest due across the curriculum's recurring member modules.
 *  Returns null when the enrollment is not complete. */
export async function loadCurriculumCertificate(
  employeeId: string,
  curriculumId: string,
  now = new Date(),
): Promise<CertificateData | null> {
  const admin = createAdminClient() as any
  const { data: enr } = await admin
    .from('training_enrollments')
    .select('id, completed_at, training_curricula!inner(name)')
    .eq('employee_id', employeeId)
    .eq('curriculum_id', curriculumId)
    .eq('status', 'complete')
    .not('completed_at', 'is', null)
    .maybeSingle()
  if (!enr || !enr.completed_at) return null
  const recipient = await loadRecipient(admin, employeeId)
  if (!recipient) return null

  // Member modules' due dates → earliest = curriculum valid-until.
  // Override-only modules (no default interval) are now included; cadence resolution
  // returns null for non-recurring modules with no override, so they map to null (same as before).
  const { data: members } = await admin
    .from('training_module_completions')
    .select('module_id, completed_at, training_modules!inner(refresher_interval_value, refresher_interval_unit)')
    .eq('employee_id', employeeId)
    .eq('curriculum_id', curriculumId)
    .is('superseded_at', null)
    .not('completed_at', 'is', null)
  const ctx = await loadCadenceContext(admin, [employeeId], [curriculumId])
  const memberDueAts = ((members ?? []) as any[]).map((m) => {
    const cadence = ctx.cadenceFor(employeeId, curriculumId, m.module_id, {
      value: m.training_modules?.refresher_interval_value ?? null,
      unit: m.training_modules?.refresher_interval_unit ?? null,
    })
    return cadence.value && cadence.unit && m.completed_at ? effectiveDueAt(m.completed_at, cadence.value, cadence.unit) : null
  })
  const validUntil = curriculumValidUntil(memberDueAts)
  return {
    kind: 'curriculum',
    serial: curriculumCertSerial(enr.id),
    recipient,
    subjectTitle: enr.training_curricula?.name ?? 'Training curriculum',
    subjectVersion: null,
    validFrom: enr.completed_at,
    validUntil,
    validity: certValidity(validUntil, now.getTime(), await getRefresherDueSoonDays(admin)),
    generatedAt: now.toISOString(),
  }
}
