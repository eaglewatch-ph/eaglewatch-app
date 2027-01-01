'use client'

import { Button } from '@/components/ui/button'
import { TAP_MD } from '@/lib/ui/tap-target'

export default function PrintButton() {
  return (
    <Button type="button" variant="outline" className={`no-print ${TAP_MD}`} onClick={() => window.print()}>
      Print or save as PDF
    </Button>
  )
}
