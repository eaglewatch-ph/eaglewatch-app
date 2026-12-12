// The Data Completeness page — one path for every link and revalidatePath (it was retyped in ~10 places).
export const DATA_COMPLETENESS_HREF = '/dashboard/admin/clients/detachments/maintenance/data-completeness'

export function dataCompletenessHref(tab?: string): string {
  return tab ? `${DATA_COMPLETENESS_HREF}?tab=${encodeURIComponent(tab)}` : DATA_COMPLETENESS_HREF
}
