// app/dashboard/admin/website-leads/proposal-pdf/route.tsx
// Streams an inline branded proposal PDF for a given website inquiry.
// Mirrors the biometrics export-pdf route pattern: nodejs runtime, section-scoped auth gate, renderToBuffer.

import { NextResponse } from 'next/server'
import { redirect } from 'next/navigation'
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import {
  computeProposalPricing,
  parseRateParam,
  parseGuardsParam,
  slugifyCompany,
} from '@/lib/website-leads/proposal'
import { renderProposalPdfBuffer } from '@/lib/website-leads/render-proposal'
import { getProposalSignatory } from '@/lib/website-leads/proposal-signatory-server'
import { pdfErrorResponse } from '@/lib/pdf/error-response'
import { todayPHT } from '@/lib/datetime/pht'

export const runtime = 'nodejs'

async function handleGET(req: Request) {
  // Auth gate FIRST — requireAdminSection redirects to /dashboard on deny;
  // its redirect() throws NEXT_REDIRECT which must NOT be swallowed.
  const access = await requireAdminSection('website-leads')
  // requireAdminSection also admits a profile with admin_classifications but no admin role; the service-role read below needs the admin tier.
  if (!access.isAdmin) redirect('/dashboard')

  const url = new URL(req.url)
  const id = url.searchParams.get('id') ?? ''
  const rate = url.searchParams.get('rate')
  const guards = url.searchParams.get('guards')

  if (!id) {
    return new NextResponse('Missing id', { status: 400 })
  }

  if (!hasAdminClient()) {
    return new NextResponse('Service unavailable', { status: 503 })
  }

  const sb = createAdminClient() as any
  const { data: inquiry, error } = await sb
    .from('website_inquiries')
    .select('company, contact_person, num_guards, site_details')
    .eq('id', id)
    .maybeSingle()

  if (error) {
    return new NextResponse('Failed to load inquiry', { status: 500 })
  }
  if (!inquiry) {
    return new NextResponse('Inquiry not found', { status: 404 })
  }

  const pricing = computeProposalPricing({
    ratePerGuard: parseRateParam(rate),
    guards: parseGuardsParam(guards, inquiry.num_guards),
  })

  const signatory = await getProposalSignatory()

  const buffer = await renderProposalPdfBuffer({
    inquiry: {
      company: inquiry.company,
      contact_person: inquiry.contact_person,
      num_guards: inquiry.num_guards,
      site_details: inquiry.site_details,
    },
    pricing,
    generatedAt: new Date().toISOString(),
    signatory,
  })

  const slug = slugifyCompany(inquiry.company as string | null)
  const dateStr = todayPHT()
  const filename = `proposal-${slug}-${dateStr}.pdf`

  return new NextResponse(new Uint8Array(buffer), {
    status: 200,
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `inline; filename="${filename}"`,
      'Cache-Control': 'private, no-store',
    },
  })
}

/** PDF routes open in a new tab via plain <a> — an unhandled throw shows
 *  Next's raw 500. Catch everything except Next control-flow errors
 *  (redirect/notFound re-throw inside pdfErrorResponse). */
export async function GET(...args: Parameters<typeof handleGET>) {
  try {
    return await handleGET(...args)
  } catch (err) {
    return pdfErrorResponse('/dashboard/admin/website-leads/proposal-pdf', err)
  }
}
