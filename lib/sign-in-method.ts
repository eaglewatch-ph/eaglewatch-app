// lib/sign-in-method.ts
//
// "How does this person sign in?" for the account page's header card, read
// from the Supabase auth user's app_metadata (`provider` = the first identity,
// `providers` = every linked identity; both ride in the JWT claims).
// Unknown providers show as-is capitalised rather than hidden; nothing known
// at all returns null so the card drops the line.

const PROVIDER_LABELS: Record<string, string> = {
  google: 'Google',
  email: 'Email and password',
  phone: 'Phone',
  azure: 'Microsoft',
  apple: 'Apple',
  facebook: 'Facebook',
  github: 'GitHub',
}

function labelFor(provider: string): string {
  return PROVIDER_LABELS[provider] ?? provider.charAt(0).toUpperCase() + provider.slice(1)
}

/** Linked provider ids from a JWT's / auth user's app_metadata, de-duplicated, in order. */
export function providersFromAppMetadata(appMetadata: unknown): string[] {
  if (!appMetadata || typeof appMetadata !== 'object') return []
  const m = appMetadata as { provider?: unknown; providers?: unknown }
  const out: string[] = []
  const add = (v: unknown) => {
    if (typeof v === 'string' && v && !out.includes(v)) out.push(v)
  }
  add(m.provider)
  if (Array.isArray(m.providers)) m.providers.forEach(add)
  return out
}

/** "Google", "Email and password", "Google, Email and password", or null when unknown. */
export function signInMethodLabel(providers: readonly string[] | null | undefined): string | null {
  if (!providers || providers.length === 0) return null
  return providers.map(labelFor).join(', ')
}
