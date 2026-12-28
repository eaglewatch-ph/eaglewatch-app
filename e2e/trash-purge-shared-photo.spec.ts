// e2e/trash-purge-shared-photo.spec.ts
// The Trash purge's immediate photo removal (retireNow) against the real local stack: a photo two reports name, one by its public storage
// link and one by its app link, must survive the purge of the first and go with the purge of the second. No browser page.
//
// Seeds two trashed incidents and one synthetic photo + thumbnail, and removes everything it made. Local stacks only: the claim only takes
// objects older than 8 days, and storage.objects.created_at can only be backdated by SQL inside the stack's db container.
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createClient } from '@supabase/supabase-js'
import { test, expect } from './fixtures/test'
import { isLocalSupabaseUrl } from './fixtures/local-url.mjs'
import { dbContainerForApiUrl } from './fixtures/mcdo-uirs-required.mjs'
import { ORPHAN_CLEANUP_KIND, retireNow } from '@/lib/storage/retire-orphans'
import { readStorageSwitch } from '@/lib/storage/storage-switch'

const ADMIN_USER_ID = process.env.E2E_TEST_ADMIN_USER_ID!
const GUARD_EMPLOYEE_ID = process.env.E2E_TEST_GUARD_ID!   // any employees row satisfies the sa_id FK
const DETACHMENT_ID = process.env.E2E_TEST_DETACHMENT_ID!
const TOP = 'e2e-trash-purge'

function admin() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL!
  if (!isLocalSupabaseUrl(url)) {
    throw new Error(`Refusing to seed against ${url} (local only).`)
  }
  return createClient(url, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false, autoRefreshToken: false } })
}

/** One SQL statement in the local stack's db container. */
function localSql(sql: string): void {
  const apiUrl = process.env.NEXT_PUBLIC_SUPABASE_URL!
  const ps = spawnSync('docker', ['ps', '--format', '{{.Names}}\t{{.Ports}}'], { encoding: 'utf8' })
  const container = dbContainerForApiUrl(apiUrl, String(ps.stdout ?? ''))
  if (!container) throw new Error(`no local db container serves ${apiUrl}`)
  const r = spawnSync('docker', ['exec', '-i', container, 'psql', '-U', 'postgres', '-d', 'postgres', '-X', '-qtA', '-v', 'ON_ERROR_STOP=1', '-f', '-'], { input: sql, encoding: 'utf8' })
  if (r.status !== 0) throw new Error(`local SQL failed: ${String(r.stderr ?? '').trim().split('\n')[0]}`)
}

test('a photo two reports name is removed only when the second one is purged', async () => {
  const sb = admin()
  const run = randomUUID()
  const dir = `${TOP}/${run}`
  const photo = `${dir}/shared.jpg`
  const objects = [photo, `${photo}.thumb.jpg`]
  const [first, second] = [randomUUID(), randomUUID()]
  const publicLink = sb.storage.from('photos').getPublicUrl(photo).data.publicUrl
  const appLink = `/media/photos/${photo}`

  const stored = async () => {
    const { data, error } = await sb.storage.from('photos').list(dir)
    if (error) throw new Error(`list failed: ${error.message}`)
    return data.map((o) => `${dir}/${o.name}`).sort()
  }
  // What the Trash purge does: the row is deleted for good, then its media values are handed to retireNow.
  const purge = async (id: string, value: string) => {
    const { data, error } = await sb.from('sa_critical_incidents').delete().not('deleted_at', 'is', null).eq('id', id).select('id')
    if (error) throw new Error(`purge failed: ${error.message}`)
    expect(data).toHaveLength(1)
    return retireNow(sb, [{ value, bucket: 'photos' }])
  }

  try {
    // A switched-off stack removes nothing, which would read as a pass of the first half: say so instead.
    expect(await readStorageSwitch(sb, ORPHAN_CLEANUP_KIND)).toBe('on')

    for (const name of objects) {
      const { error } = await sb.storage.from('photos').upload(name, Buffer.from([0xff, 0xd8, 0xff, 0xd9]), { contentType: 'image/jpeg' })
      if (error) throw new Error(`upload failed: ${error.message}`)
    }
    localSql(`update storage.objects set created_at = now() - interval '9 days' where bucket_id = 'photos' and name like '${dir}/%';`)

    // Born in Trash, so no list or count on a shared stack ever shows them.
    const seed = (id: string, link: string) => ({
      id, sa_id: GUARD_EMPLOYEE_ID, submitted_by: ADMIN_USER_ID, detachment_id: DETACHMENT_ID,
      risk_category: 'red', incident_type: 'Managers Theft', incident_date: new Date(Date.now() - 40 * 86_400_000).toISOString(),
      criticality_rating: 8, agency_rating: 2, guard_rating: 5, time_spent_mins: 60, cctv_requested: false,
      photo_urls: [link], deleted_at: new Date().toISOString(),
    })
    const { error: seedError } = await sb.from('sa_critical_incidents').insert([seed(first, publicLink), seed(second, appLink)])
    if (seedError) throw new Error(`seed failed: ${seedError.message}`)

    expect(await purge(first, publicLink)).toEqual({ removed: 0, failed: 0, deferred: 1 })
    expect(await stored()).toEqual([...objects].sort())

    expect(await purge(second, appLink)).toEqual({ removed: 1, failed: 0, deferred: 0 })
    expect(await stored()).toEqual([])
  } finally {
    await sb.from('sa_critical_incidents').delete().in('id', [first, second])
    await sb.storage.from('photos').remove(objects)
    await sb.from('storage_cleanup_log').delete().eq('folder', `trash/${TOP}`)
    localSql(`delete from public.storage_retirements where bucket_id = 'photos' and name like '${dir}/%';`)
  }
})
