/**
 * Is `value` an object URL on THIS project's Supabase Storage
 * (`<NEXT_PUBLIC_SUPABASE_URL>/storage/v1/object/…` — public or signed)?
 *
 * Server code that fetches a STORED url (PDF photo embeds, image flattening)
 * must only ever reach our own storage: a stored url is ultimately client
 * input (browser-direct uploads hand the server a url), so anything else is a
 * server-side request forgery. Same exact origin — scheme, host and port — and
 * no credentials; `..` segments are resolved by the URL parser before the path
 * check, so they cannot climb out of `/storage/v1/object/`.
 */
export function isOwnStorageUrl(value: string, supabaseUrl: string | undefined = process.env.NEXT_PUBLIC_SUPABASE_URL): boolean {
  if (!supabaseUrl) return false
  let url: URL
  let base: URL
  try {
    url = new URL(value)
    base = new URL(supabaseUrl)
  } catch {
    return false
  }
  if (url.username || url.password) return false
  if (url.origin !== base.origin) return false
  return url.pathname.startsWith('/storage/v1/object/')
}
