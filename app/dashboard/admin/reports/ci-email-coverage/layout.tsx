import ReportToolsShell from '@/components/nav/ReportToolsShell'

// One of the Report Tools hub tabs (lib/nav/report-tools.ts). The parent
// reports/layout.tsx carries the 'reports-admin' gate.
export default function Layout({ children }: { children: React.ReactNode }) {
  return <ReportToolsShell>{children}</ReportToolsShell>
}
