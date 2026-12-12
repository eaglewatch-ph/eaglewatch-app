/** Client-side handling for a server action whose promise REJECTS (controller ruling, Task 8:
 *  a non-admin role refusal throws instead of returning `{ error }`).
 *  Re-throws Next's redirect signal so navigation still happens; anything else becomes a short
 *  inline message the caller shows while re-enabling its controls. */
export const ACTION_FAILED_MESSAGE = 'Could not save — please try again. If it keeps failing, reload the page.'

export function rethrowIfRedirect(e: unknown): void {
  const digest = (e as { digest?: unknown } | null)?.digest
  if (typeof digest === 'string' && digest.startsWith('NEXT_REDIRECT')) throw e
}
