// McDonald's client id (one client, stable). Shared by the detachment picker
// (scope search to McDo) and the server action (validate a link target belongs
// to McDo). Plain string — safe to import from client components.
//
// PRODUCTION-ONLY. Every other database — a `supabase db reset`, the e2e-ci
// stack, a preview branch — seeds `clients` with fresh uuids (supabase/seed/*.sql
// all look McDonald's up BY NAME), so this literal identifies the right row only
// on prod. Code that must work against any database resolves the name below
// instead; only the McDo store-import/reconcile flows, which are about
// production rows in the first place, may use this id.
export const MCDO_CLIENT_ID = '68b884c5-3658-43e8-b386-bbe68c14022e'

// `clients.name` for McDonald's — the portable half of the pair above, and the
// key every per-database lookup uses (lib/uir-stats/options.ts,
// lib/store-shifts/clients.ts, and `uir_stats` / `ci_stats` in SQL all match on
// this exact string). Named here so a client rename is one edit and a typo is a
// type error rather than a filter that silently matches nothing.
export const MCDO_CLIENT_NAME = 'McDonalds'

// Our agency label — one word. The reconcile/link flows set this on a store the
// moment we link one of our detachments to it; the Stores tab filters on it.
// A single source of truth so a typo can't desync the filter from the writes.
export const EAGLEWATCH_AGENCY = 'Eaglewatch'

/** `?nudge=` value the create action sends to the new post's edit page when the McDo store type could not be saved after the post was. */
export const MCDO_STORE_TYPE_NUDGE = 'mcdo_store_type'
export const MCDO_STORE_TYPE_NUDGE_TEXT = 'Post created, but the McDo store type could not be saved: set it on Reconcile.'
