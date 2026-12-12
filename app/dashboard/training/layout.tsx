
import { sectionTitle } from '@/lib/tab-title'

export const metadata = { title: sectionTitle('Training') }
export default function TrainingPortalLayout({ children }: { children: React.ReactNode }) {
  return <div className="mx-auto w-full max-w-2xl px-4 py-6">{children}</div>
}
