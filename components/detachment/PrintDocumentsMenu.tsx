'use client'

import { ChevronDown, FileText, Layers, Printer } from 'lucide-react'
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { printDocumentLinks, type PrintLink } from '@/lib/detachments/print-links'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

const ICON: Record<PrintLink['key'], typeof Printer> = {
  'promotion-order': Printer,
  'chase-list': FileText,
  cluster: Layers,
}

/** The detachment header's print/documents actions behind one accessible menu (Radix: arrow keys, Escape, focus return). */
export default function PrintDocumentsMenu({
  detachmentId, siblingIds, dcName, materialsView,
}: { detachmentId: string; siblingIds: string[]; dcName: string | null; materialsView: boolean }) {
  const links = printDocumentLinks(detachmentId, siblingIds, dcName, materialsView)
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className={cn(TAP_MD, 'inline-flex items-center gap-1.5 rounded border border-slate-200 bg-slate-50 px-3 py-1.5 text-sm text-slate-700 hover:bg-slate-100')}
        >
          <Printer aria-hidden className="h-4 w-4" />
          Print &amp; documents
          <ChevronDown aria-hidden className="h-3.5 w-3.5" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-56">
        {links.map((l) => {
          const Icon = ICON[l.key]
          return (
            <DropdownMenuItem key={l.key} asChild>
              <a
                href={l.href}
                target="_blank"
                rel="noreferrer"
                title={l.title}
                className={cn(TAP_MD, 'flex w-full items-center gap-2')}
              >
                <Icon aria-hidden className="h-4 w-4" />
                {l.label}
              </a>
            </DropdownMenuItem>
          )
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
