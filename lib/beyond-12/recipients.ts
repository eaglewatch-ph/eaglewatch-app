// Who the generated text goes to: Post Deployment and the Manhour DMC Auditor (the guide template's `sendTo`). Numbers come from the
// company directory, so a changed number there changes the Send buttons too. Client-safe.
import { CONTACTS } from '@/lib/guard-guide/contacts'

const RECIPIENT_IDS = ['post-deployment', 'manhour-dmc-auditor'] as const

export function beyond12Recipients(): { label: string; e164: string }[] {
  return RECIPIENT_IDS.flatMap((id) => {
    const c = CONTACTS.find((x) => x.id === id)
    const phone = c?.phones.find((p) => !('shortCode' in p))
    return c && phone ? [{ label: c.name, e164: phone.e164 }] : []
  })
}
