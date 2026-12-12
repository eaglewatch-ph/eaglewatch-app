// lib/guard-guide/profile.ts
//
// Builds the GuardProfile the Guard Guide's template cards pre-fill from. Server
// only: it reads the signed-in guard's own employee row and the contact number
// of their on-site supervisor.
//
// Privacy: the profile is handed to the page as plain data and used in the
// browser to pre-fill and to build sms: links. Nothing here caches or stores
// personal data, the only log is a constant message with a Supabase error code,
// and a failed read degrades to empty fields instead of throwing at a guard
// (the offline payload asks for `strict` instead: see loadGuardProfile).
//
// `sic` is deliberately never set (owner decision): the card then shows its
// "copy the message and send it to your SIC" fallback.
import 'server-only'
import { getGuardWhereToReport } from '@/lib/dashboard/role-home/fetchers/guard/where-to-report'
import { toMobileNsn, normalizePhPhone } from '@/lib/detachments/phone'
import { loadEmployeePii } from '@/lib/employees/pii-lookup'
import { employeeForUser } from '@/lib/employees/employee-for-user'
import { isSupervisorPosition } from '@/lib/employees'
import { guideAudience } from './audience'
import type { GuardProfile } from './template-engine'

/** 'male' -> SG, 'female' -> LG (case and spaces ignored); blank or anything else -> null (no default). */
export function prefixFromGender(raw: string | null | undefined): 'SG' | 'LG' | null {
  const g = (raw ?? '').trim().toLowerCase()
  return g === 'male' ? 'SG' : g === 'female' ? 'LG' : null
}

/** "0900 123 4567" / "+639001234567" -> "+639001234567"; landline, invalid or blank -> null. */
export function phToE164(raw: string | null | undefined): string | null {
  const nsn = toMobileNsn(raw)
  return nsn ? `+63${nsn}` : null
}

export interface GuardProfileInput {
  fullName?: string | null
  surname?: string | null
  detachment?: string | null
  /** The guard's own contact_number, as stored */
  contactNumber?: string | null
  /** The guard's own gender as stored ('male' / 'female'); only the derived SG / LG prefix leaves this module */
  gender?: string | null
  supervisor?: { employeeId: string | null; name: string | null; phone: string | null } | null
  /** The signed-in guard's employee id, to keep them from texting themselves */
  viewerEmployeeId: string | null
}

const clean = (v: string | null | undefined): string | undefined => {
  const s = (v ?? '').trim()
  return s || undefined
}

export function buildGuardProfile(input: GuardProfileInput): GuardProfile {
  const profile: {
    -readonly [K in keyof GuardProfile]: GuardProfile[K]
  } = {}

  const fullName = clean(input.fullName)
  if (fullName) profile.fullName = fullName
  const surname = clean(input.surname)
  if (surname) profile.surname = surname
  const detachment = clean(input.detachment)
  if (detachment) profile.detachment = detachment
  const contactNo = clean(normalizePhPhone(input.contactNumber))
  if (contactNo) profile.contactNo = contactNo
  const prefix = prefixFromGender(input.gender)
  if (prefix) profile.prefix = prefix

  const sup = input.supervisor
  const supName = clean(sup?.name)
  const supE164 = phToE164(sup?.phone)
  const isViewer = !!sup?.employeeId && sup.employeeId === input.viewerEmployeeId
  if (sup && supName && supE164 && !isViewer) profile.supervisor = { name: supName, e164: supE164 }

  return profile
}

/**
 * Does the signed-in user's OWN employee row hold a supervisor-type position (Supervisor Reliever, Assistant
 * Detachment Commander ...)? Those staff often hold only the `guard` role but must read the supervisor topics.
 * The lookup is the user's own row only (user_id or their linked login, same pick rule as everywhere else: an
 * ambiguous alias is no row). It is skipped when the roles already give the supervisor view. No user, no row, a
 * failed read or a non-supervisor position all read as false, so the failure mode is the plain guard view.
 * A failed read is logged (constant message, error code) so a broken SIC view does not go unnoticed.
 */
