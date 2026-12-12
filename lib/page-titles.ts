// Tiny PK lookups used only by generateMetadata() on entity detail pages so
// the browser tab shows the record's name ("Dela Cruz, Juan · Eaglewatch").
// Never throws — a failed or unauthenticated lookup returns null and the
// caller falls back to its generic title. cache() dedupes within a request.
import { cache } from 'react'
import { createClient } from '@/lib/supabase/server'

async function lookupName(table: string, column: string, id: string): Promise<string | null> {
  try {
    const supabase = await createClient()
    const { data } = await (supabase as any)
      .from(table).select(column).eq('id', id).maybeSingle()
    return (data?.[column] as string | undefined) ?? null
  } catch {
    return null
  }
}

export const employeeNameForTitle = cache((id: string) => lookupName('employees', 'full_name', id))
export const detachmentNameForTitle = cache((id: string) => lookupName('detachments', 'name', id))
export const storeNameForTitle = cache((id: string) => lookupName('stores', 'name', id))
export const trainingModuleTitleForTab = cache((id: string) => lookupName('training_modules', 'title', id))
export const trainingLessonTitleForTab = cache((id: string) => lookupName('training_lessons', 'title', id))

export const movementGuardNameForTitle = cache(async (id: string): Promise<string | null> => {
  try {
    const supabase = await createClient()
    const { data } = await (supabase as any)
      .from('guard_movement_reports').select('guard_id').eq('id', id).maybeSingle()
    if (!data?.guard_id) return null
    return employeeNameForTitle(data.guard_id as string)
  } catch {
    return null
  }
})

export const requestGuardNameForTitle = cache(async (id: string): Promise<string | null> => {
  try {
    const supabase = await createClient()
    const { data } = await (supabase as any)
      .from('guard_requests')
      .select('employees!subject_guard_id(full_name)')
      .eq('id', id).maybeSingle()
    return (data?.employees?.full_name as string | undefined) ?? null
  } catch {
    return null
  }
})
