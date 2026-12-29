// lib/doc201/revalidate-pages.ts
// The pages that read the hard / soft copy projection. Every action that changes a copy receipt or a promise (record, undo, promise,
// mark collected, mismatch resolve, carry) revalidates the same set, once at the end (h21). The HR employee Documents tab is a
// component of the profile page (no separate route), so the profile path covers it. Plain module: the action files are 'use server'.

import { revalidatePath } from 'next/cache'

/** The fixed pages that list many guards; they read the projection whoever the affected guard is. */
export const DOC201_COPY_LIST_PAGES = [
  '/dashboard/admin/deployment/expiring-files',
  '/dashboard/supervisors-portal/expiring-files',
] as const

/** Every page an action touching `employeeId`'s copy state must repaint: HR profile (Documents tab), both expiring-files lists, the guard's own page. */
export const doc201CopyPages = (employeeId: string): string[] => [
  `/dashboard/admin/human-resources/employees/${employeeId}`,
  ...DOC201_COPY_LIST_PAGES,
  '/dashboard/documents',
]

export function revalidateDoc201CopyPages(employeeId: string): void {
  for (const p of doc201CopyPages(employeeId)) revalidatePath(p)
}

/** The bulk form, for an action that changed many guards at once: every profile page through its dynamic route. */
export function revalidateDoc201CopyPagesBulk(): void {
  revalidatePath('/dashboard/admin/human-resources/employees/[id]', 'page')
  for (const p of DOC201_COPY_LIST_PAGES) revalidatePath(p)
  revalidatePath('/dashboard/documents')
}
