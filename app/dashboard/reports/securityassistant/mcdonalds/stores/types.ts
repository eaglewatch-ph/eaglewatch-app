// Client-facing shape. DB-only columns (edited_by, last_imported_at,
// created_at, updated_at) are intentionally omitted — the page SELECT and the
// UI never need them. detachment_name / sa_name are derived server-side (not
// stored on mcdo_stores).
export type McdoStore = {
  id: string
  store_code: string
  store_name: string
  region: string | null
  pc: string | null
  agency: string | null
  om_name: string | null
  om_phone: string | null
  om_email: string | null
  oc_name: string | null
  oc_phone: string | null
  oc_email: string | null
  rgm_name: string | null
  rgm_contact: string | null
  rgm_email: string | null
  source_quarter: string | null
  manually_edited: boolean
  edited_at: string | null
  closed_at: string | null
  // Linking + derived (read-only; not persisted as text on mcdo_stores).
  detachment_id: string | null
  detachment_name: string | null
  sa_name: string | null
}

// Fields an admin/supervisor may edit (store_code is the identity key — excluded).
export const EDITABLE_FIELDS = [
  'store_name', 'region', 'pc', 'agency',
  'om_name', 'om_phone', 'om_email',
  'oc_name', 'oc_phone', 'oc_email',
  'rgm_name', 'rgm_contact', 'rgm_email',
] as const
export type EditableField = (typeof EDITABLE_FIELDS)[number]
export const EMAIL_FIELDS: EditableField[] = ['om_email', 'oc_email', 'rgm_email']
