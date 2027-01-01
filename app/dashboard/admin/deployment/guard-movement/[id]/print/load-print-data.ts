import 'server-only'

import type { PrintDocProps } from './MovementPrintDocument'
import { createAdminClient } from '@/lib/supabase/admin'
import { ddoNumberFromControlNo, ddoInclusiveDates, ddoShiftLabel } from '@/lib/ddo/format'
import { DDO_DEFAULTS, DDO_SETTING_KEYS } from '@/lib/ddo/constants'
import { DDO_SHOW_CUSTODIAN_KEY, DDO_SHOW_ADMIN_OFFICER_KEY, parseSignatoryVisible } from '@/lib/ddo/settings'
import { orderVoidLabel, formatSignatoryName } from '@/lib/movements/format'
import { loadOneEmployeePii } from '@/lib/employees/pii-lookup'
import { SYSTEM_FILED_AO_PRINT_REFUSAL, isSystemFiledAo } from '@/lib/movements/system-filed'
import { resolveSignatureMap } from '@/lib/signatures/resolve'
import { ddoSignatoryEntries, type SignatureEntry, type SignatureImages } from '@/lib/signatures/slots'

export type AoPrintLoad = { ok: true; props: PrintDocProps } | { ok: false; message: string }

/** A request-scoped memo for ONE batch: the reads every order of a batch shares (the settings row, the approver /
 *  preparer, a detachment and its client and supervisor) are issued once and reused. It caches the PROMISE, so the
 *  parallel workers share an in-flight read too. Never kept across requests (the settings can change). */
export type AoPrintCache = Map<string, Promise<unknown>>
export const newAoPrintCache = (): AoPrintCache => new Map()
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the Supabase client boundary is untyped here, as in the loader
function memo(cache: AoPrintCache | undefined, key: string, read: () => any): Promise<any> {
  if (!cache) return read()
  let hit = cache.get(key)
  if (!hit) {
    // Promise.resolve: a supabase-js query builder is a LAZY thenable that re-runs the request on every `await`,
    // so the cache must hold the one settled promise, not the builder.
    hit = Promise.resolve(read())
    cache.set(key, hit)
  }
  return hit
}

