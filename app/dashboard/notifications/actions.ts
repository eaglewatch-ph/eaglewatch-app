// app/dashboard/notifications/actions.ts
//
// Server actions for the notifications inbox: mark single / mark all
// read. Both scope by recipient_id so a user can never mark someone
// else's notification as read. Clients that need voteOnRequest import
// it directly from '@/lib/guard-requests/actions' — re-exports aren't
// allowed in a 'use server' file in Next.js 15.

'use server'

import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { invalidateBellCache } from '@/lib/notifications/bell-cache'

// authz-ok: self-scoped — the write is filtered .eq('recipient_id', user.id).
export async function markRead(id: string): Promise<{ ok: boolean; error?: string }> {
  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sb: any = supabase
  const { data: { user } } = await sb.auth.getUser()
  if (!user) return { ok: false, error: 'Not authenticated' }

  await sb.from('notifications')
    .update({ read_at: new Date().toISOString() })
    .eq('id', id)
    .eq('recipient_id', user.id)
  invalidateBellCache(user.id)
  revalidatePath('/dashboard/notifications')
  return { ok: true }
}

// authz-ok: self-scoped — the write is filtered .eq('recipient_id', user.id).
export async function markAllRead(): Promise<{ ok: boolean; error?: string }> {
  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sb: any = supabase
  const { data: { user } } = await sb.auth.getUser()
  if (!user) return { ok: false, error: 'Not authenticated' }

  await sb.from('notifications')
    .update({ read_at: new Date().toISOString() })
    .eq('recipient_id', user.id)
    .is('read_at', null)
  invalidateBellCache(user.id)
  revalidatePath('/dashboard/notifications')
  return { ok: true }
}

// Mark a specific batch of notifications as read in one round-trip. Used
// by the digest card so clicking the stacked card flips read-state for
// every sibling at once, instead of N parallel markRead calls.
//
// Scoped by recipient_id so callers can't sneak someone else's ids into
// the array. Empty input is a no-op (returns ok without touching the DB).
// authz-ok: self-scoped — the write is filtered .eq('recipient_id', user.id)
// ANDed with .in('id', ids), so a smuggled foreign id matches nothing.
export async function markManyRead(
  ids: string[],
): Promise<{ ok: boolean; error?: string }> {
  if (ids.length === 0) return { ok: true }
  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sb: any = supabase
  const { data: { user } } = await sb.auth.getUser()
  if (!user) return { ok: false, error: 'Not authenticated' }

  await sb.from('notifications')
    .update({ read_at: new Date().toISOString() })
    .in('id', ids)
    .eq('recipient_id', user.id)
    .is('read_at', null)
  invalidateBellCache(user.id)
  revalidatePath('/dashboard/notifications')
  return { ok: true }
}
