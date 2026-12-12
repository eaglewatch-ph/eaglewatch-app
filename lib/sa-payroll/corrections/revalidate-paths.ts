// lib/sa-payroll/corrections/revalidate-paths.ts
// CLIENT-SAFE constants. The admin pages a decided correction request changes, in ONE place so every action revalidates the
// same set. The Corrections page itself is NOT in CORRECTION_ADMIN_PATHS: it runs strict previews per render and is revalidated
// once, at the end, by its own dedicated action.

export const CORRECTION_ADMIN_PATHS = [
  '/dashboard/reports/admin/sa-payroll',
  '/dashboard/reports/admin/sa-payroll/compliance',
  '/dashboard/reports/admin/sa-payroll/open-duties',
] as const

export const CORRECTIONS_PAGE_PATH = '/dashboard/reports/admin/sa-payroll/corrections'