/** Everything one printable order (Assignment Order / Interview / OJT) needs, as plain data. Shared by the
 *  single-AO print page and the one-window batch route. `message` is a fixed, user-safe string. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function loadAoPrintData(supabase: any, id: string, cache?: AoPrintCache): Promise<AoPrintLoad> {
  const { data: report } = await (supabase as any)
    .from('guard_movement_reports')
    .select('*')
    .eq('id', id)
    .maybeSingle()

  if (!report) {
    return { ok: false, message: 'Order not found.' }
  }
  const AO_LIKE_TYPES = new Set(['assignment_order', 'for_interview', 'for_ojt'])
  if (!AO_LIKE_TYPES.has(report.movement_type)) {
    return { ok: false, message: 'This report is not a printable order.' }
  }
  // [X1] A return the roster import or the stale-leave sweep filed has no paperwork: the route and the batch both refuse it
  // here (the list surfaces hide the link; this is the line that holds for a typed URL).
  if (isSystemFiledAo(report)) {
    return { ok: false, message: SYSTEM_FILED_AO_PRINT_REFUSAL }
  }
  const orderTitle =
    report.movement_type === 'for_interview' ? 'Interview Order' :
    report.movement_type === 'for_ojt'        ? 'OJT Order' :
                                                'Assignment Order'

  const [
    { data: guardEmp },
    { data: detachment },
    { data: sicEmp },
    { data: prepEmp },
    { data: settings },
    { data: supervisorJoin },
  ] = await Promise.all([
    (supabase as any).from('employees').select('full_name, first_name, last_name, guard_code, previous_guard_codes, position').eq('id', report.guard_id).maybeSingle(),
    memo(cache, `detachment:${report.detachment_id}`, () =>
      // The site phone is read by the server: each print page demands the admin role itself before calling this loader.
      (createAdminClient() as any).from('detachments').select('name, address_1, address_2, contact_number, client_id, ddo_shift_hours').eq('id', report.detachment_id).maybeSingle()),
    report.ao_sic_id
      ? (supabase as any).from('employees').select('full_name, position').eq('id', report.ao_sic_id).maybeSingle()
      : Promise.resolve({ data: null }),
    // Prepared By = the admin who CREATED the AO. For admin-created AOs
    // (createAOLikeMovement), submitted_by === reviewer_id since the row
    // is auto-acknowledged in the same write; preferring submitted_by
    // keeps the semantics clear ("creator") and survives any future flow
    // where reviewer_id might lag the creator.
    report.submitted_by
      ? (supabase as any).from('employees').select('full_name, first_name, last_name, position').eq('user_id', report.submitted_by).maybeSingle()
      : Promise.resolve({ data: null }),
    memo(cache, 'app_settings', () => (supabase as any).from('app_settings').select('key, value').in('key', [
      'assignment_order_approver_id',
      'assignment_order_approver_title',
      'assignment_order_approver_signature_url',
      'assignment_order_preparer_id',
      'assignment_order_preparer_title',
      'assignment_order_preparer_signature_url',
      'assignment_order_soundoff_phone',
      'assignment_order_footer_text',
      ...DDO_SETTING_KEYS,
      DDO_SHOW_CUSTODIAN_KEY,
      DDO_SHOW_ADMIN_OFFICER_KEY,
    ])),
    memo(cache, `supervisor:${report.detachment_id}`, () =>
      (supabase as any)
        .from('detachment_supervisors')
        // contact_number dropped from this embed — closed to `authenticated` by
        // the employees column grant; fetched below via loadOneEmployeePii using
        // employee_id, which this row already carries.
        .select('employee_id, employees:employees!detachment_supervisors_employee_id_fkey(full_name)')
        .eq('detachment_id', report.detachment_id)
        .limit(1)
        .maybeSingle()),
  ])

  const settingMap = Object.fromEntries(((settings ?? []) as any[]).map((s: any) => [s.key, s.value]))
  const approverId         = settingMap['assignment_order_approver_id']         || ''
  const approverTitleOverride = settingMap['assignment_order_approver_title']   || ''
  const approverSignatureUrl  = settingMap['assignment_order_approver_signature_url'] || ''
  // Optional Prepared-By override. When set, every printed order shows this
  // fixed signatory (name + title + signature) instead of the admin who
  // happened to create the row — matches how a single-signer agency wants
  // the "Prepared By" line to read. Left blank → falls back to the creator.
  const preparerId            = settingMap['assignment_order_preparer_id']            || ''
  const preparerTitleOverride = settingMap['assignment_order_preparer_title']         || ''
  const preparerSignatureUrl  = settingMap['assignment_order_preparer_signature_url'] || ''
  const soundoffPhone      = settingMap['assignment_order_soundoff_phone']      || ''
  const footerText         = settingMap['assignment_order_footer_text']         || ''

  const [{ data: approverEmp }, { data: preparerOverrideEmp }] = await Promise.all([
    approverId
      ? memo(cache, `employee:${approverId}`, () => (supabase as any).from('employees').select('full_name, first_name, last_name, position').eq('id', approverId).maybeSingle())
      : Promise.resolve({ data: null }),
    preparerId
      ? memo(cache, `employee:${preparerId}`, () => (supabase as any).from('employees').select('full_name, first_name, last_name, position').eq('id', preparerId).maybeSingle())
      : Promise.resolve({ data: null }),
  ])

  const [{ data: clientRow }, gsupPii] = await Promise.all([
    detachment?.client_id
      ? memo(cache, `client:${detachment.client_id}`, () => (supabase as any).from('clients').select('name').eq('id', detachment.client_id).maybeSingle())
      : Promise.resolve({ data: null }),
    // Guard supervisor's phone number for the printed order — closed to
    // `authenticated` by the employees column grant. Both callers (the single-AO
    // print page and the print-batch route) sit under guard-movement/layout.tsx's requireAdmin().
    memo(cache, `pii:${(supervisorJoin as any)?.employee_id ?? ''}`, () =>
      loadOneEmployeePii(
        (supervisorJoin as any)?.employee_id ?? null,
        ['contact_number'],
        'requireAdmin() in guard-movement/layout.tsx',
      )),
  ])

  const gsupEmp = (supervisorJoin as any)?.employees ?? null

  // DDO (page 2) — only for real Assignment Orders, not interview/OJT orders.
  const fa = (v: unknown) => (v && String(v).trim() ? String(v).trim() : '—')
  const ddoDateLong = new Date((report.effective_date as string) + 'T12:00:00Z')
    .toLocaleDateString('en-US', { month: 'long', day: '2-digit', year: 'numeric', timeZone: 'UTC' })
  const ddo = report.movement_type === 'assignment_order'
    ? {
        ddoNo:        ddoNumberFromControlNo(report.ao_control_no ?? '', report.effective_date),
        dateLong:     ddoDateLong,
        durationLabel: ddoInclusiveDates(report.effective_date).label,
        guardName:    formatSignatoryName(guardEmp ?? {}) || '—',
        designation:  guardEmp?.position || 'Guard',
        place:        detachment?.name ?? '—',
        shiftLabel:   ddoShiftLabel(Number(detachment?.ddo_shift_hours ?? 12) || 12),
        firearm: {
          kind:     fa(report.ao_firearm_kind),
          makeCal:  fa(report.ao_firearm_make_cal),
          serial:   fa(report.ao_firearm_serial),
          validity: fa(report.ao_firearm_lic_validity),
        },
        presidentName:          settingMap['ddo_president_name']          || DDO_DEFAULTS.presidentName,
        presidentTitle:         settingMap['ddo_president_title']         || DDO_DEFAULTS.presidentTitle,
        presidentSignatureUrl:  settingMap['ddo_president_signature_url'] || DDO_DEFAULTS.presidentSignatureUrl,
        opsManagerName:         settingMap['ddo_ops_manager_name']        || DDO_DEFAULTS.opsManagerName,
        opsManagerTitle:        settingMap['ddo_ops_manager_title']       || DDO_DEFAULTS.opsManagerTitle,
        opsManagerSignatureUrl: settingMap['ddo_ops_manager_signature_url'] || DDO_DEFAULTS.opsManagerSignatureUrl,
        custodianName:         settingMap['ddo_custodian_name']         || DDO_DEFAULTS.custodianName,
        custodianTitle:        settingMap['ddo_custodian_title']        || DDO_DEFAULTS.custodianTitle,
        custodianSignatureUrl: settingMap['ddo_custodian_signature_url'] || '',
        adminOfficerName:      settingMap['ddo_admin_officer_name']      || DDO_DEFAULTS.adminOfficerName,
        adminOfficerTitle:     settingMap['ddo_admin_officer_title']     || DDO_DEFAULTS.adminOfficerTitle,
        adminOfficerSignatureUrl: settingMap['ddo_admin_officer_signature_url'] || '',
        // Render-time visibility of the two additional signatories (default shown;
        // only an explicit 'false' hides). Mirrors the other DDO surfaces.
        showCustodian:    parseSignatoryVisible(settingMap[DDO_SHOW_CUSTODIAN_KEY]),
        showAdminOfficer: parseSignatoryVisible(settingMap[DDO_SHOW_ADMIN_OFFICER_KEY]),
        agencyAddress:    settingMap['ddo_header_address']    || '',
        agencyLicenseNo:  settingMap['ddo_header_license_no'] || '',
        agencyEmail:      settingMap['ddo_header_email']      || DDO_DEFAULTS.agencyEmail,
      }
    : null

  const props: PrintDocProps = {
    report: {
      id:                 report.id,
      title:              orderTitle,
      control_no:         report.ao_control_no ?? '',
      report_date:        report.effective_date,
      report_time:        report.ao_report_time ?? '',
      shift:              report.ao_shift ?? 'DS',
      remarks:            report.notes ?? '',
      created_at:         report.created_at,
    },
    guard: {
      full_name:           formatSignatoryName(guardEmp ?? {}) || '—',
      guard_code:          guardEmp?.guard_code ?? '—',
      previous_guard_codes: guardEmp?.previous_guard_codes ?? [],
      position:            guardEmp?.position ?? '',
    },
    detachment: {
      name:       detachment?.name ?? '—',
      address_1:  detachment?.address_1 ?? '',
      address_2:  detachment?.address_2 ?? '',
      phone:      detachment?.contact_number ?? '',
    },
    client: { name: clientRow?.name ?? '—' },
    guardSupervisor: {
      full_name: gsupEmp?.full_name ?? '',
      phone:     gsupPii?.contact_number ?? '',
    },
    sic: {
      full_name: sicEmp?.full_name ?? '',
      position:  sicEmp?.position ?? '',
    },
    preparedBy: preparerOverrideEmp
      ? {
          // Configured Prepared-By signatory wins over the creator:
          // fixed name (natural "First Last"), title, and signature.
          full_name: formatSignatoryName(preparerOverrideEmp),
          position:  preparerTitleOverride || preparerOverrideEmp.position || 'Deployment Officer',
          signature_url: preparerSignatureUrl || null,
        }
      : {
          // Fallback: the admin who created the AO, rendered "First Last".
          full_name: formatSignatoryName(prepEmp ?? {}),
          position:  prepEmp?.position ?? 'Deployment Officer',
          signature_url: null,
        },
    approvedBy: {
      full_name: formatSignatoryName(approverEmp ?? {}),
      // Title override (e.g. "Deployment Manager") wins over the
      // employee record's position; falls back to the position if
      // unset, then to a hardcoded label.
      position:  approverTitleOverride || approverEmp?.position || 'Deployment Manager',
      signature_url: approverSignatureUrl || null,
    },
    soundoffPhone,
    footerText,
    ddo,
    voidLabel: orderVoidLabel(report.review_status),
  }
  return { ok: true, props }
}

/** Every signature (stored ref + the role it signs for) an order prints: the Prepared-By / Approved-By lines and, for a
 *  real Assignment Order, the page-2 DDO signatories that are switched on. */
