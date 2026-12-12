export type DetachmentClipboardInput = {
  name: string
  contact_number: string | null
  address_1: string | null
  address_2: string | null
  city: string
  uniform_type: string | null
  duty_ds_start: string | null
}

export function formatAddress(d: Pick<DetachmentClipboardInput, 'address_1' | 'address_2' | 'city'>): string {
  const parts = [d.address_1, d.address_2, d.city].filter(Boolean)
  return parts.length > 0 ? parts.join(', ') : '—'
}

export function buildClipboardText(
  d: DetachmentClipboardInput,
  dcName: string | null,
  dcContact: string | null,
): string {
  const contact = d.contact_number ?? '—'
  const dcLine = dcName ? `${dcName} - ${dcContact ?? '—'}` : '—'
  return [
    `${d.name} - ${contact}`,
    formatAddress(d),
    dcLine,
    `Uniform: ${d.uniform_type ?? '—'}`,
    `Start Duty Time: ${d.duty_ds_start ?? '—'}`,
  ].join('\n')
}
