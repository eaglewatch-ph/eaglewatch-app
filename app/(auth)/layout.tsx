import { Suspense } from 'react'
import ImpersonationBanner from '@/components/ImpersonationBanner'
import { RootWidgetBoundary } from '@/components/RootWidgetBoundary'

// Middleware can send a viewed account to the accessibility report, profile setup or the waiting page, none of which sit inside
// the dashboard layout, so the "Viewing as" bar is rendered here too (#422). Sign-in and the staging notice share this group:
// the bar gets its own boundaries so it can neither take those pages down nor hold them back.
export default function AuthLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <>
      <Suspense fallback={null}>
        <RootWidgetBoundary label="ImpersonationBanner">
          <ImpersonationBanner />
        </RootWidgetBoundary>
      </Suspense>
      {children}
    </>
  )
}