export function aoSignatureEntries(p: PrintDocProps): SignatureEntry[] {
  const out: SignatureEntry[] = []
  if (p.preparedBy.signature_url) out.push({ ref: p.preparedBy.signature_url, slot: 'ao-preparer' })
  if (p.approvedBy.signature_url) out.push({ ref: p.approvedBy.signature_url, slot: 'ao-approver' })
  if (p.ddo) out.push(...ddoSignatoryEntries(p.ddo, { showCustodian: p.ddo.showCustodian, showAdminOfficer: p.ddo.showAdminOfficer }))
  return out
}

/** Resolve the signature images of one or many orders from the private bucket, each unique image once. The browser
 *  cannot read that bucket, so the print pages pass this map down to the client views as data URLs. Never throws. */
export function resolveAoSignatureImages(docs: PrintDocProps[]): Promise<SignatureImages> {
  return resolveSignatureMap(docs.flatMap(aoSignatureEntries))
}

export type AoPrintBatch = {
  docs: { id: string; props: PrintDocProps }[]
  failed: { id: string; reason: string; label?: string }[]
}

/** Load many orders with at most `concurrency` in flight, keeping the resolved order. The reads the orders share
 *  (settings, approver / preparer, detachment + client + supervisor) are made once per batch, not once per order. A row that
 *  cannot be loaded is reported, never dropped silently, and never aborts the rest. */
export async function loadAoPrintBatch(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  rows: { id: string; label?: string }[],
  concurrency = 8,
  load: (supabase: unknown, id: string, cache?: AoPrintCache) => Promise<AoPrintLoad> = loadAoPrintData,
): Promise<AoPrintBatch> {
  const cache = newAoPrintCache()
  const out: (AoPrintLoad | null)[] = rows.map(() => null)
  let next = 0
  async function worker() {
    while (next < rows.length) {
      const i = next++
      try {
        out[i] = await load(supabase, rows[i].id, cache)
      } catch {
        out[i] = { ok: false, message: 'Could not load this order.' }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, rows.length) }, worker))

  const docs: AoPrintBatch['docs'] = []
  const failed: AoPrintBatch['failed'] = []
  rows.forEach((r, i) => {
    const res = out[i]
    if (res && res.ok) docs.push({ id: r.id, props: res.props })
    else failed.push({ id: r.id, reason: res ? res.message : 'Could not load this order.', ...(r.label ? { label: r.label } : {}) })
  })
  return { docs, failed }
}