export async function loadViewerSupervisorPosition(
  supabase: unknown,
  userId: string | null | undefined,
  roles: readonly string[] | null | undefined,
): Promise<boolean> {
  const read = await readViewerSupervisorPosition(supabase, userId, roles)
  return read.ok && read.supervisorPosition
}

/** The position read with its outcome: `ok: false` is a failed read, which the offline payload must not turn into a plain-guard answer. */
export type PositionRead = { ok: true; supervisorPosition: boolean } | { ok: false }

/**
 * Same lookup as loadViewerSupervisorPosition, but a failed read (an error, a dead connection or a throw) is
 * `{ ok: false }` instead of `false`. No user, or roles that already give the supervisor view, make no read.
 * A failed read is logged (constant message, error code). Two primary rows for one login: the lowest id decides,
 * the same pick as the offline payload.
 */
export async function readViewerSupervisorPosition(
  supabase: unknown,
  userId: string | null | undefined,
  roles: readonly string[] | null | undefined,
): Promise<PositionRead> {
  if (!userId || guideAudience(roles) === 'supervisor') return { ok: true, supervisorPosition: false }
  try {
    const { row, error } = await employeeForUser<{ position: string | null }>(supabase, userId, 'position', {
      order: { column: 'id' },
    })
    // employeeForUser RETURNS the Supabase error (it does not throw), so the catch below never sees it.
    if (error) {
      console.warn('[guard-guide] supervisor position lookup failed', { code: error.code })
      return { ok: false }
    }
    return { ok: true, supervisorPosition: isSupervisorPosition(row?.position) }
  } catch {
    return { ok: false }
  }
}

/** What the page's gate must have already established; recorded on the PII read. */
const GUIDE_PII_GATE =
  "guard guide page: requireSectionViewPage('reports-guard') + canReachGuide(roles, enabled); the viewer's own employee id only"

/**
 * The signed-in account's profile. `employeeId` is null for an unlinked account,
 * which gets an empty profile (the cards then fall back to copy-and-send).
 * Never throws, EXCEPT with `strict`: then any sub-read that failed (employee row, where-to-report, supervisor phone, own
 * PII) throws, so the offline payload can keep a phone's complete copy instead of replacing it with a thinner one. A
 * successful empty answer is still just an absent field.
 */
export async function loadGuardProfile(
  supabase: unknown,
  employeeId: string | null,
  opts: { strict?: boolean } = {},
): Promise<GuardProfile> {
  if (!employeeId) return {}
  const strict = opts.strict === true
  let readFailed = false
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const sb = supabase as any
    const empRes = await sb
      .from('employees')
      .select('full_name, last_name, detachments!detachment_id(name)')
      .eq('id', employeeId)
      .maybeSingle()
    if (empRes?.error || empRes?.status === 0) readFailed = true
    const emp = empRes?.error ? null : empRes?.data

    const where = await getGuardWhereToReport(supabase, employeeId, GUIDE_PII_GATE, { strict }).catch(() => {
      readFailed = true
      return null
    })

    let contactNumber: string | null = null
    let gender: string | null = null
    try {
      const pii = (await loadEmployeePii([employeeId], ['contact_number', 'gender'], GUIDE_PII_GATE)).get(employeeId)
      contactNumber = pii?.contact_number ?? null
      gender = pii?.gender ?? null
    } catch {
      readFailed = true
      contactNumber = null
      gender = null
    }

    if (strict && readFailed) throw new Error('guide profile read failed')
    return buildGuardProfile({
      fullName: emp?.full_name,
      surname: emp?.last_name,
      detachment: emp?.detachments?.name ?? where?.detachmentName,
      contactNumber,
      gender,
      supervisor: where
        ? { employeeId: where.supervisorEmployeeId, name: where.supervisorName, phone: where.supervisorPhone }
        : null,
      viewerEmployeeId: employeeId,
    })
  } catch (err) {
    if (strict) throw err
    return {}
  }
}
