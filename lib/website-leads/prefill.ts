// lib/website-leads/prefill.ts
// Pure mappers from a website-lead row to create-form defaultValues. Returned
// objects key EXACTLY on the form field names (DetachmentForm reads dv.name etc;
// EmployeeForm reads dv.first_name etc). Never includes `id` for employees — the
// EmployeeForm flips to edit-mode when dv.id is set (EmployeeForm.tsx:177).
import { parseFullName } from '@/lib/employees'

// Canonical targets — a subset of POSITION_OPTIONS
// (app/.../employees/new/employee-form-options.ts). Kept as literals so this
// module stays free of app-layer imports; unmapped values still survive on the
// form via <PreservedOption>, but we map to a canonical so employee_type derives.
export function mapApplicantPosition(raw: string | null | undefined): string {
  const s = (raw ?? '').toLowerCase()
  if (/supervisor|commander|team\s*lead/.test(s)) return 'Supervisor'
  if (/\bassistant\b|\bsa\b/.test(s)) return 'Security Assistant'
  return 'Security Guard'
}

export type InquiryPrefillSource = {
  company: string | null
  contact_person: string | null
  phone: string | null
  email: string | null
  site_details: string | null
  num_guards: number | null
}

export type DetachmentPrefill = {
  name: string
  client_id: string
  primary_contact: string
  contact_number: string
  email: string
  remarks: string
}

export function inquiryToDetachmentDefaults(
  inq: InquiryPrefillSource,
  clientId: string | null,
): DetachmentPrefill {
  const remarks: string[] = []
  if (inq.site_details?.trim()) remarks.push(inq.site_details.trim())
  remarks.push(
    inq.num_guards && inq.num_guards > 0
      ? `Website inquiry: requested ~${inq.num_guards} guards`
      : 'Website inquiry',
  )
  return {
    name: inq.company ?? '',
    client_id: clientId ?? '',
    primary_contact: inq.contact_person ?? '',
    contact_number: inq.phone ?? '',
    email: inq.email ?? '',
    remarks: remarks.join('\n\n'),
  }
}

export type ApplicationPrefillSource = {
  full_name: string | null
  mobile: string | null
  position: string | null
}

export type EmployeePrefill = {
  first_name: string
  middle_name: string
  last_name: string
  suffix: string
  contact_number: string
  position: string
}

export function applicationToEmployeeDefaults(app: ApplicationPrefillSource): EmployeePrefill {
  const p = parseFullName(app.full_name)
  return {
    first_name: p.first_name ?? '',
    middle_name: p.middle_name ?? '',
    last_name: p.last_name ?? '',
    suffix: p.suffix ?? '',
    contact_number: app.mobile ?? '',
    position: mapApplicantPosition(app.position),
  }
}
