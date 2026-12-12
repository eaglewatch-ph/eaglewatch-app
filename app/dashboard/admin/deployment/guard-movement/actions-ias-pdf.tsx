// app/dashboard/admin/deployment/guard-movement/actions-ias-pdf.tsx
'use server'

import { renderToBuffer } from '@react-pdf/renderer'
import { IasPdf } from '@/lib/ias/render-pdf'
import { getIasRecord } from './actions-ias'
import { requireDisciplineViewer } from '@/lib/admin-rbac/access'
import { createClient } from '@/lib/supabase/server'

export async function renderIasPdf(iasId: string): Promise<
  { ok: true; base64: string; filename: string } | { ok: false; error: string }
> {
  // Gated explicitly rather than leaning on getIasRecord's own gate. Two
  // reasons: a denied caller gets an honest message instead of "not found", and
  // this action renders a PDF containing the guard's full name and detachment
  // on top of the record — worth refusing before doing the work, not after.
  const gate = await requireDisciplineViewer()
  if (!gate.ok) return { ok: false, error: gate.error }

  const rec = await getIasRecord(iasId)
  if (!rec) return { ok: false, error: 'IAS record not found' }

  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: emp } = await (supabase as any)
    .from('employees')
    .select('full_name')
    .eq('id', rec.guard_id)
    .maybeSingle()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: det } = await (supabase as any)
    .from('detachments')
    .select('name')
    .eq('id', rec.detachment_id)
    .maybeSingle()

  const buffer = await renderToBuffer(
    <IasPdf
      rec={rec}
      guardName={emp?.full_name ?? ''}
      detachmentName={det?.name ?? ''}
    />,
  )
  return {
    ok: true,
    base64: buffer.toString('base64'),
    filename: `${rec.blotter_case_no ?? `ias-${iasId}`}.pdf`,
  }
}
