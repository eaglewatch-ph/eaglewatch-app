import Link from 'next/link'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import { loadViewerRoles } from '@/lib/export/scope-read'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { validPeriodParams } from '@/lib/datetime/pht'
import { dmcHrefForPeriod } from '@/lib/dmc/href'
import { resolveSaDmcTarget } from '@/lib/dmc/sa-dmc-gate'
import { autoCloseDuePHT, saDmcButtons, SA_DMC_CLIENT_NAMES, type LiveDoc, type SaDmcClientKey } from '@/lib/dmc/sa-dmc-state'
import { readPeriodAutoCloseEnabled, readGraceDaysDefault } from '@/lib/payroll/period-auto-close-run'
import { PhtDate } from '@/components/datetime/PhtDate'
import { SaDmcButtons } from './SaDmcButtons'
import { SaSignedScans } from './SaSignedScans'
import { loadSaDmcList } from './sa-dmc-list'

type Params = { periodStart?: string; periodEnd?: string; sa?: string; detachment?: string }

function openLine(due: string | null) {
  return due ? <>Period open — final DMC available once it closes (due <PhtDate ymd={due} />).</> : <>Period open — final DMC available once the payroll admin closes it.</>
}

export async function SaDmcPage({ clientKey, searchParams }: { clientKey: SaDmcClientKey; searchParams: Params }) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return <p className="p-4">Not authorised.</p>
  const roles = await loadViewerRoles(supabase, user.id)
  const today = getRequestTodayPHT()
  const admin = hasAdminClient() ? createAdminClient() : null
  const period = validPeriodParams(searchParams.periodStart, searchParams.periodEnd)
  const clientName = SA_DMC_CLIENT_NAMES[clientKey]

  if (searchParams.detachment && period) {
    const t = await resolveSaDmcTarget({ clientKey, detachmentId: searchParams.detachment, periodStart: period.start })
    if (!t.ok) return <p className="p-4" role="alert">{t.error}</p>
    const d = t.data
    const { data: docs, error } = await d.supabase.from('dmc_documents')
      .select('id, period_type, client_id, period_start, period_end, pdf_path, created_at, prepared_by_name, signed_at, signed_by_name, sign_method')
      .eq('detachment_id', d.detachment.id).eq('period_code', d.period.code).in('period_type', ['payroll', 'billing']).is('voided_at', null)
    if (error) return <p className="p-4" role="alert">Couldn&apos;t check this store — try again.</p>
    const buttons = saDmcButtons({
      periodStatus: d.period.status,
      target: { clientId: d.client.id, start: d.period.start, end: d.period.end, detachmentId: d.detachment.id, periodCode: d.period.code },
      liveDocs: (docs ?? []) as LiveDoc[],
    })
    const liveDocs = (docs ?? []) as Array<LiveDoc & { signed_at: string | null; signed_by_name: string | null; sign_method: string | null }>
    const { data: scanRows, error: scanErr } = liveDocs.length
      ? await d.supabase.from('dmc_signed_scans').select('id, document_id, signed_by_name, signed_at, source, uploaded_at').in('document_id', liveDocs.map((x) => x.id)).order('uploaded_at', { ascending: false })
      : { data: [], error: null }
    if (scanErr) return <p className="p-4" role="alert">Couldn&apos;t check this store — try again.</p>
    let due: string | null = null
    if (d.period.status === 'open' && admin) {
      const [sw, grace, batch] = await Promise.all([
        readPeriodAutoCloseEnabled(admin), readGraceDaysDefault(admin),
        admin.from('payroll_batches').select('period_close_grace_days').eq('id', d.detachment.batch_id as string).maybeSingle(),
      ])
      // A failed batch read is "no date", never a date computed from the global default.
      if (!batch?.error) {
        due = autoCloseDuePHT({
          endDate: d.period.end, enabled: sw.ok ? sw.enabled : null, defaultDays: grace ? grace.days : null,
          batchGraceOverride: (batch?.data as { period_close_grace_days: number | null } | null)?.period_close_grace_days ?? null,
        })
      }
    }
    return (
      <div className="mx-auto max-w-xl space-y-4 p-4">
        <h1 className="text-xl font-semibold">{d.detachment.name} — DMC</h1>
        <p className="text-sm text-muted-foreground">{d.client.name} · <PhtDate ymd={d.period.start} /> to <PhtDate ymd={d.period.end} /> ({d.period.code})</p>
        {d.period.status === 'open' ? <p className="text-sm">{openLine(due)}</p> : <p className="text-sm">Period closed.</p>}
        <SaDmcButtons clientKey={clientKey} detachmentId={d.detachment.id} periodCode={d.period.code} periodStart={d.period.start} periodEnd={d.period.end} buttons={buttons} />
        {buttons.filter((b) => b.saved && !b.problem).map((b) => {
          const doc = liveDocs.find((x) => x.period_type === b.type)
          if (!doc) return null
          return (
            <SaSignedScans key={doc.id} clientKey={clientKey} documentId={doc.id} detachmentId={d.detachment.id} periodCode={d.period.code} periodStart={d.period.start} periodEnd={d.period.end}
              type={b.type} today={today} due={d.period.dueDate}
              signed={doc.signed_at ? { at: doc.signed_at, by: doc.signed_by_name, method: doc.sign_method === 'digital' ? 'digital' : 'paper' } : null}
              scans={((scanRows ?? []) as Array<{ id: string; document_id: string; signed_by_name: string | null; signed_at: string; source: string; uploaded_at: string }>)
                .filter((r) => r.document_id === doc.id).map((r) => ({ id: r.id, by: r.signed_by_name, signedAt: r.signed_at, source: r.source, uploadedAt: r.uploaded_at }))} />
          )
        })}
      </div>
    )
  }

  if (!period) return <p className="p-4">Open the DMC from the DTR page so a payroll period is chosen.</p>
  const list = await loadSaDmcList(supabase, { userId: user.id, roles, clientKey, saParam: searchParams.sa ?? null, periodStart: period.start, periodEnd: period.end, today, admin })
  if (!list.ok) return <p className="p-4" role="alert">{list.error === 'Not authorised' ? "You don't have access to the DMC." : list.error}</p>
  return (
    <div className="mx-auto max-w-2xl space-y-3 p-4">
      <h1 className="text-xl font-semibold">{clientName} DMC</h1>
      {list.rows.length === 0 && <p className="text-sm">No stores of yours for this period.</p>}
      <ul className="divide-y rounded border">
        {list.rows.map((r) => {
          const href = dmcHrefForPeriod({ clientName, detachmentId: r.detachmentId, periodStart: period.start, periodEnd: period.end })
          const status = r.periodStatus === null ? 'No payroll period found' : r.periodStatus === 'closed' ? 'Closed' : 'Open'
          return (
            <li key={r.detachmentId} className="flex items-center justify-between gap-3 p-3 text-sm">
              <span>{r.name}<span className="block text-muted-foreground">{status}{r.periodStatus === 'open' && r.dueDate ? <> · due <PhtDate ymd={r.dueDate} /></> : null}{r.signStatus === 'signed' ? ' · Signed' : null}{r.signStatus === 'not_signed' ? <> · Not signed{r.signDue ? <> · due <PhtDate ymd={r.signDue} />{today > r.signDue ? <span className="text-destructive"> · overdue</span> : null}</> : null}</> : null}</span></span>
              {href ? <Link className="underline" href={href}>Open DMC</Link> : null}
            </li>
          )
        })}
      </ul>
    </div>
  )
}
