import { redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { getAuthUser } from '@/lib/auth'
import { aliasMatchOr } from '@/lib/auth-link'
import GuardUirNewForm from './GuardUirNewForm'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import ShellOwnerGate from '@/components/offline/ShellOwnerGate'

export const metadata = { title: 'New Unusual Incident Report' }

type RovingStores = Record<string, { id: string; code: string; name: string }[]>

async function readRovingStores(supabase: Awaited<ReturnType<typeof createClient>>): Promise<RovingStores> {
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const db = supabase as any
    const { data: recon, error: reconErr } = await db.from('mcdo_detachment_recon').select('detachment_id').eq('classification', 'roving')
    if (reconErr) throw reconErr
    const posts = new Set<string>(((recon ?? []) as { detachment_id: string }[]).map((r) => r.detachment_id))
    if (posts.size === 0) return {}
    const rows = await fetchAllRows<{
      detachment_id: string
      mcdo_store_id: string
      mcdo_stores: { store_code: string | null; store_name: string | null; closed_at: string | null } | null
    }>(
      () => db.from('mcdo_roving_stores')
        .select('detachment_id, mcdo_store_id, mcdo_stores!mcdo_store_id(store_code, store_name, closed_at)')
        .order('detachment_id').order('mcdo_store_id'),
      1000,
      { tiebreak: ['detachment_id', 'mcdo_store_id'] },
    )
    const out: RovingStores = {}
    for (const r of rows) {
      if (!posts.has(r.detachment_id) || !r.mcdo_stores || r.mcdo_stores.closed_at) continue
      ;(out[r.detachment_id] ??= []).push({ id: r.mcdo_store_id, code: r.mcdo_stores.store_code ?? '', name: r.mcdo_stores.store_name ?? '' })
    }
    for (const list of Object.values(out)) list.sort((a, b) => a.code.localeCompare(b.code) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
    return out
  } catch (error) {
    console.error('[guard-uir] roving stores read failed', { error })
    return {}
  }
}

export default async function GuardUirNewPage() {
  const supabase = await createClient()
  const user = await getAuthUser()
  if (!user) redirect('/login')

  // Pre-fill the picker with the guard's currently-assigned detachment.
  const { data: guard } = await supabase
    .from('employees')
    .select('detachment_id')
    .or(aliasMatchOr(user.id))
    .eq('employee_type', 'guard')
    .maybeSingle<{ detachment_id: string | null }>()

  // Master-list of detachments — terminated ones are hidden.
  const { data: detachmentRows } = await supabase
    .from('detachments')
    .select('id, name, city, area')
    .neq('status', 'terminated')
    .order('name')
  const detachments = (detachmentRows ?? []) as {
    id: string; name: string; city: string | null; area: string | null
  }[]

  // McDo roving posts (one guard, several stores): the open stores of each roving post's list, so the form can ask "Which store?". Session reads
  // (recon and the list are readable by every signed-in user). It rides the page data like `detachments`, so the picker works offline. A failed read
  // renders the form with no picker: the report is then held as "store not picked" for the SA, and a guard's filing is never blocked.
  const rovingStores = await readRovingStores(supabase)

  return (
    <ShellOwnerGate userId={user.id}>
      <GuardUirNewForm
        detachments={detachments}
        defaultDetachmentId={guard?.detachment_id ?? null}
        rovingStores={rovingStores}
        userId={user.id}
      />
    </ShellOwnerGate>
  )
}
