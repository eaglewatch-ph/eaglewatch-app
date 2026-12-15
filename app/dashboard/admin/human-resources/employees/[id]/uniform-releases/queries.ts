// app/dashboard/admin/human-resources/employees/[id]/uniform-releases/queries.ts
import { createClient } from '@/lib/supabase/server'
import { readFailed } from '../read-status'

export type UniformRelease = {
  id: string
  item_name: string
  item_category: string | null
  size: string | null
  quantity: number
  unit_value: number | null
  issued_at: string | null
  condition_on_issue: string | null
  returned_at: string | null
  return_condition: string | null
  remarks: string | null
  attachment_path: string | null
  created_by_name: string
}

/** `null` = the read failed (the tab shows an alert instead of a list); `[]` is a real "none on file". */
export async function listUniformReleases(employeeId: string): Promise<UniformRelease[] | null> {
  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const res = await (supabase as any)
    .from('uniform_releases')
    .select(`
      id, item_name, item_category, size, quantity, unit_value, issued_at,
      condition_on_issue, returned_at, return_condition, remarks, attachment_url,
      creator:profiles!created_by(full_name)
    `)
    .eq('employee_id', employeeId)
    .order('issued_at', { ascending: false })
    .order('created_at', { ascending: false })
  if (readFailed(res) || !res.data) return null
  return (res.data as Record<string, unknown>[]).map((r) => ({
    id: String(r.id),
    item_name: String(r.item_name),
    item_category: r.item_category ? String(r.item_category) : null,
    size: r.size ? String(r.size) : null,
    quantity: Number(r.quantity ?? 0),
    unit_value: r.unit_value != null ? Number(r.unit_value) : null,
    issued_at: r.issued_at ? String(r.issued_at) : null,
    condition_on_issue: r.condition_on_issue ? String(r.condition_on_issue) : null,
    returned_at: r.returned_at ? String(r.returned_at) : null,
    return_condition: r.return_condition ? String(r.return_condition) : null,
    remarks: r.remarks ? String(r.remarks) : null,
    attachment_path: r.attachment_url ? String(r.attachment_url) : null,
    created_by_name: (r.creator as { full_name?: string } | null)?.full_name ?? '—',
  }))
}
