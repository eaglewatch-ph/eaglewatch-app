// "Phone layout" (cards) or "Laptop layout" (tables), for a page whose lists follow the person's choice (lib/ui/use-page-layout.ts).
import { Laptop, Smartphone } from 'lucide-react'
import { SegmentedToggle } from '@/components/ui/segmented-toggle'
import type { PageLayout } from '@/lib/ui/page-layout'

const OPTIONS = [
  { value: 'phone', label: 'Phone layout', icon: Smartphone },
  { value: 'laptop', label: 'Laptop layout', icon: Laptop },
] as const

export function LayoutSwitch({ value, onChange }: { value: PageLayout; onChange: (next: PageLayout) => void }) {
  return <SegmentedToggle label="Layout" options={OPTIONS} value={value} onChange={onChange} />
}
