// "Sites using the DAR": the office's rollout table. Server only, behind the page's admin gate, streamed in its own Suspense.
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import { canViewSection, getAdminAccess } from '@/lib/admin-rbac/access'
import { PhtDate } from '@/components/datetime/PhtDate'
import { isPermanentOutStatus } from '@/lib/employee-statuses'
import { selectInChunksStrict } from '@/lib/supabase/chunked-in'
import { loadDarSites } from '@/lib/supervisor-summary/dar-sites'
import { phtDateOf } from '@/lib/datetime/pht'
import { getRequestNow } from '@/lib/datetime/request-now'

/* eslint-disable @typescript-eslint/no-explicit-any */

const SIGNED_IN_DAYS = 30
const CONCURRENCY = 5

type SignIn = 'yes' | 'no' | 'no login' | 'unknown'
type Site = { id: string; name: string; since: string | null; started: boolean; lastFiled: string | null; supervisors: { id: string; name: string; signedIn: SignIn }[] }

async function loadRollout(today: string, nowMs: number): Promise<Site[]> {
  const admin = createAdminClient() as any
  // The sites and their "started" rule are the morning summary's; the RPC only dates the last filing (it leaves some sites out).
  const sites = await loadDarSites(admin)
  const [filed, sups] = await Promise.all([
    admin.rpc('dar_not_filed_digest_v2', { p_work_date: today }),
    selectInChunksStrict<any>(sites.map((s) => s.id), (chunk) => admin.from('detachment_supervisors')
      // pii-read: service-role — names and logins for the admin-only rollout table
      .select('detachment_id, employees!employee_id(id, full_name, user_id, linked_user_ids, status)').in('detachment_id', chunk)),
  ])
  if (filed.error) throw new Error('last filed read failed')
  const lastFiled = new Map<string, string | null>((filed.data ?? []).map((r: any) => [r.detachment_id, r.last_filed_date]))

  const people = sups.filter((r: any) => r.employees && !isPermanentOutStatus(r.employees.status))
  const logins = (e: any) => [e.user_id, ...(e.linked_user_ids ?? [])].filter(Boolean) as string[]
  const ids = [...new Set(people.flatMap((r: any) => logins(r.employees)))]
  const lastSignIn = new Map<string, number | null | 'failed'>()
  let next = 0
  await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
    while (next < ids.length) {
      const id = ids[next++]
      try {
        const { data, error } = await admin.auth.admin.getUserById(id)
        if (error) throw error
        const when = data?.user?.last_sign_in_at
        lastSignIn.set(id, when ? Date.parse(when) : null)
      } catch (error) {
        lastSignIn.set(id, 'failed')
        console.warn('[dar/rollout] last sign-in read failed', { error })
      }
    }
  }))
  const signedIn = (e: any): SignIn => {
    const seen = logins(e).map((id) => lastSignIn.get(id))
    if (seen.length === 0) return 'no login'
    if (seen.some((t) => typeof t === 'number' && nowMs - t <= SIGNED_IN_DAYS * 86_400_000)) return 'yes'
    return seen.includes('failed') ? 'unknown' : 'no'
  }
  return sites
    .map((s): Site => ({
      id: s.id,
      name: s.name,
      since: s.enabledAt ? phtDateOf(s.enabledAt) : null,
      started: s.started,
      lastFiled: lastFiled.get(s.id) ?? null,
      supervisors: people.filter((r: any) => r.detachment_id === s.id)
        .map((r: any) => ({ id: r.employees.id, name: r.employees.full_name ?? '(unnamed)', signedIn: signedIn(r.employees) })),
    }))
    // Not started first, then by name.
    .sort((a: Site, b: Site) => Number(a.started) - Number(b.started) || a.name.localeCompare(b.name))
}

export async function DarRolloutSection({ today }: { today: string }) {
  const nowMs = getRequestNow()
  // The layout's section gate may not run on a client navigation, and this read bypasses RLS: gate it here too.
  if (!canViewSection(await getAdminAccess(), 'manhour')) return null
  if (!hasAdminClient()) return null
  let sites: Site[]
  try {
    sites = await loadRollout(today, nowMs)
  } catch (error) {
    console.error('[dar/rollout] load failed', { error })
    return <p className="mt-6 text-sm text-danger-fg">Couldn&apos;t load the sites using the DAR. Refresh to try again.</p>
  }
  if (sites.length === 0) return null
  return (
    <section className="mt-8" aria-labelledby="dar-rollout">
      <h2 id="dar-rollout" className="text-base font-semibold">Sites using the DAR</h2>
      <p className="text-xs text-muted-foreground">Sites that have not started are listed first. Signed in means the person entered their login in the last {SIGNED_IN_DAYS} days. Someone who stays signed in can show &quot;no&quot; even if they use the app.</p>
      <ul className="mt-2 divide-y rounded-md border bg-card text-sm">
        {sites.map((s) => (
          <li key={s.id} className="grid gap-1 p-3 md:grid-cols-[2fr_1fr_1fr_3fr] md:gap-3">
            <span className="font-medium break-words">{s.name}</span>
            <span className="text-muted-foreground">On since {s.since ? <PhtDate ymd={s.since} /> : 'not recorded'}</span>
            <span className={s.started ? 'text-muted-foreground' : 'font-medium text-warning-fg'}>
              {!s.started ? 'Not started' : s.lastFiled ? <>Last filed <PhtDate ymd={s.lastFiled} /></> : 'Has filed reports'}
            </span>
            <span className="text-muted-foreground">
              {s.supervisors.length === 0
                ? 'No supervisor assigned'
                : s.supervisors.map((p) => <span key={p.id} className="block break-words">{p.name}: signed in {p.signedIn === 'no login' ? 'never (no login)' : p.signedIn}</span>)}
            </span>
          </li>
        ))}
      </ul>
    </section>
  )
}
