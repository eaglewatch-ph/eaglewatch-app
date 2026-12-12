import { headers } from 'next/headers'

/**
 * True when the current render is the response to a server-action POST (the request carries the `Next-Action`
 * header). Such a render only refreshes the router cache behind a `revalidatePath()`; a page whose client keeps its
 * own local state (hard rule h21) can skip its heaviest reads there. A plain page load and a router.refresh() RSC
 * GET never carry the header, so they are always full renders.
 */
export async function isActionRender(): Promise<boolean> {
  const h = await headers()
  return h.has('next-action')
}
