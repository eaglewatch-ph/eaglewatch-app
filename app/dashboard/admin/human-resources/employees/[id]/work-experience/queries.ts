// app/dashboard/admin/human-resources/employees/[id]/work-experience/queries.ts
import { createClient } from '@/lib/supabase/server'

export type WorkExperience = {
  id: string
  employer_name: string
  position_title: string | null
  location: string | null
  start_date: string | null
  end_date: string | null
  is_security_related: boolean
  reason_for_leaving: string | null
  responsibilities: string | null
  attachment_path: string | null
  created_by_name: string
}

export async function listWorkExperience(employeeId: string): Promise<WorkExperience[]> {
  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (supabase as any)
    .from('employee_work_experience')
    .select(`
      id, employer_name, position_title, location, start_date, end_date,
      is_security_related, reason_for_leaving, responsibilities, attachment_url,
      creator:profiles!created_by(full_name)
    `)
    .eq('employee_id', employeeId)
    .order('start_date', { ascending: false, nullsFirst: false })
  if (error) throw error
  return (data ?? []).map((r: Record<string, unknown>) => ({
    id: String(r.id),
    employer_name: String(r.employer_name),
    position_title: r.position_title ? String(r.position_title) : null,
    location: r.location ? String(r.location) : null,
    start_date: r.start_date ? String(r.start_date) : null,
    end_date: r.end_date ? String(r.end_date) : null,
    is_security_related: Boolean(r.is_security_related),
    reason_for_leaving: r.reason_for_leaving ? String(r.reason_for_leaving) : null,
    responsibilities: r.responsibilities ? String(r.responsibilities) : null,
    attachment_path: r.attachment_url ? String(r.attachment_url) : null,
    created_by_name: (r.creator as { full_name?: string } | null)?.full_name ?? '—',
  }))
}
