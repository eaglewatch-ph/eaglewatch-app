/**
 * The "Contacts" shortcut in the header of the guide home and of every topic. One component for both, so the
 * look and the accessible name stay the same. The caller passes the href (it carries the admin preview query) and
 * leaves the button out on the contacts topic itself.
 */
import Link from 'next/link'
import { Phone } from 'lucide-react'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'

export function GuideContactsButton({ href }: { href: string }) {
  return (
    <Link
      href={href}
      className={`inline-flex shrink-0 items-center gap-2 rounded-lg border border-blue-200 bg-blue-50 px-3 text-sm font-medium text-blue-700 active:bg-blue-100 md:hover:bg-blue-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${TAP_ALWAYS}`}
    >
      <Phone aria-hidden="true" className="h-4 w-4" />
      Contacts
    </Link>
  )
}
