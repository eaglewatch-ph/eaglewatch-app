import { DDO_DEFAULTS } from './constants'
import { ddoDesignationRank } from './format'
import type { DdoSnapshot, DdoRosterEntry, DdoFirearm } from './types'

const DASH = '—'

export type RosterEmployee = {
  id: string
  full_name: string | null
  position: string | null
  status: string
  employee_type?: string | null
}

function faOrDash(v: unknown): string {
  return v && String(v).trim() ? String(v).trim() : DASH
}

/** Resolve a roster member's DDO designation, most-specific first:
 *  detachment_supervisors title → employees.position → 'Supervisor' (when
 *  employee_type='supervisor') → 'Guard'. */
function resolveDesignation(e: RosterEmployee, supervisorPosition: string | undefined): string {
  const sup = supervisorPosition?.trim()
  if (sup) return sup
  const pos = e.position?.trim()
  if (pos) return pos
  if ((e.employee_type ?? '').toLowerCase() === 'supervisor') return 'Supervisor'
  return 'Guard'
}

/**
 * Pure builder for the as-filed DDO snapshot. Resolves each member's designation
 * (supervisor titles win over the usually-blank employees.position), sorts by
 * rank (Detachment Commander → Assistant DC → Supervisor → Reliever → Guards,
 * alphabetical within rank), fills unarmed firearm cells with '—', and freezes
 * the four signatories + agency header from settings (with DDO_DEFAULTS
 * fallbacks). `supervisorPositionByEmpId` maps an employee id → its
 * detachment_supervisors.position for the detachment being generated.
 */
export function buildDdoSnapshot(
  employees: RosterEmployee[],
  firearmsByGuardId: Map<string, DdoFirearm>,
  settingsMap: Record<string, string>,
  supervisorPositionByEmpId: Map<string, string> = new Map(),
): DdoSnapshot {
  const withDesignation = employees.map((e) => ({
    e,
    designation: resolveDesignation(e, supervisorPositionByEmpId.get(e.id)),
  }))

  withDesignation.sort((a, b) => {
    const ra = ddoDesignationRank(a.designation)
    const rb = ddoDesignationRank(b.designation)
    if (ra !== rb) return ra - rb
    return (a.e.full_name ?? '').localeCompare(b.e.full_name ?? '')
  })

  const roster: DdoRosterEntry[] = withDesignation.map(({ e, designation }) => {
    const fa = firearmsByGuardId.get(e.id)
    return {
      employeeId: e.id,
      name: e.full_name ?? DASH,
      designation,
      firearm: {
        kind: faOrDash(fa?.kind),
        makeCal: faOrDash(fa?.makeCal),
        serial: faOrDash(fa?.serial),
        validity: faOrDash(fa?.validity),
      },
    }
  })

  return {
    roster,
    signatories: {
      presidentName: settingsMap['ddo_president_name'] || DDO_DEFAULTS.presidentName,
      presidentTitle: settingsMap['ddo_president_title'] || DDO_DEFAULTS.presidentTitle,
      presidentSignatureUrl: settingsMap['ddo_president_signature_url'] || DDO_DEFAULTS.presidentSignatureUrl,
      opsManagerName: settingsMap['ddo_ops_manager_name'] || DDO_DEFAULTS.opsManagerName,
      opsManagerTitle: settingsMap['ddo_ops_manager_title'] || DDO_DEFAULTS.opsManagerTitle,
      opsManagerSignatureUrl: settingsMap['ddo_ops_manager_signature_url'] || DDO_DEFAULTS.opsManagerSignatureUrl,
      custodianName: settingsMap['ddo_custodian_name'] || DDO_DEFAULTS.custodianName,
      custodianTitle: settingsMap['ddo_custodian_title'] || DDO_DEFAULTS.custodianTitle,
      custodianSignatureUrl: settingsMap['ddo_custodian_signature_url'] || '',
      adminOfficerName: settingsMap['ddo_admin_officer_name'] || DDO_DEFAULTS.adminOfficerName,
      adminOfficerTitle: settingsMap['ddo_admin_officer_title'] || DDO_DEFAULTS.adminOfficerTitle,
      adminOfficerSignatureUrl: settingsMap['ddo_admin_officer_signature_url'] || '',
    },
    header: {
      agencyAddress: settingsMap['ddo_header_address'] || '',
      agencyLicenseNo: settingsMap['ddo_header_license_no'] || '',
      agencyEmail: settingsMap['ddo_header_email'] || DDO_DEFAULTS.agencyEmail,
    },
  }
}
