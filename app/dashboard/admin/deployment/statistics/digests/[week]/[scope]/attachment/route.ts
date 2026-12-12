// app/dashboard/admin/deployment/statistics/digests/[week]/[scope]/attachment/route.ts
// GET the monthly PDF that a stored weekly digest carried (P17/P18). A route handler skips the segment layout, so this authorizes ITSELF
// (Codex R1 #7), before any read: signed in (401), then an active admin-tier user whose classification may see the Deployment section
// (403; an inactive profile has no roles, so it lands here too). The cookie client then reads through RLS, the second lock.
// 404 when the week has no stored attachment (or the table does not exist yet, P13). No error-level log for a missing table.
import { NextResponse } from 'next/server'
import { canViewSection, getAdminAccess } from '@/lib/admin-rbac/access'
import { createClient } from '@/lib/supabase/server'
import { loadDigestAttachment, parseDigestKey } from '@/lib/deployment-stats/past-digests'
import { pdfErrorResponse } from '@/lib/pdf/error-response'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const text = (body: string, status: number) =>
  new NextResponse(body, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'private, no-store' } })

async function handleGET(_req: Request, ctx: { params: Promise<{ week: string; scope: string }> }) {
  const access = await getAdminAccess()
  if (!access) return text('Sign in to download this file.', 401)
  if (!access.isAdmin || !canViewSection(access, 'deployment')) return text('Only admins can download past digest attachments.', 403)

  const { week, scope } = await ctx.params
  const key = parseDigestKey(week, scope)
  if (!key) return text('No attachment for that digest.', 404)

  const result = await loadDigestAttachment(await createClient(), key.weekStart, key.scope)
  if ('error' in result) return text('The attachment could not be loaded. Try again in a moment.', 500)
  if ('missing' in result) return text('No attachment for that digest.', 404)

  return new NextResponse(new Uint8Array(result.bytes), {
    status: 200,
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="${result.filename.replace(/["\\\r\n]/g, '_')}"`,
      'Cache-Control': 'private, no-store',
    },
  })
}

/** A download link opens in a new tab: an unhandled throw would show Next's raw 500; pdfErrorResponse re-throws framework signals. */
export async function GET(...args: Parameters<typeof handleGET>) {
  try {
    return await handleGET(...args)
  } catch (err) {
    return pdfErrorResponse('/dashboard/admin/deployment/statistics/digests', err)
  }
}
