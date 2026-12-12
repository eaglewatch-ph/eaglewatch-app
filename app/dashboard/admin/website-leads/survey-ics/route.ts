// app/dashboard/admin/website-leads/survey-ics/route.ts
import { NextResponse } from 'next/server'
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { createClient } from '@/lib/supabase/server'
import { readSurvey } from '@/lib/website-leads/survey'
import { buildSurveyIcs } from '@/lib/website-leads/ics'

export const dynamic = 'force-dynamic'

export async function GET(req: Request) {
  await requireAdminSection('website-leads')
  const id = new URL(req.url).searchParams.get('id')
  if (!id) return new NextResponse('Missing id', { status: 400 })

  const supabase = await createClient()
  const { data: inq } = await (supabase as any)
    .from('website_inquiries').select('id, company, contact_person, site_details, meta').eq('id', id).maybeSingle()
  if (!inq) return new NextResponse('Not found', { status: 404 })
  const survey = readSurvey(inq.meta)
  if (!survey) return new NextResponse('No survey scheduled', { status: 404 })

  const ics = buildSurveyIcs({
    uid: `survey-${inq.id}@eaglewatch`,
    date: survey.date,
    summary: `Site survey — ${inq.company ?? 'Prospect'}`,
    description: [survey.note, inq.contact_person ? `Contact: ${inq.contact_person}` : null, inq.site_details].filter(Boolean).join('\n'),
    location: inq.site_details ?? undefined,
    dtstamp: survey.at || new Date().toISOString(),
  })
  const slug = (inq.company ?? 'prospect').replace(/[^a-z0-9]+/gi, '-').toLowerCase().replace(/^-+|-+$/g, '') || 'prospect'
  return new NextResponse(ics, {
    headers: {
      'Content-Type': 'text/calendar; charset=utf-8',
      'Content-Disposition': `attachment; filename="site-survey-${slug}.ics"`,
      'Cache-Control': 'private, no-store',
    },
  })
}
