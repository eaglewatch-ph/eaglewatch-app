// GET /api/movements/attachment - the ONLY way to a movement attachment (PR #1533 part A).
//   ?m=<movement id>&col=<allowlisted column>[&i=<n>]   a guard_movement_reports column (photo_urls takes the element index i)
//   ?t=<leave_3rd_day_status id>                        a persisted 3rd-day proof: the child AND its parent movement must be visible
//   ?ias=<ias_records id>                               the IAS guard explanation
// Authorisation is the SESSION client's RLS: a row the caller cannot see is a 404 (never "forbidden", so existence is not leaked). The object key
// is taken from the visible ROW (never from the query), parsed with the one grammar shared with SQL, bound to the column's namespace, and
// signed for 60 s with the admin client. A legacy public URL is never followed: the public URL is rebuilt from bucket + path on the project's
// OWN origin, so a stored host cannot become an open redirect. 302 + Cache-Control: private, no-store.
import { NextResponse, type NextRequest } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import {
  MOVEMENT_ATTACHMENT_COLS, MOVEMENT_DOCUMENTS_BUCKET, inScope, ownPublicPhotosUrl, parseAttachmentRef, type AttachmentScope,
} from '@/lib/movements/attachment-ref'

export const dynamic = 'force-dynamic'

const NO_STORE = { 'Cache-Control': 'private, no-store' }
const SIGNED_URL_TTL_S = 60
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const deny = (status: 400 | 401 | 404) => new NextResponse(null, { status, headers: NO_STORE })

type Resolved = { value: string | null | undefined; scope: AttachmentScope; moved: boolean } | 'bad' | 'none'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function resolve(supabase: any, q: URLSearchParams): Promise<Resolved> {
  const ias = q.get('ias'), t = q.get('t'), m = q.get('m')
  if (ias !== null) {
    if (!UUID.test(ias)) return 'none'
    const { data } = await supabase.from('ias_records').select('guard_explanation_url').eq('id', ias).maybeSingle()
    return data ? { value: data.guard_explanation_url, scope: 'ias', moved: true } : 'none'
  }
  if (t !== null) {
    if (!UUID.test(t)) return 'none'
    const { data: child } = await supabase.from('leave_3rd_day_status').select('attachment_url, parent_movement_id').eq('id', t).maybeSingle()
    if (!child?.parent_movement_id) return 'none'
    // the parent must be visible too: RLS alone lets a re-parented child show through a movement its viewer may see (the DB also forbids re-parenting)
    const { data: parent } = await supabase.from('guard_movement_reports').select('id').eq('id', child.parent_movement_id).maybeSingle()
    return parent ? { value: child.attachment_url, scope: 'movement', moved: false } : 'none'
  }
  if (m !== null) {
    const col = q.get('col') ?? ''
    if (!MOVEMENT_ATTACHMENT_COLS.includes(col)) return 'bad'
    if (!UUID.test(m)) return 'none'
    const { data } = await supabase.from('guard_movement_reports').select(col).eq('id', m).maybeSingle()
    if (!data) return 'none'
    if (col === 'photo_urls') {
      const raw = q.get('i') ?? ''
      if (!/^\d{1,4}$/.test(raw)) return 'bad'
      const arr: unknown = data.photo_urls
      return { value: Array.isArray(arr) ? (arr[Number(raw)] as string | undefined) : undefined, scope: 'movement', moved: false }
    }
    return { value: data[col], scope: 'movement', moved: false }
  }
  return 'bad'
}

// authz-ok: row-scoped — the SESSION client's RLS is the gate: the SELECT policies of guard_movement_reports ("gmv: read scoped"),
//   leave_3rd_day_status ("leave_3rd_day: read own or higher") and ias_records ("ias_records_select_admin") all start with
//   is_active_user() and then scope by owner / admin tier / assignment (docs/rls/policies.snapshot.json). A row the caller cannot see
//   is a 404; the object key comes from that visible row, and the admin client only signs it (60 s). Read-only GET.
export async function GET(req: NextRequest) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return deny(401)

  const r = await resolve(supabase, req.nextUrl.searchParams)
  if (r === 'bad') return deny(400)
  if (r === 'none') return deny(404)

  const parsed = parseAttachmentRef(r.value)
  // empty, invalid, or outside the column's namespace (a guard-movements key in the IAS column and vice versa) -> 404
  if (!parsed || !inScope(parsed, r.scope, r.moved)) return deny(404)

  if (parsed.kind === 'legacy') {
    const origin = process.env.NEXT_PUBLIC_SUPABASE_URL
    if (!origin) return deny(404)
    return NextResponse.redirect(ownPublicPhotosUrl(origin, parsed), { status: 302, headers: NO_STORE })
  }
  if (parsed.kind !== 'private') return deny(404)

  const { data, error } = await createAdminClient().storage.from(MOVEMENT_DOCUMENTS_BUCKET).createSignedUrl(parsed.key, SIGNED_URL_TTL_S)
  if (error || !data?.signedUrl) return deny(404)
  return NextResponse.redirect(data.signedUrl, { status: 302, headers: NO_STORE })
}
