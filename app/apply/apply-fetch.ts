// The browser side of /api/public/apply/*, shared by the applicant's page and the room screen.

/** A request that hangs must not freeze a poll for good: the loop runs one at a time. */
const TIMEOUT_MS = 15_000

/** The route's JSON answer whatever its status (a refusal is a 4xx with a reason); null when nothing readable came back. */
export async function applyFetch<T>(url: string, body?: object): Promise<T | null> {
  const abort = new AbortController()
  const timer = setTimeout(() => abort.abort(), TIMEOUT_MS)
  try {
    const res = await fetch(url, {
      method: body ? 'POST' : 'GET',
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      cache: 'no-store',
      signal: abort.signal,
    })
    return (await res.json()) as T
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}
