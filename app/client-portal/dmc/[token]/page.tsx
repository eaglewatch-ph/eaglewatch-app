import { createAdminClient } from '@/lib/supabase/admin'
import { isTokenUsable } from '@/lib/dmc/sign-token'
import { dmcPeriodLabelOf } from '@/lib/dmc/period-label'
import { PortalSignClient } from './PortalSignClient'
import { getRequestNow } from '@/lib/datetime/request-now'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'

export const metadata = { title: 'DMC Client Portal' }


export const dynamic = 'force-dynamic'

function Shell({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <main className="mx-auto max-w-2xl p-8">
      <h1 className="text-lg font-bold text-zinc-900">{title}</h1>
      <div className="mt-2 text-sm text-zinc-600">{children}</div>
    </main>
  )
}

export default async function PortalPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params
  const admin = createAdminClient()

  const { data: tok } = await admin.from('dmc_sign_tokens').select('*').eq('token', token).maybeSingle()
  if (!tok || !isTokenUsable(tok as { expires_at: string; revoked_at: string | null }, new Date(getRequestNow())))
    return (
      <Shell title="Link expired or invalid">
        This signing link is no longer valid. Please contact the agency.
      </Shell>
    )

  await admin.from('dmc_sign_tokens').update({ last_seen_at: new Date(getRequestNow()).toISOString() }).eq('token', token)

  const { data: client } = await admin
    .from('clients')
    .select('name, logo_url')
    .eq('id', (tok as any).client_id)
    .maybeSingle()

  // Every pending sheet, past PostgREST's 1,000-row cap: Sign all signs every pending document, so the page must list them all.
  const rawDocs = await fetchAllRows<Record<string, unknown>>(() => admin
    .from('dmc_documents')
    .select('id, detachment_id, period_code, period_type, period_start, period_end, pdf_path, signed_at, detachments(name)')
    .eq('client_id', (tok as any).client_id)
    .eq('period_code', (tok as any).period_code)
    .is('voided_at', null)
    .is('signed_at', null), 1000, { tiebreak: 'id' })

  // TODO: "period reopened" guard — if a period is reopened after a token was
  // issued, documents could be editable again. A full check would require
  // joining each doc's period through payroll_periods and verifying is_closed.
  // Deferred: the token expiry (14d) and the portal's read-only nature (clients
  // can't reopen periods) make this a low-risk edge case. Add an
  // is_period_closed check per doc if period-reopening becomes a real workflow.

  type RawDoc = {
    id: string
    detachment_id: string
    period_code: string
    period_type: string
    period_start: string | null
    period_end: string | null
    pdf_path: string | null
    signed_at: string | null
    detachments: { name: string } | null
  }

  const withUrls = await Promise.all(
    ((rawDocs ?? []) as unknown as RawDoc[]).map(async (d) => {
      let url: string | null = null
      if (d.pdf_path) {
        const { data } = await admin.storage.from('dmc-documents').createSignedUrl(d.pdf_path, 3600)
        url = data?.signedUrl ?? null
      }
      return {
        id: d.id,
        detachmentName: d.detachments?.name ?? '',
        periodType: d.period_type,
        url,
      }
    }),
  )

  // The period is named by its dates, like the email that carried the link, never by the stored period_code (editor-typed free text); only signed sheets feed the label, so one that turned pending since the first read cannot.
  if (withUrls.length === 0) {
    const signedDocs = await fetchAllRows<Record<string, unknown>>(() => admin
      .from('dmc_documents')
      .select('period_start, period_end')
      .eq('client_id', (tok as any).client_id)
      .eq('period_code', (tok as any).period_code)
      .is('voided_at', null)
      .not('signed_at', 'is', null), 1000, { tiebreak: 'id' })
    const signedLabel = dmcPeriodLabelOf((signedDocs ?? []) as Array<{ period_start: string | null; period_end: string | null }>)
    return (
      <Shell title="Nothing to sign">
        All your Detachment Manhour Charts{signedLabel ? ` for period ${signedLabel}` : ''} are already signed.
        Thank you.
      </Shell>
    )
  }

  return (
    <PortalSignClient
      token={token}
      clientName={(client as any)?.name ?? ''}
      clientLogoUrl={(client as any)?.logo_url ?? null}
      periodLabel={dmcPeriodLabelOf((rawDocs ?? []) as unknown as RawDoc[])}
      docs={withUrls}
    />
  )
}
